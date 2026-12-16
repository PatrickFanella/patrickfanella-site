import { invoiceTotals, money } from '../business/lib.mjs'
import { randomUUID } from 'node:crypto'
import { isCollecting } from './terminal.mjs'
import { flag, held } from './risk-store.mjs'

const iso = () => new Date().toISOString()
const fail = (message, status = 400) => Object.assign(new Error(message), { status })
const parse = (value) => (value ? JSON.parse(value) : {})

function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS office_payment_ledger (
    id INTEGER PRIMARY KEY,
    document_id INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('payment','refund','dispute','adjustment')),
    source TEXT NOT NULL CHECK(source IN ('stripe','terminal','manual')),
    method TEXT NOT NULL,
    reference TEXT NOT NULL UNIQUE,
    amount_cents INTEGER NOT NULL,
    fee_cents INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'succeeded',
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS office_payment_ledger_document ON office_payment_ledger(document_id,created_at);
  CREATE TABLE IF NOT EXISTS office_refund_reservations (
    id TEXT PRIMARY KEY, original_transaction_id INTEGER NOT NULL, amount_cents INTEGER NOT NULL,
    created_at TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS office_refund_reservations_original ON office_refund_reservations(original_transaction_id);`)
}

function invoice(db, documentId) {
  const hasClients = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='office_clients'")
    .get()
  const row = db
    .prepare(
      hasClients
        ? `SELECT d.id,d.status,d.data,c.name client_name FROM office_documents d
          LEFT JOIN office_clients c ON c.id=d.client_id WHERE d.id=?`
        : 'SELECT id,status,data,NULL client_name FROM office_documents WHERE id=?',
    )
    .get(Number(documentId))
  if (!row || !['sent', 'paid'].includes(row.status)) throw fail('Choose a sent invoice.', 404)
  const data = parse(row.data)
  if (data.type !== 'invoice') throw fail('Choose an invoice.')
  const totals = invoiceTotals(data)
  return { ...row, data, totalCents: totals.subtotal, legacyPaidCents: totals.paid }
}

function collected(db, documentId) {
  return db
    .prepare(
      `SELECT COALESCE(SUM(amount_cents),0) amount FROM office_payment_ledger
       WHERE document_id=? AND state='succeeded' AND amount_cents>0 AND kind IN ('payment','adjustment')`,
    )
    .get(Number(documentId)).amount
}

/** The due balance is authoritative from document totals plus posted ledger entries. */
export function remaining(db, documentId) {
  migrate(db)
  const item = invoice(db, documentId)
  if (
    item.status === 'paid' &&
    !db.prepare('SELECT 1 FROM office_payment_ledger WHERE document_id=?').get(item.id)
  )
    return 0
  // Refunds and disputes are revenue/reconciliation events, not a new amount
  // for the client to pay. A settled invoice must never reopen because of one.
  return Math.max(0, item.totalCents - item.legacyPaidCents - collected(db, item.id))
}

export function rowsFor(db, documentId) {
  migrate(db)
  const item = invoice(db, documentId)
  const transactions = db
    .prepare('SELECT * FROM office_payment_ledger WHERE document_id=? ORDER BY created_at,id')
    .all(item.id)
    .map((row) => ({
      id: row.id,
      kind: row.kind,
      source: row.source,
      method: row.method,
      reference: row.reference,
      amountCents: row.amount_cents,
      feeCents: row.fee_cents,
      netCents: row.amount_cents - row.fee_cents,
      state: row.state,
      metadata: parse(row.metadata),
      createdAt: row.created_at,
    }))
  return {
    invoice: {
      id: item.id,
      number: String(item.data.number ?? item.id),
      clientName: item.client_name || item.data.client?.name || 'Client',
      totalCents: item.totalCents,
      legacyPaidCents: item.legacyPaidCents,
      remainingCents: remaining(db, item.id),
      status: item.status,
    },
    transactions,
  }
}

function updateStatus(db, documentId) {
  const due = remaining(db, documentId)
  if (!due)
    db.prepare("UPDATE office_documents SET status='paid',updated_at=? WHERE id=? AND status='sent'").run(
      iso(),
      documentId,
    )
  return due
}

/** Insert an immutable settled ledger line. Positive amounts collect, negative amounts reverse. */
export function recordPayment(
  db,
  {
    documentId,
    source,
    reference,
    amountCents,
    feeCents = 0,
    method,
    kind = 'payment',
    state = 'succeeded',
    metadata = {},
  },
) {
  migrate(db)
  if (!['stripe', 'terminal', 'manual'].includes(source)) throw fail('Unknown payment source.')
  if (!['payment', 'refund', 'dispute', 'adjustment'].includes(kind)) throw fail('Unknown transaction kind.')
  if (!Number.isSafeInteger(amountCents) || amountCents === 0)
    throw fail('Enter an exact nonzero amount in cents.')
  if (!Number.isSafeInteger(feeCents) || feeCents < 0) throw fail('Enter a valid processing fee.')
  if (!/^[A-Za-z0-9_.:-]{3,255}$/.test(String(reference)))
    throw fail('Use a provider reference without spaces.')
  const item = invoice(db, documentId)
  const duplicate = db
    .prepare('SELECT document_id FROM office_payment_ledger WHERE reference=?')
    .get(reference)
  if (duplicate) {
    if (duplicate.document_id !== item.id)
      throw fail('That payment reference belongs to another invoice.', 409)
    return rowsFor(db, item.id)
  }
  if (amountCents > 0 && amountCents > remaining(db, item.id))
    throw fail('Payment exceeds the remaining balance.')
  if (amountCents < 0 && -amountCents > collected(db, item.id))
    throw fail('Reversal exceeds collected funds.')
  const ownsTransaction = !db.isTransaction
  try {
    if (ownsTransaction) db.exec('BEGIN IMMEDIATE')
    db.prepare(
      `INSERT INTO office_payment_ledger(document_id,kind,source,method,reference,amount_cents,fee_cents,state,metadata,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      item.id,
      kind,
      source,
      String(method || source).slice(0, 80),
      reference,
      amountCents,
      feeCents,
      state,
      JSON.stringify(metadata),
      iso(),
    )
  } catch (error) {
    if (ownsTransaction && db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
  try {
    updateStatus(db, item.id)
    if (ownsTransaction) db.exec('COMMIT')
  } catch (error) {
    if (ownsTransaction && db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
  return rowsFor(db, item.id)
}

function refundedFor(db, original) {
  const metadata = parse(original.metadata)
  return db
    .prepare(
      `SELECT COALESCE(SUM(-amount_cents),0) amount FROM office_payment_ledger
       WHERE document_id=? AND kind='refund' AND state NOT IN ('failed','canceled')
       AND (json_extract(metadata,'$.originalTransactionId')=? OR json_extract(metadata,'$.charge')=?)`,
    )
    .get(original.document_id, original.id, metadata.charge || '').amount
}

function reservedFor(db, original) {
  return db
    .prepare(
      'SELECT COALESCE(SUM(amount_cents),0) amount FROM office_refund_reservations WHERE original_transaction_id=?',
    )
    .get(original.id).amount
}

function openDispute(db, original) {
  const metadata = parse(original.metadata)
  return db
    .prepare(
      `SELECT 1 FROM office_payment_ledger WHERE document_id=? AND kind='dispute'
       AND state NOT IN ('won','lost','warning_closed')
       AND (json_extract(metadata,'$.originalTransactionId')=? OR json_extract(metadata,'$.charge')=?)`,
    )
    .get(original.document_id, original.id, metadata.charge || '')
}

function receipt(data, id) {
  const transaction = data.transactions.find((row) => row.id === Number(id))
  if (!transaction) throw fail('Receipt not found.', 404)
  return {
    ...data,
    transaction,
    title: `Receipt ${data.invoice.number}`,
    amount: money(transaction.amountCents),
  }
}

function chargeDetails(paymentIntent) {
  const charge =
    paymentIntent.latest_charge && typeof paymentIntent.latest_charge === 'object'
      ? paymentIntent.latest_charge
      : null
  const balance =
    charge?.balance_transaction && typeof charge.balance_transaction === 'object'
      ? charge.balance_transaction
      : null
  return {
    charge,
    feeCents: Number.isSafeInteger(balance?.fee) ? balance.fee : 0,
    netCents: Number.isSafeInteger(balance?.net) ? balance.net : undefined,
  }
}

/** Pull a known Stripe PaymentIntent into the ledger. It never discovers or trusts arbitrary account charges. */
export async function syncCharge(db, client, paymentIntentId) {
  if (!/^pi_[A-Za-z0-9_]+$/.test(String(paymentIntentId))) throw fail('Invalid Stripe payment reference.')
  const known = db
    .prepare(
      "SELECT * FROM office_payment_ledger WHERE source IN ('stripe','terminal') AND kind='payment' AND (reference=? OR json_extract(metadata,'$.paymentIntent')=?)",
    )
    .get(paymentIntentId, paymentIntentId)
  if (!known) throw fail('This Stripe payment is not linked to an invoice.', 404)
  const intent = await client.paymentIntents.retrieve(paymentIntentId, {
    expand: ['latest_charge.balance_transaction'],
  })
  const item = invoice(db, known.document_id)
  const { charge, feeCents } = chargeDetails(intent)
  if (intent.status === 'succeeded' && intent.amount_received > 0) {
    const existing = db
      .prepare("SELECT * FROM office_payment_ledger WHERE reference=? AND source IN ('stripe','terminal')")
      .get(paymentIntentId)
    if (existing) {
      const old = parse(existing.metadata)
      db.prepare('UPDATE office_payment_ledger SET fee_cents=?,metadata=? WHERE id=?').run(
        feeCents,
        JSON.stringify({
          ...old,
          feeKnown: Number.isSafeInteger(charge?.balance_transaction?.fee),
          paymentIntent: paymentIntentId,
          charge: charge?.id || old.charge || null,
        }),
        existing.id,
      )
    } else
      recordPayment(db, {
        documentId: item.id,
        source: known.source,
        method: intent.payment_method_types?.[0] || 'stripe',
        reference: paymentIntentId,
        amountCents: intent.amount_received,
        feeCents,
        metadata: { paymentIntent: paymentIntentId, charge: charge?.id || null },
      })
  }
  const original = db
    .prepare("SELECT * FROM office_payment_ledger WHERE reference=? AND kind='payment'")
    .get(paymentIntentId)
  if (!original || !charge?.id) return rowsFor(db, item.id)
  const mergeRemote = (kind, remote, amountCents) => {
    const existing = db.prepare('SELECT * FROM office_payment_ledger WHERE reference=?').get(remote.id)
    const state = String(remote.status || 'pending')
    const metadata = {
      paymentIntent: paymentIntentId,
      charge: charge.id,
      originalTransactionId: original.id,
      [kind]: remote.id,
    }
    if (existing) {
      db.prepare('UPDATE office_payment_ledger SET state=?,metadata=? WHERE id=?').run(
        state,
        JSON.stringify({ ...parse(existing.metadata), ...metadata }),
        existing.id,
      )
    } else
      recordPayment(db, {
        documentId: item.id,
        source: original.source,
        method: original.method,
        reference: remote.id,
        amountCents,
        feeCents: 0,
        kind,
        state,
        metadata,
      })
  }
  if (client.refunds?.list && (charge.amount_refunded !== 0 || refundedFor(db, original) > 0)) {
    const refunds = await client.refunds.list({ charge: charge.id, limit: 100 })
    for (const refund of refunds.data || []) {
      mergeRemote('refund', refund, -Number(refund.amount || 0))
      if (refund.metadata?.office_reservation)
        db.prepare('DELETE FROM office_refund_reservations WHERE id=? AND original_transaction_id=?').run(
          refund.metadata.office_reservation,
          original.id,
        )
    }
  }
  if (
    client.disputes?.list &&
    (charge.disputed !== false ||
      db.prepare("SELECT 1 FROM office_payment_ledger WHERE kind='dispute' AND document_id=?").get(item.id))
  ) {
    const disputes = await client.disputes.list({ charge: charge.id, limit: 100 })
    for (const dispute of disputes.data || []) {
      mergeRemote('dispute', dispute, -Number(dispute.amount || 0))
    }
  }
  return rowsFor(db, item.id)
}

function csv(value) {
  const text = String(value ?? '')
  return `"${(/^[\s]*[=+\-@]/.test(text) ? "'" : '') + text.replaceAll('"', '""')}"`
}

export async function ledger(db, action, input = {}, { stripe, reauthenticate } = {}) {
  migrate(db)
  if (!String(action).startsWith('ledger.')) throw fail('Unknown ledger action.', 404)
  if (action === 'ledger.invoice') return rowsFor(db, input.documentId)
  if (action === 'ledger.list') {
    const query = String(input.query ?? '')
      .trim()
      .toLowerCase()
    const records = db
      .prepare(
        `SELECT d.id FROM office_documents d LEFT JOIN office_clients c ON c.id=d.client_id
      WHERE d.type='invoice' AND d.status IN ('sent','paid') ORDER BY d.updated_at DESC`,
      )
      .all()
      .map((row) => rowsFor(db, row.id))
      .filter(
        (row) => !query || `${row.invoice.number} ${row.invoice.clientName}`.toLowerCase().includes(query),
      )
    return { invoices: records }
  }
  if (action === 'ledger.csv') {
    const rows = (await ledger(db, 'ledger.list', input, { stripe })).invoices.flatMap((entry) =>
      entry.transactions.map((row) => [
        entry.invoice.number,
        entry.invoice.clientName,
        row.createdAt,
        row.kind,
        row.source,
        row.method,
        row.reference,
        row.amountCents,
        row.feeCents,
        row.netCents,
        row.state,
      ]),
    )
    return {
      csv: [
        'Invoice,Client,Date,Kind,Source,Method,Reference,Amount cents,Fee cents,Net cents,State',
        ...rows.map((row) => row.map(csv).join(',')),
      ].join('\n'),
    }
  }
  if (action === 'ledger.receipt') return receipt(rowsFor(db, input.documentId), input.transactionId)
  if (action === 'ledger.manual') {
    if (stripe && !stripe.canMarkPaid(Number(input.documentId)))
      throw fail('A Stripe or Terminal collection is still active.')
    if (isCollecting(db, Number(input.documentId)))
      throw fail('A card reader is still collecting this invoice.')
    const cents = Number(input.amountCents)
    if (!Number.isSafeInteger(cents) || cents < 1) throw fail('Enter a positive manual payment amount.')
    if (typeof input.reference !== 'string' || !input.reference.trim())
      throw fail('Enter a payment reference.')
    if (/^(?:pi|ch|re|dp)_[A-Za-z0-9_]+$/.test(String(input.reference)))
      throw fail('Use the bank, check, cash or wire reference. Stripe references are reserved.')
    return recordPayment(db, {
      documentId: input.documentId,
      source: 'manual',
      method: String(input.method || 'manual'),
      reference: String(input.reference),
      amountCents: cents,
      feeCents: 0,
    })
  }
  if (action === 'ledger.sync') {
    if (!stripe?.client) throw fail('Connect Stripe before synchronizing payments.', 503)
    return syncCharge(db, stripe.client, input.paymentIntent)
  }
  if (action === 'ledger.refund') {
    if (!stripe?.client || !reauthenticate) throw fail('Connect Stripe before issuing a refund.', 503)
    await reauthenticate()
    const original = db
      .prepare(
        "SELECT * FROM office_payment_ledger WHERE id=? AND document_id=? AND source IN ('stripe','terminal') AND kind='payment' AND state='succeeded'",
      )
      .get(Number(input.transactionId), Number(input.documentId))
    if (!original) throw fail('Choose a completed Stripe payment.')
    if (held(db, original.document_id, true))
      throw fail('Resolve the payment risk review before issuing a refund.', 409)
    const amount = Number(input.amountCents)
    if (!Number.isSafeInteger(amount) || amount < 1) throw fail('Choose a valid refund amount.')
    if (amount >= 100000 && input.confirmLargeRefund !== true)
      throw fail('Confirm this refund amount before issuing it.', 409)
    const charge = parse(original.metadata).charge
    if (!/^ch_[A-Za-z0-9_]+$/.test(charge || ''))
      throw fail('Stripe charge details are unavailable. Synchronize this payment first.')
    // A Stripe refund always returns funds through the original payment method.
    // Check Stripe live before each refund, since a dispute can open between webhooks.
    if (!stripe.client.disputes?.list)
      throw fail('Stripe dispute status is unavailable. Try again later.', 503)
    let disputes
    try {
      disputes = await stripe.client.disputes.list({ charge, limit: 100 })
    } catch {
      throw fail('Stripe dispute status could not be verified. Try again later.', 503)
    }
    if (
      !Array.isArray(disputes?.data) ||
      disputes.has_more ||
      openDispute(db, original) ||
      disputes.data.some((item) => item.status !== 'warning_closed')
    ) {
      flag(db, {
        kind: 'refund_blocked_dispute',
        documentId: original.document_id,
        reference: charge,
        amountCents: amount,
        detail: 'A refund was blocked because Stripe reports an open dispute.',
        review: true,
      })
      throw fail('Resolve the Stripe dispute before issuing a refund.', 409)
    }
    const reservation = randomUUID()
    try {
      db.exec('BEGIN IMMEDIATE')
      if (held(db, original.document_id, true)) throw fail('Resolve the payment review first.', 409)
      if (amount > original.amount_cents - refundedFor(db, original) - reservedFor(db, original))
        throw fail('Choose a valid refund amount.')
      db.prepare(
        'INSERT INTO office_refund_reservations(id,original_transaction_id,amount_cents,created_at) VALUES(?,?,?,?)',
      ).run(reservation, original.id, amount, iso())
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
    let refund
    try {
      refund = await stripe.client.refunds.create(
        { charge, amount, metadata: { office_reservation: reservation } },
        { idempotencyKey: `office-refund-${original.id}-${reservation}` },
      )
    } catch (error) {
      if (error.statusCode >= 400 && error.statusCode < 500 && error.statusCode !== 409)
        db.prepare('DELETE FROM office_refund_reservations WHERE id=?').run(reservation)
      else
        flag(db, {
          kind: 'Refund outcome unknown',
          reference: reservation,
          documentId: original.document_id,
          amountCents: amount,
          detail: 'Check Stripe and synchronize the payment before retrying. The amount remains reserved.',
        })
      throw error
    }
    if (!refund?.id) {
      flag(db, {
        kind: 'Refund outcome unknown',
        reference: reservation,
        documentId: original.document_id,
        amountCents: amount,
        detail: 'Check Stripe and synchronize the payment before retrying.',
      })
      throw fail('Refund outcome unknown. Check Stripe before retrying.', 409)
    }
    if (refund.status === 'failed') {
      db.prepare('DELETE FROM office_refund_reservations WHERE id=?').run(reservation)
      throw fail('Stripe did not accept the refund.')
    }
    try {
      const result = recordPayment(db, {
        documentId: original.document_id,
        source: original.source,
        method: original.method,
        reference: refund.id,
        amountCents: -amount,
        feeCents: 0,
        kind: 'refund',
        state: refund.status === 'succeeded' ? 'succeeded' : 'pending',
        metadata: {
          paymentIntent: parse(original.metadata).paymentIntent,
          charge,
          originalTransactionId: original.id,
          refund: refund.id,
        },
      })
      db.prepare('DELETE FROM office_refund_reservations WHERE id=?').run(reservation)
      if (amount >= 100000)
        flag(db, {
          kind: 'large_refund',
          documentId: original.document_id,
          reference: refund.id,
          amountCents: amount,
          detail: 'A large refund was issued to the original payment method.',
          review: false,
        })
      return result
    } catch (error) {
      // Keep the reservation if Stripe accepted the refund but recording it failed.
      // This fail-closed state prevents a second refund until the payment is reconciled.
      throw error
    }
  }
  throw fail('Unknown ledger action.', 404)
}
