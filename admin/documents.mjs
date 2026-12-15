import { chromium } from '@playwright/test'
import { footerFor, loadContext, renderHtml } from '../business/documents.mjs'

const types = new Set(['invoice', 'proposal', 'agreement', 'sow', 'nda'])
const statuses = new Set(['draft', 'sent', 'paid'])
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
}

function client(row) {
  return { ...row, address: parse(row.address) }
}
function document(row) {
  return { ...row, data: parse(row.data) }
}
function listClients(db) {
  return db.prepare('SELECT * FROM office_clients ORDER BY name COLLATE NOCASE').all().map(client)
}
function listDocuments(db) {
  return db
    .prepare(
      `SELECT d.*, c.name AS client_name FROM office_documents d
    LEFT JOIN office_clients c ON c.id = d.client_id ORDER BY d.updated_at DESC`,
    )
    .all()
    .map(document)
}
function cleanClient(input = {}) {
  const name = String(input.name ?? '').trim()
  if (!name) fail('Client name is required.')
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
  }
}
function cleanDocument(input = {}) {
  const type = String(input.type ?? '').trim()
  if (!types.has(type)) fail('Choose a document type.')
  const data = { ...(input.data && typeof input.data === 'object' ? input.data : {}), type }
  if (type === 'invoice' && !String(data.number ?? '').trim()) {
    const year = new Date().getUTCFullYear()
    data.number = `${year}-${String(Number(input.invoiceSequence ?? 0)).padStart(3, '0')}`
  }
  return {
    type,
    clientId: input.clientId ? Number(input.clientId) : null,
    status: statuses.has(input.status) ? input.status : 'draft',
    data,
  }
}
function nextInvoiceSequence(db) {
  const year = new Date().getUTCFullYear()
  const used = db.prepare(
    "SELECT id FROM office_documents WHERE type='invoice' AND json_extract(data,'$.number')=?",
  )
  db.prepare("INSERT INTO office_counters(key,value) VALUES('invoice',0) ON CONFLICT(key) DO NOTHING").run()
  const next = db.prepare("UPDATE office_counters SET value=value+1 WHERE key='invoice' RETURNING value")
  let sequence
  do {
    sequence = next.get().value
  } while (used.get(year + '-' + String(sequence).padStart(3, '0')))
  return sequence
}

async function pdf(data, savedTerms = {}) {
  const ctx = await loadContext()
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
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
      headerTemplate: '<span></span>',
      footerTemplate: footerFor(data, ctx),
    })
  } finally {
    await browser.close()
  }
}
async function defaultTerms() {
  return (await loadContext()).terms
}

/**
 * Private document-office RPC handler. `db` is a node:sqlite DatabaseSync.
 * Return values are JSON-safe except `docs.pdf`, which returns a PDF Response.
 */
export async function documents(db, action, input = {}) {
  migrate(db)
  if (!String(action).startsWith('docs.')) fail('Unknown document action.')
  switch (action) {
    case 'docs.list':
      return { documents: listDocuments(db), clients: listClients(db) }
    case 'docs.get': {
      const row = db.prepare('SELECT * FROM office_documents WHERE id = ?').get(Number(input.id))
      if (!row) fail('Document not found.')
      return { document: document(row) }
    }
    case 'docs.save': {
      if (input.status === 'paid') fail('Mark a sent invoice paid from its saved copy.')
      const invoiceSequence =
        input.type === 'invoice' && !String(input.data?.number ?? '').trim() ? nextInvoiceSequence(db) : 0
      const value = cleanDocument({ ...input, invoiceSequence })
      if (value.status === 'sent' && !value.data.terms)
        value.data.terms = {
          ...(await defaultTerms()),
          ...parse(db.prepare("SELECT value FROM office_settings WHERE key='terms'").get()?.value),
        }
      if (value.status === 'sent') {
        const ctx = await loadContext()
        try {
          renderHtml(value.data, ctx)
        } catch (error) {
          fail(error.message)
        }
      }
      if (
        value.type === 'invoice' &&
        db
          .prepare(
            "SELECT id FROM office_documents WHERE type='invoice' AND json_extract(data,'$.number')=? AND id!=?",
          )
          .get(value.data.number, Number(input.id || 0))
      )
        fail('This invoice number is already in use.')
      const timestamp = now()
      if (input.id) {
        const existing = db.prepare('SELECT status FROM office_documents WHERE id = ?').get(Number(input.id))
        if (!existing) fail('Document not found.')
        if (existing.status !== 'draft') fail('Sent and paid documents are locked. Duplicate it to make changes.')
        db.prepare(
          'UPDATE office_documents SET type=?, status=?, client_id=?, data=?, updated_at=? WHERE id=?',
        ).run(value.type, value.status, value.clientId, JSON.stringify(value.data), timestamp, Number(input.id))
        return {
          document: document(db.prepare('SELECT * FROM office_documents WHERE id=?').get(Number(input.id))),
        }
      }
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
    case 'docs.duplicate': {
      const original = db.prepare('SELECT * FROM office_documents WHERE id=?').get(Number(input.id))
      if (!original) fail('Document not found.')
      const timestamp = now()
      const copied = parse(original.data)
      delete copied.terms
      if (original.type === 'invoice') {
        const year = new Date().getUTCFullYear()
        copied.number = `${year}-${String(nextInvoiceSequence(db)).padStart(3, '0')}`
      }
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
    case 'docs.pdf': {
      const row = db.prepare('SELECT * FROM office_documents WHERE id=?').get(Number(input.id))
      if (!row) fail('Document not found.')
      const documentData = parse(row.data)
      const savedTerms =
        documentData.terms ?? parse(db.prepare("SELECT value FROM office_settings WHERE key='terms'").get()?.value)
      const bytes = await pdf(documentData, savedTerms)
      const name = `${row.type}-${row.id}.pdf`
      return new Response(bytes, {
        headers: { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename="${name}"` },
      })
    }
    case 'docs.preview': {
      try {
        const value = cleanDocument(input)
        if (value.type === 'invoice' && !input.data?.number) value.data.number = 'Draft'
        const savedTerms = parse(db.prepare("SELECT value FROM office_settings WHERE key='terms'").get()?.value)
        const ctx = await loadContext()
        return {
          html: renderHtml(value.data, {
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
            'UPDATE office_clients SET name=?,email=?,attention=?,address=?,notes=?,updated_at=? WHERE id=?',
          )
          .run(
            value.name,
            value.email,
            value.attention,
            JSON.stringify(value.address),
            value.notes,
            timestamp,
            Number(input.id),
          )
        if (!result.changes) fail('Client not found.')
        return { client: client(db.prepare('SELECT * FROM office_clients WHERE id=?').get(Number(input.id))) }
      }
      const result = db
        .prepare(
          'INSERT INTO office_clients (name,email,attention,address,notes,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',
        )
        .run(
          value.name,
          value.email,
          value.attention,
          JSON.stringify(value.address),
          value.notes,
          timestamp,
          timestamp,
        )
      return {
        client: client(db.prepare('SELECT * FROM office_clients WHERE id=?').get(Number(result.lastInsertRowid))),
      }
    }
    case 'docs.client.delete': {
      db.prepare('DELETE FROM office_clients WHERE id=?').run(Number(input.id))
      return { deleted: true }
    }
    case 'docs.paid': {
      const row = db.prepare('SELECT * FROM office_documents WHERE id=?').get(Number(input.id))
      if (!row) fail('Document not found.')
      if (row.type !== 'invoice' || row.status !== 'sent') fail('Only sent documents can be marked paid.')
      db.prepare("UPDATE office_documents SET status='paid', updated_at=? WHERE id=?").run(now(), Number(input.id))
      return { document: document(db.prepare('SELECT * FROM office_documents WHERE id=?').get(Number(input.id))) }
    }
    case 'docs.terms.get':
      return {
        terms: {
          ...(await defaultTerms()),
          ...parse(db.prepare("SELECT value FROM office_settings WHERE key='terms'").get()?.value),
        },
      }
    case 'docs.terms.save': {
      const terms = input.terms && typeof input.terms === 'object' ? input.terms : fail('Terms must be an object.')
      db.prepare(
        "INSERT INTO office_settings(key,value) VALUES('terms',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).run(JSON.stringify(terms))
      return { terms }
    }
    default:
      fail('Unknown document action.')
  }
}
