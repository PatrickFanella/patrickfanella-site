import { flag } from './risk-store.mjs'
import { randomUUID } from 'node:crypto'

const now = () => new Date().toISOString()
const fail = (message, status = 400) => Object.assign(new Error(message), { status })
const hasTable = (db, table) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
const parse = (value, fallback = []) => {
  try {
    return value ? JSON.parse(value) : fallback
  } catch {
    return fallback
  }
}

function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS office_client_risk_profiles (
    client_id INTEGER PRIMARY KEY REFERENCES office_clients(id) ON DELETE CASCADE,
    verified INTEGER NOT NULL DEFAULT 0 CHECK(verified IN (0,1)),
    verified_at TEXT,
    billing_contacts TEXT NOT NULL DEFAULT '[]',
    preferred_method TEXT NOT NULL DEFAULT '',
    agreement_reference TEXT NOT NULL DEFAULT '',
    risk_notes TEXT NOT NULL DEFAULT '',
    supporting_records TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
  );`)
}

function clientRow(db, clientId) {
  const row = db
    .prepare('SELECT id,name,email,attention,address,notes,profile FROM office_clients WHERE id=?')
    .get(Number(clientId))
  if (!row) throw fail('Client not found.', 404)
  return { ...row, address: parse(row.address), profile: parse(row.profile, {}) }
}

function profileRow(db, clientId) {
  return (
    db.prepare('SELECT * FROM office_client_risk_profiles WHERE client_id=?').get(Number(clientId)) ?? {
      client_id: Number(clientId),
      verified: 0,
      verified_at: null,
      billing_contacts: '[]',
      preferred_method: '',
      agreement_reference: '',
      risk_notes: '',
      supporting_records: '[]',
      updated_at: null,
    }
  )
}

function cleanContacts(value) {
  if (!Array.isArray(value)) throw fail('Billing contacts must be a list.')
  return value
    .map((contact) => ({
      name: String(contact?.name ?? '').trim(),
      email: String(contact?.email ?? '').trim(),
      role: String(contact?.role ?? '').trim(),
    }))
    .filter((contact) => contact.name || contact.email)
    .slice(0, 20)
}

function cleanRecords(value) {
  if (!Array.isArray(value)) throw fail('Supporting records must be a list.')
  return value
    .map((record) => ({
      label: String(record?.label ?? '')
        .trim()
        .slice(0, 160),
      reference: String(record?.reference ?? '')
        .trim()
        .slice(0, 500),
      date: String(record?.date ?? '')
        .trim()
        .slice(0, 32),
    }))
    .filter((record) => record.label || record.reference)
    .slice(0, 50)
}

function readProfile(row) {
  return {
    verified: !!row.verified,
    verifiedAt: row.verified_at,
    billingContacts: parse(row.billing_contacts),
    preferredMethod: row.preferred_method,
    agreementReference: row.agreement_reference,
    riskNotes: row.risk_notes,
    supportingRecords: parse(row.supporting_records),
    updatedAt: row.updated_at,
  }
}

function stats(db, clientId) {
  const base = hasTable(db, 'office_payment_ledger')
    ? db
        .prepare(
          `SELECT COUNT(DISTINCT d.id) invoice_count,
        COUNT(CASE WHEN l.kind='payment' AND l.state='succeeded' THEN 1 END) paid_count,
        MIN(CASE WHEN l.kind='payment' AND l.state='succeeded' THEN l.created_at END) first_payment,
        COALESCE(SUM(CASE WHEN l.kind='payment' AND l.state='succeeded' THEN l.amount_cents ELSE 0 END),0) received_cents,
        COUNT(CASE WHEN l.kind='payment' AND l.state IN ('failed','canceled') THEN 1 END) failed_payments,
        COUNT(CASE WHEN l.kind='dispute' AND l.state NOT IN ('won','lost','warning_closed') THEN 1 END) open_disputes
       FROM office_documents d LEFT JOIN office_payment_ledger l ON l.document_id=d.id
       WHERE d.client_id=? AND d.type='invoice'`,
        )
        .get(Number(clientId))
    : {
        invoice_count: db
          .prepare("SELECT COUNT(*) count FROM office_documents WHERE client_id=? AND type='invoice'")
          .get(Number(clientId)).count,
        received_cents: 0,
        failed_payments: 0,
        open_disputes: 0,
      }
  const failedAttempts = hasTable(db, 'office_risk')
    ? Number(
        db
          .prepare(
            `SELECT COUNT(*) count FROM office_risk r JOIN office_documents d ON d.id=r.document_id
             WHERE d.client_id=? AND r.kind='Failed attempt'`,
          )
          .get(Number(clientId)).count,
      )
    : 0
  return {
    invoices: Number(base.invoice_count),
    paidCount: Number(base.paid_count || 0),
    firstPayment: base.first_payment || null,
    receivedCents: Number(base.received_cents),
    failedPayments: Number(base.failed_payments) + failedAttempts,
    openDisputes: Number(base.open_disputes),
  }
}

function summary(db, clientId) {
  const client = clientRow(db, clientId)
  return { client, profile: readProfile(profileRow(db, clientId)), stats: stats(db, clientId) }
}

function save(db, input) {
  const client = clientRow(db, input.clientId)
  const verified = input.verified === true
  const contacts = cleanContacts(input.billingContacts ?? [])
  const records = cleanRecords(input.supportingRecords ?? [])
  const preferredMethod = String(input.preferredMethod ?? '')
    .trim()
    .toLowerCase()
  if (preferredMethod && !['card', 'ach', 'wire', 'check', 'cash'].includes(preferredMethod))
    throw fail('Choose a supported preferred payment method.')
  const agreementReference = String(input.agreementReference ?? '')
    .trim()
    .slice(0, 500)
  const riskNotes = String(input.riskNotes ?? '')
    .trim()
    .slice(0, 10_000)
  const previous = profileRow(db, client.id)
  const timestamp = now()
  db.prepare(
    `INSERT INTO office_client_risk_profiles(client_id,verified,verified_at,billing_contacts,preferred_method,agreement_reference,risk_notes,supporting_records,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?)
     ON CONFLICT(client_id) DO UPDATE SET verified=excluded.verified,verified_at=excluded.verified_at,
       billing_contacts=excluded.billing_contacts,preferred_method=excluded.preferred_method,
       agreement_reference=excluded.agreement_reference,risk_notes=excluded.risk_notes,
       supporting_records=excluded.supporting_records,updated_at=excluded.updated_at`,
  ).run(
    client.id,
    Number(verified),
    verified ? previous.verified_at || timestamp : null,
    JSON.stringify(contacts),
    preferredMethod,
    agreementReference,
    riskNotes,
    JSON.stringify(records),
    timestamp,
  )
  flag(db, {
    kind: 'client_profile_updated',
    reference: `client-${client.id}-${randomUUID()}`,
    amountCents: 0,
    detail: `Client ${client.name} verification updated: ${verified ? 'verified' : 'unverified'}, ${preferredMethod || 'no'} preferred payment method${agreementReference ? ', agreement recorded' : ''}.`,
    review: false,
  })
  return summary(db, client.id)
}

function publicDocument(row) {
  const data = parse(row.data, {})
  // Settings and payment instructions can include bank or wire account details.
  delete data.payment
  delete data.paymentInstructions
  delete data.paymentLink
  delete data.checkoutQR
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    data,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function evidence(db, input) {
  const { client, profile, stats: clientStats } = summary(db, input.clientId)
  const documents = db
    .prepare(
      `SELECT id,type,status,data,created_at,updated_at FROM office_documents
       WHERE client_id=? AND type IN ('invoice','agreement','sow') ORDER BY created_at`,
    )
    .all(client.id)
    .map(publicDocument)
  const payments = hasTable(db, 'office_payment_ledger')
    ? db
        .prepare(
          `SELECT l.document_id,l.kind,l.source,l.method,l.reference,l.amount_cents,l.state,l.created_at
       FROM office_payment_ledger l JOIN office_documents d ON d.id=l.document_id
       WHERE d.client_id=? ORDER BY l.created_at`,
        )
        .all(client.id)
        .map((row) => ({
          documentId: row.document_id,
          kind: row.kind,
          source: row.source,
          method: row.method,
          reference: row.reference,
          amountCents: row.amount_cents,
          state: row.state,
          createdAt: row.created_at,
        }))
    : []
  const authorizations = hasTable(db, 'office_authorizations')
    ? db
        .prepare(
          'SELECT a.* FROM office_authorizations a JOIN office_documents d ON d.id=a.document_id WHERE d.client_id=?',
        )
        .all(client.id)
    : []
  const packageData = {
    authorizations,
    generatedAt: now(),
    purpose: 'Client payment and dispute evidence package',
    client: {
      id: client.id,
      name: client.name,
      entity: client.profile.entity || '',
      billingEmail: client.profile.billingEmail || client.email || '',
      authorizedBillingContacts: profile.billingContacts,
      agreementReference: profile.agreementReference,
      verified: profile.verified,
      verifiedAt: profile.verifiedAt,
    },
    stats: clientStats,
    supportingRecords: profile.supportingRecords,
    documents,
    payments,
  }
  flag(db, {
    kind: 'dispute_evidence_exported',
    reference: `client-${client.id}-${randomUUID()}`,
    amountCents: 0,
    detail: `Evidence package exported for ${client.name}: ${documents.length} documents and ${payments.length} payment records.`,
    review: false,
  })
  return { filename: `patrick-fanella-client-${client.id}-evidence.json`, package: packageData }
}

/** Client-specific context that makes invoice and payment risk visible to the office. */
export function riskClients(db, action, input = {}) {
  migrate(db)
  if (!String(action).startsWith('risk.')) throw fail('Unknown risk action.', 404)
  if (action === 'risk.client.list') {
    return {
      clients: db
        .prepare('SELECT id FROM office_clients ORDER BY name COLLATE NOCASE')
        .all()
        .map((row) => summary(db, row.id)),
    }
  }
  if (action === 'risk.client.get') return summary(db, input.clientId)
  if (action === 'risk.client.save') return save(db, input)
  if (action === 'risk.evidence.export') return evidence(db, input)
  throw fail('Unknown risk action.', 404)
}
