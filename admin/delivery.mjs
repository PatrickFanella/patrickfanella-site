import { randomUUID } from 'node:crypto'
import resume from '../src/content/resume.json' with { type: 'json' }
import { documents } from './documents.mjs'
import { forRendering } from './invoice-payments.mjs'
import { remaining } from './ledger.mjs'
import { isCollecting } from './terminal.mjs'
import { addDays } from '../business/lib.mjs'

const fail = (message, status = 400) => {
  throw Object.assign(new Error(message), { status })
}
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
  )

function setup(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS office_invoice_delivery (
    document_id INTEGER PRIMARY KEY REFERENCES office_documents(id) ON DELETE CASCADE,
    id TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL, state TEXT NOT NULL,
    created_at TEXT NOT NULL, sent_at TEXT, error TEXT NOT NULL DEFAULT ''
  )`)
  db.exec(`CREATE TABLE IF NOT EXISTS office_invoice_revisions (
    id INTEGER PRIMARY KEY,document_id INTEGER NOT NULL,prior_data TEXT NOT NULL,
    prior_delivery TEXT NOT NULL,created_at TEXT NOT NULL,reason TEXT NOT NULL
  )`)
}

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
}

function hasLedger(db, documentId) {
  return (
    hasTable(db, 'office_payment_ledger') &&
    !!db.prepare('SELECT 1 FROM office_payment_ledger WHERE document_id=?').get(documentId)
  )
}

function hasLegacyPayments(data) {
  return Array.isArray(data.payments) && data.payments.length > 0
}

function invoice(db, id, needsRecipient = false) {
  const row = db
    .prepare(
      `SELECT d.*,c.email client_email,c.attention client_attention,c.name client_name
      FROM office_documents d LEFT JOIN office_clients c ON c.id=d.client_id WHERE d.id=?`,
    )
    .get(Number(id))
  if (!row || row.type !== 'invoice' || row.status !== 'sent') fail('Choose a sent invoice.', 404)
  const data = JSON.parse(row.data)
  const recipient = String(data.client?.email || clientEmail(row.client_email))
    .trim()
    .toLowerCase()
  if (needsRecipient && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient))
    fail('Add a valid billing email before sending this invoice.')
  return { row, data, recipient }
}

function clientEmail(value) {
  return value || ''
}

function paymentLink(db, row, data, { stripe, paymentKey, origin }) {
  if (data.payment?.stripe) {
    if (!stripe) fail('Reconnect Stripe before copying the payment link.', 503)
    return stripe.link(row.id)
  }
  const rendered = forRendering(db, paymentKey, data)
  if (rendered.paymentLink) return rendered.paymentLink
  return null
}

async function email({ recipient, subject, html, text, attachment }) {
  const key = process.env.BREVO_API_KEY
  const sender = process.env.CONTACT_NOTIFICATION_FROM
  if (!key || !sender) return false
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    signal: AbortSignal.timeout(8_000),
    headers: { 'api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({
      sender: { email: sender, name: 'Patrick Fanella' },
      replyTo: { email: resume.email, name: 'Patrick Fanella' },
      to: [{ email: recipient }],
      subject,
      htmlContent: html,
      textContent: text,
      attachment: [{ name: attachment.name, content: attachment.content.toString('base64') }],
    }),
  })
  return response.ok
}

function message(data, dueCents, link) {
  const number = String(data.number || 'Invoice')
  const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(
    dueCents / 100,
  )
  const due = data.due || addDays(data.issued, data.paymentTermsDays ?? data.terms?.paymentTermsDays ?? 0)
  const action = link
    ? `<p style="margin:28px 0"><a href="${esc(link)}" style="background:#7ea4ff;color:#10131e;padding:14px 20px;border-radius:8px;text-decoration:none;font-weight:700">View invoice and pay securely</a></p>`
    : ''
  return {
    subject: `Invoice ${number} from Patrick Fanella`,
    text: `Hello ${data.client?.attention || data.client?.name || ''},\n\nAttached is invoice ${number} for ${currency}, due ${due}.${link ? `\n\nView invoice and pay securely: ${link}` : ''}\n\nPlease reply to this email with any billing questions.\n\nPatrick Fanella`,
    html: `<main style="max-width:600px;margin:0 auto;background:#10131e;color:#f4f0e8;padding:32px;font:16px/1.5 Arial,sans-serif"><p style="color:#ff9150;font-weight:700;letter-spacing:.08em">PATRICK FANELLA</p><h1 style="font-size:28px">Invoice ${esc(number)}</h1><p>Attached is your invoice for <strong>${esc(currency)}</strong>, due ${esc(due)}.</p>${action}<p style="color:#c2c5d0">Please reply to this email with any billing questions.</p></main>`,
  }
}

export async function delivery(
  db,
  action,
  input = {},
  { stripe, paymentKey, origin, reauthenticate, send = email } = {},
) {
  setup(db)
  if (!String(action).startsWith('delivery.')) fail('Unknown delivery action.', 404)
  const wantsSend = action === 'delivery.send'
  let { row, data, recipient } = invoice(db, input.documentId, wantsSend)
  const originalUpdatedAt = row.updated_at
  let link
  if (action === 'delivery.link' || wantsSend)
    link = paymentLink(db, row, data, { stripe, paymentKey, origin })
  if (action === 'delivery.link') return { link }
  if (action === 'delivery.reopen') {
    if (!reauthenticate) fail('Verify your identity before reopening an invoice.', 403)
    await reauthenticate()
    ;({ row, data } = invoice(db, input.documentId))
    const priorDelivery = db.prepare('SELECT * FROM office_invoice_delivery WHERE document_id=?').get(row.id)
    if (priorDelivery?.state === 'sending' || priorDelivery?.state === 'unknown')
      fail('Check the existing invoice email before reopening it.', 409)
    if (hasLedger(db, row.id) || hasLegacyPayments(data))
      fail('This invoice has payment activity and cannot be reopened.', 409)
    if (isCollecting(db, row.id)) fail('A card reader is collecting this invoice.', 409)
    if (
      data.payment?.stripe &&
      (!stripe || typeof stripe.canMarkPaid !== 'function' || !stripe.canMarkPaid(row.id))
    )
      fail('An online payment is active or cannot be verified. Wait for it to expire before reopening.', 409)
    db.exec('BEGIN IMMEDIATE')
    try {
      const current = invoice(db, row.id)
      if (
        current.row.status !== 'sent' ||
        hasLedger(db, row.id) ||
        hasLegacyPayments(current.data) ||
        isCollecting(db, row.id) ||
        (current.data.payment?.stripe &&
          (!stripe || typeof stripe.canMarkPaid !== 'function' || !stripe.canMarkPaid(row.id)))
      )
        fail('This invoice changed before it could be reopened.', 409)
      db.prepare(
        'INSERT INTO office_invoice_revisions(document_id,prior_data,prior_delivery,created_at,reason) VALUES(?,?,?,?,?)',
      ).run(row.id, row.data, JSON.stringify(priorDelivery ?? null), new Date().toISOString(), 'reopened')
      if (hasTable(db, 'office_stripe_payments'))
        db.prepare('DELETE FROM office_stripe_payments WHERE document_id=?').run(row.id)
      db.prepare('DELETE FROM office_invoice_delivery WHERE document_id=?').run(row.id)
      db.prepare("UPDATE office_documents SET status='draft',updated_at=? WHERE id=? AND status='sent'").run(
        new Date().toISOString(),
        row.id,
      )
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
    return { document: { ...row, data, status: 'draft' } }
  }
  if (!wantsSend) fail('Unknown delivery action.', 404)
  if (!reauthenticate) fail('Verify your identity before sending an invoice.', 403)
  await reauthenticate()
  ;({ row, data, recipient } = invoice(db, input.documentId, true))
  if (row.updated_at !== originalUpdatedAt)
    fail('This invoice changed while identity verification was in progress. Review it and try again.', 409)
  link = paymentLink(db, row, data, { stripe, paymentKey, origin })
  const existing = db.prepare('SELECT * FROM office_invoice_delivery WHERE document_id=?').get(row.id)
  if (existing?.state === 'sent')
    fail(
      'This invoice has already been emailed. Download the PDF or create a replacement invoice if it needs changes.',
      409,
    )
  if (existing?.state === 'sending')
    fail('This invoice is already being sent. Check delivery before trying again.', 409)
  if (existing?.state === 'unknown')
    fail(
      'The prior email request has an unknown outcome. Check the recipient inbox and Brevo activity before any resend.',
      409,
    )
  const id = existing?.id || randomUUID()
  const stamp = new Date().toISOString()
  db.prepare(
    `INSERT INTO office_invoice_delivery(document_id,id,recipient,state,created_at,error)
    VALUES(?,?,?,?,?,?) ON CONFLICT(document_id) DO UPDATE SET state=excluded.state,recipient=excluded.recipient,error=''`,
  ).run(row.id, id, recipient, 'sending', stamp, '')
  try {
    const dueCents = remaining(db, row.id)
    if (dueCents < 1) fail('This invoice no longer has a balance due.', 409)
    const pdf = await documents(
      db,
      'docs.pdf',
      { id: row.id },
      { paymentKey, stripe, reauthenticate: async () => {} },
    )
    const content = Buffer.from(await pdf.arrayBuffer())
    const note = message(data, dueCents, link)
    if (
      !(await send({
        recipient,
        ...note,
        attachment: { name: `invoice-${data.number || row.id}.pdf`, content },
      }))
    )
      throw fail('Invoice email could not be accepted by Brevo. No delivery was recorded.', 503)
    db.prepare(
      'UPDATE office_invoice_delivery SET state=?,sent_at=?,error=? WHERE document_id=? AND id=?',
    ).run('sent', new Date().toISOString(), '', row.id, id)
    return { sent: true, recipient, link }
  } catch (error) {
    // A timeout/abort can occur after Brevo accepts the request; never retry it automatically.
    const known = Number.isInteger(error?.status)
    db.prepare('UPDATE office_invoice_delivery SET state=?,error=? WHERE document_id=? AND id=?').run(
      known ? 'failed' : 'unknown',
      String(error.message || '').slice(0, 500),
      row.id,
      id,
    )
    throw error
  }
}
