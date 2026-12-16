import { randomBytes } from 'node:crypto'
import { addDays, invoiceTotals, money } from '../business/lib.mjs'
import { rowsFor } from './ledger.mjs'
import { isCollecting } from './terminal.mjs'

const failure = (message, status = 400) => Object.assign(new Error(message), { status })
const now = () => new Date().toISOString()
const parse = (value) => (value ? JSON.parse(value) : {})
const token = () => randomBytes(32).toString('base64url')
const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/

function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS office_client_portals (
    client_id INTEGER PRIMARY KEY REFERENCES office_clients(id) ON DELETE CASCADE,
    token TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL DEFAULT 1, expires_at TEXT,
    reminders INTEGER NOT NULL DEFAULT 0, reminder_days INTEGER NOT NULL DEFAULT 7,
    reminder_email TEXT, last_reminded_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );`)
  if (
    !db.prepare("SELECT 1 FROM pragma_table_info('office_client_portals') WHERE name='reminder_email'").get()
  )
    db.exec('ALTER TABLE office_client_portals ADD COLUMN reminder_email TEXT')
}

function due(data) {
  return data.due || addDays(data.issued, data.paymentTermsDays ?? data.terms?.paymentTermsDays ?? 0)
}

function portalRow(db, clientId) {
  return db.prepare('SELECT * FROM office_client_portals WHERE client_id=?').get(clientId)
}

function safeInvoice(db, row, stripe, origin) {
  const data = parse(row.data)
  const total = invoiceTotals(data)
  const ledger = rowsFor(db, row.id)
  return {
    id: Number(row.id),
    number: String(data.number ?? `Invoice ${row.id}`),
    issued: data.issued,
    due: due(data),
    status: row.status,
    totalCents: total.subtotal,
    legacyPaidCents: total.paid,
    remainingCents: ledger.invoice.remainingCents,
    paymentProcessing:
      (stripe?.canMarkPaid
        ? !stripe.canMarkPaid(row.id)
        : ['starting', 'processing'].includes(stripe?.status?.(row.id))) || isCollecting(db, row.id),
    paymentUrl:
      row.status === 'sent' && ledger.invoice.remainingCents >= 50 && data.payment?.stripe && stripe
        ? stripe.link(row.id)
        : null,
    receipts: ledger.transactions
      .filter((transaction) => transaction.kind === 'payment' && transaction.state === 'succeeded')
      .map((transaction) => ({
        amountCents: transaction.amountCents,
        method:
          transaction.source === 'manual'
            ? 'Manual'
            : transaction.source === 'terminal'
              ? 'Card reader'
              : 'Stripe',
        receivedAt: transaction.createdAt,
      })),
  }
}

function active(row) {
  return row?.enabled === 1 && (!row.expires_at || Date.parse(row.expires_at) > Date.now())
}

function clientInvoices(db, clientId, stripe, origin) {
  return db
    .prepare(
      "SELECT * FROM office_documents WHERE client_id=? AND type='invoice' AND status IN ('sent','paid') ORDER BY id DESC",
    )
    .all(clientId)
    .map((row) => safeInvoice(db, row, stripe, origin))
}

function clientExists(db, clientId) {
  const row = db.prepare('SELECT id,name,email FROM office_clients WHERE id=?').get(clientId)
  if (!row) throw failure('Client not found.', 404)
  return row
}

function publicPage(client, invoices, portalToken) {
  const escape = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (c) =>
        ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;',
        })[c],
    )
  const rows = invoices.length
    ? invoices
        .map(
          (invoice) =>
            `<article class="portal-invoice">
            <div class="invoice-heading"><h2>${escape(invoice.number)}</h2><span class="status-pill${invoice.status === 'paid' ? ' is-paid' : ''}">${escape(invoice.status)}</span></div>
            <p>Issued ${escape(invoice.issued)} · Due ${escape(invoice.due)}</p><p class="balance"><strong>${escape(money(invoice.remainingCents))} due</strong></p><div class="invoice-actions">${invoice.paymentUrl ? `<a class="button-link" href="${escape(invoice.paymentUrl)}">Pay online</a>` : ''}<a class="text-link" href="/pay/portal/${portalToken}/invoice/${invoice.id}.pdf">${invoice.status === 'paid' ? 'Download paid invoice and receipt' : 'Download invoice'}</a></div>
            ${invoice.receipts.length ? `<details open><summary>Payment history</summary><ul class="receipt-list">${invoice.receipts.map((receipt) => `<li>${escape(receipt.receivedAt.slice(0, 10))} · ${escape(receipt.method)} · ${escape(money(receipt.amountCents))}</li>`).join('')}</ul></details>` : ''}</article>`,
        )
        .join('')
    : '<p>There are no invoices available in this portal.</p>'
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Client portal · Patrick Fanella</title><link rel="stylesheet" href="/admin/payment.css">
  <main class="portal-page"><div class="portal-shell">
  <header class="payment-brand"><img src="/admin/brand-icon.png" width="48" height="48" alt=""><p class="eyebrow">Patrick Fanella</p></header>
  <section class="portal-intro"><h1>Invoices for ${escape(client.name)}</h1><p>This link is private. Please do not forward it.</p></section>
  <div class="portal-invoices">${rows}</div></div></main></html>`
}

function portalSummary(db, clientId, origin) {
  const row = portalRow(db, clientId)
  return row
    ? {
        enabled: active(row),
        expiresAt: row.expires_at,
        reminders: !!row.reminders,
        reminderDays: row.reminder_days,
        url: active(row) ? `${origin}/pay/portal/${row.token}` : null,
      }
    : { enabled: false, reminders: false, reminderDays: 7, url: null }
}

export function portal(db, action, input = {}, { stripe, reauthenticate, origin = '' } = {}) {
  migrate(db)
  if (!String(action).startsWith('portal.')) throw failure('Unknown portal action.', 404)
  if (action === 'portal.list') {
    return {
      clients: db
        .prepare('SELECT id,name,email FROM office_clients ORDER BY name COLLATE NOCASE')
        .all()
        .map((client) => ({
          ...client,
          portal: portalSummary(db, client.id, origin),
        })),
    }
  }
  const clientId = Number(input.clientId)
  if (!Number.isSafeInteger(clientId) || clientId < 1) throw failure('Choose a client.')
  const client = clientExists(db, clientId)
  if (action === 'portal.get')
    return {
      client,
      portal: portalSummary(db, clientId, origin),
      invoices: clientInvoices(db, clientId, stripe, origin),
    }
  if (action === 'portal.create' || action === 'portal.revoke' || action === 'portal.reminders.save') {
    if (!reauthenticate) throw failure('Verify your identity to change portal access.', 403)
    return Promise.resolve(reauthenticate()).then(() => {
      const current = portalRow(db, clientId)
      if (action === 'portal.revoke') {
        if (current)
          db.prepare(
            'UPDATE office_client_portals SET enabled=0,reminders=0,reminder_email=NULL,updated_at=? WHERE client_id=?',
          ).run(now(), clientId)
      } else if (action === 'portal.create') {
        const expiresDays =
          input.expiresDays === '' || input.expiresDays == null ? 30 : Number(input.expiresDays)
        if (
          expiresDays != null &&
          (!Number.isSafeInteger(expiresDays) || expiresDays < 1 || expiresDays > 3650)
        )
          throw failure('Choose a portal expiration between 1 and 3,650 days.')
        const expiresAt = new Date(Date.now() + expiresDays * 86400000).toISOString()
        db.prepare(
          'INSERT INTO office_client_portals(client_id,token,enabled,expires_at,reminders,reminder_email,created_at,updated_at) VALUES(?,?,1,?,0,NULL,?,?) ON CONFLICT(client_id) DO UPDATE SET token=excluded.token,enabled=1,expires_at=excluded.expires_at,reminders=0,reminder_email=NULL,updated_at=excluded.updated_at',
        ).run(clientId, token(), expiresAt, now(), now())
      } else {
        if (input.previewed !== true)
          throw failure('Preview the reminder first, then save the explicit opt-in.')
        const days = Number(input.reminderDays)
        if (!Number.isSafeInteger(days) || days < 1 || days > 90)
          throw failure('Choose 1–90 days between reminders.')
        if (input.enabled === true && !client.email) throw failure('Save the client email first.')
        if (!current || !active(current)) throw failure('Create an active portal before enabling reminders.')
        db.prepare(
          'UPDATE office_client_portals SET reminders=?,reminder_days=?,reminder_email=?,updated_at=? WHERE client_id=?',
        ).run(
          input.enabled === true ? 1 : 0,
          days,
          input.enabled === true ? client.email : null,
          now(),
          clientId,
        )
      }
      return {
        client,
        portal: portalSummary(db, clientId, origin),
        invoices: clientInvoices(db, clientId, stripe, origin),
      }
    })
  }
  if (action === 'portal.reminders.preview')
    return { client, preview: reminderPreview(db, clientId, stripe, origin) }
  throw failure('Unknown portal action.', 404)
}

function reminderPreview(db, clientId, stripe, origin) {
  const overdue = clientInvoices(db, clientId, stripe, origin).filter(
    (invoice) =>
      invoice.status === 'sent' &&
      !invoice.paymentProcessing &&
      invoice.remainingCents > 0 &&
      invoice.due < now().slice(0, 10),
  )
  return {
    subject: overdue.length
      ? `Payment reminder: ${overdue.map((invoice) => invoice.number).join(', ')}`
      : 'No payment reminder to send',
    invoices: overdue,
    text: overdue.length
      ? `This is a reminder that the following invoice${overdue.length === 1 ? ' is' : 's are'} overdue: ${overdue.map((invoice) => `${invoice.number} (${money(invoice.remainingCents)})`).join(', ')}. Please review or pay the balance using your private client portal.`
      : 'No overdue invoices are eligible.',
  }
}

export async function sendReminders(db, { stripe, origin = '', send } = {}) {
  migrate(db)
  if (process.env.NODE_ENV === 'test') return { sent: 0, skipped: 'Reminder sends are disabled in testing.' }
  if (typeof send !== 'function') return { sent: 0, skipped: 'No mail sender was provided.' }
  let sent = 0
  for (const row of db.prepare('SELECT * FROM office_client_portals WHERE enabled=1 AND reminders=1').all()) {
    if (
      !active(row) ||
      !db
        .prepare('SELECT 1 FROM office_client_portals WHERE token=? AND enabled=1 AND reminders=1')
        .get(row.token)
    )
      continue
    const client = clientExists(db, row.client_id)
    if (!client.email || client.email !== row.reminder_email) continue
    if (row.last_reminded_at && Date.parse(row.last_reminded_at) + row.reminder_days * 86400000 > Date.now())
      continue
    const preview = reminderPreview(db, row.client_id, stripe, origin)
    if (!preview.invoices.length) continue
    if (
      await send({
        to: client.email,
        subject: preview.subject,
        text: `${preview.text}\n${origin}/pay/portal/${row.token}`,
      })
    ) {
      db.prepare('UPDATE office_client_portals SET last_reminded_at=?,updated_at=? WHERE client_id=?').run(
        now(),
        now(),
        row.client_id,
      )
      sent++
    }
  }
  return { sent }
}

export async function publicPortal(db, path, { stripe, origin = '', paymentKey } = {}) {
  migrate(db)
  const match = /^\/pay\/portal\/([A-Za-z0-9_-]{32,128})(?:\/invoice\/(\d+)\.pdf)?$/.exec(path)
  if (!match || !tokenPattern.test(match[1])) return new Response('Not found', { status: 404 })
  const row = db.prepare('SELECT * FROM office_client_portals WHERE token=?').get(match[1])
  if (!active(row)) return new Response('Not found', { status: 404 })
  const client = clientExists(db, row.client_id)
  if (match[2]) {
    const id = Number(match[2])
    const invoice = db
      .prepare(
        "SELECT * FROM office_documents WHERE id=? AND client_id=? AND type='invoice' AND status IN ('sent','paid')",
      )
      .get(id, row.client_id)
    if (!invoice) return new Response('Not found', { status: 404 })
    const { safePortalPdf } = await import('./documents.mjs')
    return safePortalPdf(db, id, paymentKey, stripe)
  }
  const invoices = clientInvoices(db, row.client_id, stripe, origin)
  return new Response(publicPage(client, invoices, row.token), {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'private, no-store',
      'content-security-policy':
        "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex, nofollow',
    },
  })
}
