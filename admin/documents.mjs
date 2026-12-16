import { remaining, rowsFor, recordPayment } from './ledger.mjs'
import { isCollecting } from './terminal.mjs'
import QRCode from 'qrcode'
import { addDays, invoiceTotals } from '../business/lib.mjs'
import { forRendering, paymentOptions } from './invoice-payments.mjs'
import { chromium } from '@playwright/test'
import { footerFor, loadContext, renderHtml } from '../business/documents.mjs'

const types = new Set(['invoice', 'proposal', 'agreement', 'sow', 'nda'])
const statuses = new Set(['draft', 'sent', 'paid'])
const numberedTypes = new Set(['invoice', 'sow'])
const maxDocumentSequence = 999999
const now = () => new Date().toISOString()
const parse = (value) => (value ? JSON.parse(value) : {})
const fail = (message) => {
  const error = new Error(message)
  error.status = 400
  throw error
}

/** Create the tables used by the private office. It is safe on every request. */
function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS office_clients (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT, attention TEXT,
      address TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS office_documents (
      id INTEGER PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft',
      client_id INTEGER REFERENCES office_clients(id) ON DELETE SET NULL,
      data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS office_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS office_counters (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
  `)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('office_clients') WHERE name='profile'").get())
    db.exec("ALTER TABLE office_clients ADD COLUMN profile TEXT NOT NULL DEFAULT '{}'")
}

function client(row) {
  return { ...row, address: parse(row.address), profile: parse(row.profile) }
}
function document(row) {
  return { ...row, data: parse(row.data) }
}
function listClients(db) {
  return db.prepare('SELECT * FROM office_clients ORDER BY name COLLATE NOCASE').all().map(client)
}
function invoiceSummary(db, doc) {
  if (doc.type !== 'invoice' || doc.status === 'draft') return doc
  const { data } = doc
  const { subtotal } = invoiceTotals(data)
  const due = data.due || addDays(data.issued, data.paymentTermsDays ?? data.terms?.paymentTermsDays ?? 0)
  return { ...doc, due, subtotal, outstanding: doc.status === 'paid' ? 0 : remaining(db, doc.id) }
}
function listDocuments(db) {
  return db
    .prepare(
      `SELECT d.*, c.name AS client_name FROM office_documents d
    LEFT JOIN office_clients c ON c.id = d.client_id ORDER BY d.updated_at DESC`,
    )
    .all()
    .map(document)
    .map((doc) => invoiceSummary(db, doc))
}
function cleanClient(input = {}) {
  const name = String(input.name ?? '').trim()
  if (!name) fail('Client name is required.')
  const profile = {}
  const source = input.profile || {}
  for (const key of [
    'entity',
    'signerName',
    'signerTitle',
    'signerEmail',
    'billingEmail',
    'billingContact',
    'invoiceRecipientEmail',
    'invoiceRecipientName',
    'project',
    'purchaseOrder',
    'agreement',
  ]) {
    const value = String(source[key] ?? '').trim()
    if (value) profile[key] = value
  }
  for (const key of ['paymentTermsDays', 'hourlyRate', 'fixedFee']) {
    const value = source[key]
    if (value == null || value === '') continue
    if (!Number.isFinite(value) || value < 0) fail('Enter a nonnegative rate or payment term.')
    profile[key] = value
  }
  if (profile.paymentTermsDays != null && !Number.isSafeInteger(profile.paymentTermsDays))
    fail('Enter whole days for payment terms.')
  if (profile.hourlyRate != null && profile.fixedFee != null)
    fail('Choose a fixed fee or an hourly rate for this project.')
  const address = Array.isArray(input.address)
    ? input.address
        .map(String)
        .map((s) => s.trim())
        .filter(Boolean)
    : String(input.address ?? '')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
  return {
    name,
    email: String(input.email ?? '').trim(),
    attention: String(input.attention ?? '').trim(),
    address,
    notes: String(input.notes ?? '').trim(),
    profile: JSON.stringify(profile),
  }
}
function cleanDocument(input = {}) {
  const type = String(input.type ?? '').trim()
  if (!types.has(type)) fail('Choose a document type.')
  const data = { ...(input.data && typeof input.data === 'object' ? input.data : {}), type }
  if (data.payment != null) {
    if (type !== 'invoice') fail('Payment options are only available for invoices.')
    data.payment = paymentOptions(data.payment)
    delete data.paymentInstructions
  }
  delete data.paymentLink
  delete data.checkoutQR
  delete data.redacted
  delete data.redactedQR
  delete data.paymentLabels
  return {
    type,
    clientId: input.clientId ? Number(input.clientId) : null,
    status: statuses.has(input.status) ? input.status : 'draft',
    data,
  }
}
function documentYear(type, data = {}) {
  const value = type === 'invoice' ? data.issued : data.date
  const match = /^([0-9]{4})-[0-9]{2}-[0-9]{2}$/.exec(String(value ?? ''))
  return match ? match[1] : String(new Date().getUTCFullYear())
}
function documentNumber(type, year, sequence) {
  const serial = String(sequence).padStart(3, '0')
  return type === 'invoice' ? `${year}-${serial}` : `SOW-${year}-${serial}`
}
function numberParts(type, number) {
  const match = new RegExp(`^${type === 'invoice' ? '' : 'SOW-'}(\\d{4})-(\\d+)$`).exec(String(number ?? ''))
  if (!match) return null
  const sequence = Number(match[2])
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > maxDocumentSequence)
    fail(
      `Use a ${type === 'invoice' ? 'invoice' : 'statement of work'} sequence from 001 to ${maxDocumentSequence}.`,
    )
  return { year: match[1], sequence }
}
function counterKey(db, type, year) {
  const key = `document:${type}:${year}`
  if (db.prepare('SELECT 1 FROM office_counters WHERE key=?').get(key)) return key
  let recorded = 0
  const numbers = db.prepare(
    "SELECT json_extract(data,'$.number') AS number FROM office_documents WHERE type=?",
  )
  for (const row of numbers.iterate(type)) {
    try {
      const parts = numberParts(type, row.number)
      if (parts?.year === year) recorded = Math.max(recorded, parts.sequence)
    } catch {
      // Ignore historic nonstandard numbers when seeding a new counter.
    }
  }
  // The first version stored all invoice sequences under this key. Preserve that
  // history for this year's invoices while moving to per-year counters.
  const legacy =
    type === 'invoice' && year === String(new Date().getUTCFullYear())
      ? Number(db.prepare("SELECT value FROM office_counters WHERE key='invoice'").get()?.value ?? 0)
      : 0
  db.prepare('INSERT INTO office_counters(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING').run(
    key,
    Math.max(recorded, legacy),
  )
  return key
}
function nextDocumentNumber(db, type, data = {}) {
  const year = documentYear(type, data)
  const key = counterKey(db, type, year)
  const next = db
    .prepare('UPDATE office_counters SET value=value+1 WHERE key=? AND value < ? RETURNING value')
    .get(key, maxDocumentSequence)
  if (!next) fail('No more automatic numbers are available for this year.')
  return documentNumber(type, year, next.value)
}
function recordManualNumber(db, type, number) {
  if (!numberedTypes.has(type)) return
  const parts = numberParts(type, number)
  if (!parts) return
  const key = counterKey(db, type, parts.year)
  db.prepare('UPDATE office_counters SET value=MAX(value,?) WHERE key=?').run(parts.sequence, key)
}
function assertUniqueNumber(db, type, number, id = 0) {
  if (!numberedTypes.has(type)) return
  if (
    db
      .prepare("SELECT id FROM office_documents WHERE type=? AND json_extract(data,'$.number')=? AND id!=?")
      .get(type, number, id)
  )
    fail(`This ${type === 'invoice' ? 'invoice' : 'statement of work'} number is already in use.`)
}

async function pdf(data, savedTerms = {}) {
  const ctx = await loadContext()
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ offline: true, javaScriptEnabled: false })
    let html
    try {
      html = renderHtml(data, { ...ctx, terms: { ...ctx.terms, ...savedTerms } })
    } catch (error) {
      fail(error.message)
    }
    await page.setContent(html, { waitUntil: 'load' })
    await page.evaluate(() => document.fonts.ready)
    return await page.pdf({
      preferCSSPageSize: true,
      printBackground: true,
      tagged: true,
      outline: true,
      displayHeaderFooter: true,
      headerTemplate: data.redacted
        ? '<div style="width:100%;text-align:center;font:bold 11px monospace;color:#a13232">REDACTED — NOT FOR PAYMENT</div>'
        : '<span></span>',
      footerTemplate: footerFor(data, ctx),
    })
  } finally {
    await browser.close()
  }
}
async function defaultTerms() {
  return (await loadContext()).terms
}

function insertDocument(db, value, timestamp) {
  const result = db
    .prepare(
      'INSERT INTO office_documents (type,status,client_id,data,created_at,updated_at) VALUES (?,?,?,?,?,?)',
    )
    .run(value.type, value.status, value.clientId, JSON.stringify(value.data), timestamp, timestamp)
  return {
    document: document(
      db.prepare('SELECT * FROM office_documents WHERE id=?').get(Number(result.lastInsertRowid)),
    ),
  }
}

// The billing transaction must allocate the number and reserve the source rows without yielding.
export function createBillingDraft(db, clientId, data, paymentKey) {
  const value = cleanDocument({ clientId, type: 'invoice', status: 'draft', data })
  forRendering(db, paymentKey, value.data)
  value.data.number = nextDocumentNumber(db, 'invoice', value.data)
  assertUniqueNumber(db, 'invoice', value.data.number, 0)
  return insertDocument(db, value, now()).document
}

/**
 * Private document-office RPC handler. `db` is a node:sqlite DatabaseSync.
 * Return values are JSON-safe except `docs.pdf`, which returns a PDF Response.
 */
export async function documents(db, action, input = {}, { paymentKey, reauthenticate, stripe } = {}) {
  migrate(db)
  if (!String(action).startsWith('docs.')) fail('Unknown document action.')
  switch (action) {
    case 'docs.list':
      return {
        documents: listDocuments(db).map((doc) =>
          doc.data.payment?.stripe ? { ...doc, stripeStatus: stripe?.status(doc.id) } : doc,
        ),
        clients: listClients(db),
      }
    case 'docs.get': {
      const row = db.prepare('SELECT * FROM office_documents WHERE id = ?').get(Number(input.id))
      if (!row) fail('Document not found.')
      return { document: document(row) }
    }
    case 'docs.save': {
      if (input.status === 'paid') fail('Mark a sent invoice paid from its saved copy.')
      const value = cleanDocument(input)
      if (value.data.payment?.stripe && value.status === 'sent') {
        if (!stripe) fail('Connect Stripe before sending this invoice.')
        let balance
        try {
          balance = invoiceTotals(value.data).balance
        } catch {
          fail('Check the invoice amounts.')
        }
        if (!Number.isSafeInteger(balance) || balance < 50 || balance > 99999999)
          fail('Stripe requires a balance between $0.50 and $999,999.99.')
      }
      const printable = forRendering(db, paymentKey, value.data)
      const autoNumber = numberedTypes.has(value.type) && !String(value.data.number ?? '').trim()
      if (autoNumber) value.data.number = 'Draft'
      if (value.status === 'sent')
        value.data.terms = {
          ...(await defaultTerms()),
          ...parse(db.prepare("SELECT value FROM office_settings WHERE key='terms'").get()?.value),
          ...value.data.terms,
        }
      if (value.status === 'sent') {
        const ctx = await loadContext()
        try {
          renderHtml({ ...printable, number: value.data.number, terms: value.data.terms }, ctx)
        } catch (error) {
          fail(error.message)
        }
      }
      const timestamp = now()
      if (input.id) {
        const existing = db
          .prepare('SELECT status,client_id,type FROM office_documents WHERE id = ?')
          .get(Number(input.id))
        if (!existing) fail('Document not found.')
        if (
          (existing.client_id !== value.clientId || existing.type !== value.type) &&
          ['office_time_entries', 'office_billing_charges', 'office_expenses'].some(
            (table) =>
              db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(table) &&
              db.prepare('SELECT 1 FROM ' + table + ' WHERE document_id=?').get(Number(input.id)),
          )
        )
          fail(
            'This invoice is linked to recorded work. Delete the draft to release its entries before changing clients.',
          )
        if (existing.status !== 'draft')
          fail('Sent and paid documents are locked. Duplicate it to make changes.')
      }
      if (value.clientId && !db.prepare('SELECT 1 FROM office_clients WHERE id=?').get(value.clientId))
        fail('This client no longer exists. Choose another client.')
      if (autoNumber) value.data.number = nextDocumentNumber(db, value.type, value.data)
      assertUniqueNumber(db, value.type, value.data.number, Number(input.id || 0))
      if (!autoNumber) recordManualNumber(db, value.type, value.data.number)
      if (input.id) {
        db.prepare(
          'UPDATE office_documents SET type=?, status=?, client_id=?, data=?, updated_at=? WHERE id=?',
        ).run(
          value.type,
          value.status,
          value.clientId,
          JSON.stringify(value.data),
          timestamp,
          Number(input.id),
        )
        return {
          document: document(db.prepare('SELECT * FROM office_documents WHERE id=?').get(Number(input.id))),
        }
      }
      return insertDocument(db, value, timestamp)
    }
    case 'docs.duplicate': {
      const original = db.prepare('SELECT * FROM office_documents WHERE id=?').get(Number(input.id))
      if (!original) fail('Document not found.')
      const timestamp = now()
      const copied = parse(original.data)
      delete copied.terms
      if (original.type === 'invoice') {
        copied.applyLateFee = false
        if (copied.payment) {
          copied.payment.includeBank = false
          copied.payment.includeWire = false
        }
        delete copied.payments
        delete copied.period
        delete copied.due
        copied.issued = now().slice(0, 10)
      }
      if (numberedTypes.has(original.type)) copied.number = nextDocumentNumber(db, original.type, copied)
      const result = db
        .prepare(
          'INSERT INTO office_documents (type,status,client_id,data,created_at,updated_at) VALUES (?,?,?,?,?,?)',
        )
        .run(original.type, 'draft', original.client_id, JSON.stringify(copied), timestamp, timestamp)
      return {
        document: document(
          db.prepare('SELECT * FROM office_documents WHERE id=?').get(Number(result.lastInsertRowid)),
        ),
      }
    }
    case 'docs.delete': {
      const row = db.prepare('SELECT status FROM office_documents WHERE id=?').get(Number(input.id))
      if (!row) return { deleted: false }
      if (row.status !== 'draft') fail('Only drafts can be removed.')
      db.prepare('DELETE FROM office_documents WHERE id=?').run(Number(input.id))
      return { deleted: true }
    }
    case 'docs.pdf':
      return documentPdf(db, input, { paymentKey, stripe, reauthenticate })
    case 'docs.redacted':
      return documentPdf(db, input, { paymentKey, reauthenticate, redacted: true })
    case 'docs.preview': {
      try {
        const value = cleanDocument(input)
        if (numberedTypes.has(value.type) && !input.data?.number) value.data.number = 'Draft'
        const savedTerms = parse(
          db.prepare("SELECT value FROM office_settings WHERE key='terms'").get()?.value,
        )
        const ctx = await loadContext()
        const printable = forRendering(db, paymentKey, value.data)
        if (input.id && value.type === 'invoice' && value.data.payment?.stripe && stripe) {
          const sent = db
            .prepare("SELECT data FROM office_documents WHERE id=? AND type='invoice' AND status='sent'")
            .get(Number(input.id))
          if (sent && parse(sent.data).payment?.stripe) await addCheckout(printable, stripe, Number(input.id))
        }
        return {
          html: renderHtml(printable, {
            ...ctx,
            assets: {
              ...ctx.assets,
              body: '/admin/body.woff2',
              display: '/admin/display.woff2',
              mono: '/admin/mono.woff2',
            },
            terms: { ...ctx.terms, ...savedTerms },
          }),
        }
      } catch (error) {
        return { error: error.message }
      }
    }
    case 'docs.clients':
      return { clients: listClients(db) }
    case 'docs.client.save': {
      const value = cleanClient(input)
      const timestamp = now()
      if (input.id) {
        const result = db
          .prepare(
            'UPDATE office_clients SET name=?,email=?,attention=?,address=?,notes=?,profile=COALESCE(?,profile),updated_at=? WHERE id=?',
          )
          .run(
            value.name,
            value.email,
            value.attention,
            JSON.stringify(value.address),
            value.notes,
            input.profile === undefined ? null : value.profile,
            timestamp,
            Number(input.id),
          )
        if (!result.changes) fail('Client not found.')
        return { client: client(db.prepare('SELECT * FROM office_clients WHERE id=?').get(Number(input.id))) }
      }
      const result = db
        .prepare(
          'INSERT INTO office_clients (name,email,attention,address,notes,profile,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
        )
        .run(
          value.name,
          value.email,
          value.attention,
          JSON.stringify(value.address),
          value.notes,
          value.profile,
          timestamp,
          timestamp,
        )
      return {
        client: client(
          db.prepare('SELECT * FROM office_clients WHERE id=?').get(Number(result.lastInsertRowid)),
        ),
      }
    }
    case 'docs.client.delete': {
      if (
        db.prepare("SELECT 1 FROM sqlite_master WHERE name='office_billing_projects'").get() &&
        db.prepare('SELECT 1 FROM office_billing_projects WHERE client_id=?').get(Number(input.id))
      )
        fail('Keep clients with billing projects to preserve work and expenses.')
      db.prepare('DELETE FROM office_clients WHERE id=?').run(Number(input.id))
      return { deleted: true }
    }
    case 'docs.paid': {
      const row = db.prepare('SELECT * FROM office_documents WHERE id=?').get(Number(input.id))
      if (!row) fail('Document not found.')
      if (row.type !== 'invoice' || row.status !== 'sent') fail('Only sent documents can be marked paid.')
      if (parse(row.data).payment?.stripe && (!stripe || !stripe.canMarkPaid(row.id)))
        fail('Check Stripe before marking paid. A checkout may still be active.')
      if (isCollecting(db, row.id)) fail('A reader payment is in progress.')
      const due = remaining(db, row.id)
      if (due > 0)
        recordPayment(db, {
          documentId: row.id,
          source: 'manual',
          reference: 'settled-' + row.id,
          method: 'Manual',
          amountCents: due,
        })
      else db.prepare("UPDATE office_documents SET status='paid',updated_at=? WHERE id=?").run(now(), row.id)
      return {
        document: document(db.prepare('SELECT * FROM office_documents WHERE id=?').get(Number(input.id))),
      }
    }
    case 'docs.terms.get':
      return {
        terms: {
          ...(await defaultTerms()),
          ...parse(db.prepare("SELECT value FROM office_settings WHERE key='terms'").get()?.value),
        },
      }
    case 'docs.terms.save': {
      const terms =
        input.terms && typeof input.terms === 'object' ? input.terms : fail('Terms must be an object.')
      db.prepare(
        "INSERT INTO office_settings(key,value) VALUES('terms',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).run(JSON.stringify(terms))
      return { terms }
    }
    default:
      fail('Unknown document action.')
  }
}

export function safePortalPdf(db, id, paymentKey, stripe) {
  return documentPdf(db, { id }, { paymentKey, stripe, portal: true })
}
async function addCheckout(printable, stripe, id) {
  printable.paymentLink = stripe.link(id)
  printable.checkoutQR = await QRCode.toDataURL(printable.paymentLink, { margin: 4, width: 240 })
}
function redactInvoice(data) {
  const redacted = structuredClone(data)
  const online = data.payment?.online || data.payment?.stripe
  const stripe = data.payment?.stripe === true
  redacted.client = { name: String(redacted.client?.entity || 'Client') }
  delete redacted.notes
  delete redacted.purchaseOrder
  delete redacted.paymentLabels
  delete redacted.payment
  delete redacted.paymentInstructions
  delete redacted.paymentLink
  delete redacted.checkoutQR
  delete redacted.from
  redacted.payments = (redacted.payments || []).map(({ date, amount }) => ({ date, amount }))
  redacted.paymentInstructions = [
    'Payment details have been redacted. This copy cannot be used to make a payment.',
  ]
  if (online) redacted.paymentLink = 'https://example.invalid/pay/sample'
  redacted.redacted = true
  redacted.redactedQR = stripe
  return redacted
}
async function documentPdf(
  db,
  input,
  { paymentKey, stripe, reauthenticate, portal = false, redacted = false },
) {
  const row = db.prepare('SELECT * FROM office_documents WHERE id=?').get(Number(input.id))
  if (!row) fail('Document not found.')
  let documentData = parse(row.data)
  if (redacted) {
    if (row.type !== 'invoice') fail('Redacted export is available for invoices only.')
    documentData = redactInvoice(documentData)
  }
  const savedTerms =
    documentData.terms ??
    parse(db.prepare("SELECT value FROM office_settings WHERE key='terms'").get()?.value)
  if (portal) {
    if (row.type !== 'invoice' || !['sent', 'paid'].includes(row.status)) fail('Invoice unavailable.')
    if (documentData.payment)
      documentData.payment = { ...documentData.payment, includeBank: false, includeWire: false }
  }
  if (!redacted && (documentData.payment?.includeBank || documentData.payment?.includeWire)) {
    if (!reauthenticate) fail('Verify your identity to export bank details.')
    await reauthenticate()
  }
  const printable = forRendering(db, paymentKey, documentData, !portal)
  if (portal) {
    printable.paymentInstructions = ['Contact Patrick directly for transfer instructions.']
    delete printable.paymentLink
    delete printable.paymentLabels
  }
  if (row.type === 'invoice' && row.status !== 'draft') {
    const { transactions } = rowsFor(db, row.id)
    const entries = transactions
      .filter((t) => t.state === 'succeeded' && t.kind === 'payment')
      .map((t) => ({
        date: t.createdAt.slice(0, 10),
        method: redacted ? undefined : portal ? (t.source === 'manual' ? 'Manual' : 'Stripe') : t.method,
        amount: t.amountCents / 100,
      }))
    printable.payments = [...(documentData.payments || []), ...entries]
    const due = invoiceTotals(printable).balance
    if (row.status === 'paid' && due > 0)
      printable.payments.push({ date: row.updated_at.slice(0, 10), method: 'Payment', amount: due / 100 })
  }
  if (!redacted && documentData.payment?.stripe && row.status === 'sent') {
    if (!stripe && !portal) fail('Reconnect Stripe before exporting this invoice.')
    if (stripe) await addCheckout(printable, stripe, row.id)
  }
  const bytes = await pdf(printable, savedTerms)
  const name = `${row.type}-${row.id}${redacted ? '-redacted' : ''}.pdf`
  return new Response(bytes, {
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="${name}"`,
    },
  })
}
