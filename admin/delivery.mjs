import { createHash, randomUUID } from 'node:crypto'
import resume from '../src/content/resume.json' with { type: 'json' }
import { documents } from './documents.mjs'
import { forRendering } from './invoice-payments.mjs'
import { remaining } from './ledger.mjs'
import { isCollecting } from './terminal.mjs'
import { initHistory, startHistory, finishHistory, history } from './mail-history.mjs'
import { addDays, longDate } from '../business/lib.mjs'
import { w9, grant } from './w9.mjs'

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

function invoice(db, id) {
  const row = db
    .prepare(
      `SELECT d.*,c.profile client_profile
      FROM office_documents d LEFT JOIN office_clients c ON c.id=d.client_id WHERE d.id=?`,
    )
    .get(Number(id))
  if (!row || row.type !== 'invoice' || row.status !== 'sent') fail('Choose a sent invoice.', 404)
  const data = JSON.parse(row.data)
  return { row, data }
}

function field(value, label, limit, multiline = false) {
  const result = String(value ?? '').trim()
  if (result.length > limit || (!multiline && /[\x00-\x1f\x7f]/.test(result)))
    fail('Check the ' + label + '.')
  return result
}

function address(value) {
  const email = field(value, 'email address', 254).toLowerCase()
  if (!/^[^\s,;<>@]+@[^\s,;<>@]+\.[^\s,;<>@]+$/.test(email)) fail('Enter a valid billing email address.')
  return email
}

function recipients(input, test) {
  if (test) return { recipient: address(resume.email), cc: [], bcc: [] }
  const recipient = address(input.to)
  const list = (value) =>
    String(value || '')
      .split(/[,;]/)
      .filter((v) => v.trim())
      .map(address)
  const cc = list(input.cc),
    bcc = list(input.bcc)
  if (input.bccSelf === true) bcc.push(address(resume.email))
  const all = [recipient, ...cc, ...bcc]
  if (all.length > 20) fail('Choose at most 20 recipients.')
  if (new Set(all).size !== all.length) fail('List each recipient only once across To, CC and BCC.')
  return { recipient, cc, bcc }
}

function version(row, balance) {
  return createHash('sha256')
    .update(JSON.stringify([row.id, row.data, row.updated_at, row.client_profile, balance]))
    .digest('hex')
}
function checkVersion(expected, actual) {
  if (expected !== actual)
    fail('The invoice, balance or billing contact changed. Reopen the email to review it.', 409)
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

export async function email({ recipient, cc, bcc, subject, html, text, attachment }, request = fetch) {
  const key = process.env.BREVO_API_KEY
  const sender = process.env.CONTACT_NOTIFICATION_FROM
  if (!key || !sender) return false
  const response = await request('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    signal: AbortSignal.timeout(8_000),
    headers: { 'api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({
      sender: { email: sender, name: 'Patrick Fanella' },
      replyTo: { email: resume.email, name: 'Patrick Fanella' },
      to: [{ email: recipient }],
      cc: cc.length ? cc.map((email) => ({ email })) : undefined,
      bcc: bcc.length ? bcc.map((email) => ({ email })) : undefined,
      subject,
      htmlContent: html,
      textContent: text,
      attachment: [{ name: attachment.name, content: attachment.content.toString('base64') }],
    }),
  })
  if (response.status >= 500 || response.status === 408) throw new Error('Brevo delivery outcome uncertain.')
  if (!response.ok) return false
  const result = await response.json().catch(() => ({}))
  return { messageId: result?.messageId }
}

function message(data, dueCents, link, input, w9Link = '') {
  const number = String(data.number)
  const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(
    dueCents / 100,
  )
  const due = data.due || addDays(data.issued, data.paymentTermsDays ?? data.terms?.paymentTermsDays ?? 0)
  const first = field(input.name, 'recipient name', 150).split(/\s+/)[0]
  const project = String(data.reference || '')
    .replace(/\s+/g, ' ')
    .trim()
  const subject = field(
    input.subject ??
      'Invoice ' + number + (project ? ' — ' + project.slice(0, 150) : ' from Patrick Fanella'),
    'subject',
    240,
  )
  const greeting = first ? 'Hi ' + first + ',' : 'Hello,'
  const intro =
    "I've attached invoice " +
    number +
    (project ? ' for ' + project : '') +
    (data.agreement ? ', under our consulting agreement dated ' + longDate(data.agreement) : '') +
    '.'
  const body = field(input.body ?? greeting + '\n\n' + intro, 'message', 8000, true)
  const methods = data.payment?.stripe ? 'You can pay securely by ACH bank transfer or card.' : ''
  const closing = field(
    input.closing ?? 'Please let me know if you have any questions or need anything else for processing.',
    'closing',
    2000,
    true,
  )
  const action = link
    ? `<p>${methods}</p><p style="margin:28px 0"><a href="${esc(link)}" style="display:inline-block;background:#7ea4ff;color:#10131e;padding:14px 20px;border-radius:8px;text-decoration:none;font-weight:700">View invoice and pay securely</a></p>`
    : ''
  // Keep this as visible text. The token stays in the URL fragment, which browsers do not send to the server.
  // A recipient must still verify control of the email address before the W-9 can be downloaded.
  const w9 = w9Link
    ? `\nI've included a secure W-9 link for your accounting records. It expires in 7 days and requires verification at this address:\n${w9Link}\n`
    : ''
  const text = `${body}\n\nInvoice ${number}\nAmount due: ${currency}\nDue: ${due}\n\n${link ? methods + '\nView invoice and pay securely: ' + link + '\n\n' : ''}${w9}\n${closing}\n\nThanks,\nPatrick Fanella\n${resume.email}\nhttps://patrickfanella.co`
  const html = `<main style="max-width:600px;margin:0 auto;background:#10131e;color:#f4f0e8;padding:24px;font:16px/1.55 Arial,sans-serif;overflow-wrap:anywhere">
    <p style="color:#ff9150;font-weight:700;letter-spacing:.08em">PATRICK FANELLA</p>
    <p>${esc(body).replace(/\r?\n/g, '<br>')}</p>
    <div style="background:#20283b;padding:18px;border-radius:8px">Invoice ${esc(number)}<br><strong style="font-size:24px">${currency}</strong><br>Due ${esc(longDate(due))}</div>
    ${action}${w9Link ? `<p>I've included a secure W-9 link for your accounting records. It expires in 7 days and requires verification at this address.</p><p style="color:#a8c4ff;overflow-wrap:anywhere">${esc(w9Link)}</p>` : ''}<p>${esc(closing).replace(/\r?\n/g, '<br>')}</p><p>Thanks,<br><strong>Patrick Fanella</strong><br><a style="color:#a8c4ff" href="mailto:${esc(resume.email)}">${esc(resume.email)}</a><br><a style="color:#a8c4ff" href="https://patrickfanella.co">patrickfanella.co</a></p></main>`
  return { subject, body, closing, text, html }
}

export async function delivery(
  db,
  action,
  input = {},
  { stripe, paymentKey, origin, reauthenticate, send = email } = {},
) {
  setup(db)
  if (!String(action).startsWith('delivery.')) fail('Unknown delivery action.', 404)
  initHistory(db)
  const documentId = Number(input.documentId)
  if (action === 'delivery.history') {
    if (!db.prepare("SELECT 1 FROM office_documents WHERE id=? AND type='invoice'").get(documentId))
      fail('Invoice unavailable.', 404)
    return history(db, documentId, input.refresh === true)
  }
  let { row, data } = invoice(db, documentId)
  if (action === 'delivery.link') return { link: paymentLink(db, row, data, { stripe, paymentKey, origin }) }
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
    delete row.client_profile
    return { document: { ...row, data, status: 'draft' } }
  }
  const profile = JSON.parse(row.client_profile || '{}')
  const balance = remaining(db, documentId)
  const currentVersion = version(row, balance)
  if (action !== 'delivery.compose') checkVersion(input.version, currentVersion)
  if (action === 'delivery.remember') {
    if (!row.client_id) fail('Link a saved client first.')
    profile.invoiceRecipientEmail = address(input.to)
    profile.invoiceRecipientName = field(input.name, 'recipient name', 150)
    const updated = db
      .prepare('UPDATE office_clients SET profile=?,updated_at=? WHERE id=? AND profile=?')
      .run(JSON.stringify(profile), new Date().toISOString(), row.client_id, row.client_profile)
    if (!updated.changes) fail('Client changed. Reload and try again.', 409)
    return { version: version(invoice(db, documentId).row, balance) }
  }
  const test = action === 'delivery.test'
  const sending = test || action === 'delivery.send'
  if (!sending && !['delivery.compose', 'delivery.preview'].includes(action))
    fail('Unknown delivery action.', 404)
  if (balance < 1) fail('This invoice no longer has a balance due.', 409)
  const link = paymentLink(db, row, data, { stripe, paymentKey, origin })
  if (action === 'delivery.compose') {
    // A general office contact or contract signer is not necessarily the invoice recipient.
    const to = row.client_id ? profile.invoiceRecipientEmail || '' : data.client?.email || ''
    const name = row.client_id ? profile.invoiceRecipientName || '' : data.client?.attention || ''
    const contacts = hasTable(db, 'office_client_risk_profiles')
      ? JSON.parse(
          db
            .prepare('SELECT billing_contacts FROM office_client_risk_profiles WHERE client_id=?')
            .get(row.client_id)?.billing_contacts || '[]',
        ).filter((x) => x.email)
      : []
    const taxDocument = w9(db, 'w9.info', {}, paymentKey)
    const sentTo = new Set(
      taxDocument.history
        .filter(
          (entry) =>
            entry.clientId === row.client_id &&
            entry.version === taxDocument.version &&
            entry.status !== 'revoked',
        )
        .map((entry) => entry.recipient),
    )
    const { subject, body, closing, html } = message(data, balance, link, { name })
    return {
      to,
      name,
      cc: '',
      bcc: '',
      bccSelf: false,
      subject,
      body,
      closing,
      html,
      contacts,
      version: currentVersion,
      deliveryState: db
        .prepare('SELECT state FROM office_invoice_delivery WHERE document_id=?')
        .get(documentId)?.state,
      self: resume.email,
      clientId: row.client_id,
      w9: {
        available: Boolean(taxDocument.version),
        version: taxDocument.version || null,
        signedDate: taxDocument.signedDate || null,
        previouslyProvidedTo: [...sentTo],
        accountsPayable: row.client_id ? taxDocument.contacts?.[row.client_id] || '' : '',
      },
      ...(await history(db, documentId)),
    }
  }
  const wantsW9 = input.includeW9 === true
  const taxDocument = wantsW9 ? w9(db, 'w9.info', {}, paymentKey) : null
  if (wantsW9 && !row.client_id) fail('Save and link the client before sharing a W-9.', 409)
  if (wantsW9 && !taxDocument?.version) fail('Upload a completed W-9 before sharing it.', 409)
  const previewW9Link =
    wantsW9 && !test ? 'https://patrickfanella.co/pay/w9#secure-link-issued-when-sent' : ''
  const { subject, body, html, text } = message(data, balance, link, input, previewW9Link)
  if (action === 'delivery.preview') return { html, body }
  if (!subject || !body) fail('Enter a subject and message.')
  const { recipient, cc, bcc } = recipients(input, test)
  if (wantsW9 && !test) {
    if (cc.length || bcc.length) fail('Remove CC and BCC before including a secure W-9 link.', 400)
    if (Number(input.w9Version) !== taxDocument.version)
      fail('The completed W-9 changed. Reopen the email to review it.', 409)
  }
  if (!reauthenticate) fail('Verify your identity before sending an invoice.', 403)
  await reauthenticate()
  const checkCurrent = () =>
    checkVersion(input.version, version(invoice(db, documentId).row, remaining(db, documentId)))
  checkCurrent()
  const id = randomUUID()
  const stamp = new Date().toISOString()
  if (!test) {
    const existing = db.prepare('SELECT state FROM office_invoice_delivery WHERE document_id=?').get(row.id)
    if (existing?.state === 'sent') fail('This invoice has already been emailed.', 409)
    if (existing?.state === 'sending') fail('This invoice is already being sent.', 409)
    if (existing?.state === 'unknown')
      fail('The prior email has an unknown outcome. Check Brevo before resending.', 409)
    const reserved = db
      .prepare(
        `INSERT INTO office_invoice_delivery(document_id,id,recipient,state,created_at,error)
      VALUES(?,?,?,?,?,?) ON CONFLICT(document_id) DO UPDATE SET id=excluded.id,state=excluded.state,recipient=excluded.recipient,created_at=excluded.created_at,error=''
      WHERE office_invoice_delivery.state='failed'`,
      )
      .run(documentId, id, recipient, 'sending', stamp, '')
    if (!reserved.changes) fail('Invoice delivery already started.', 409)
  }
  const title = (test ? '[TEST] ' : '') + subject
  let attempt,
    submitted = false
  let w9Grant
  function finish(state, messageId) {
    if (!test)
      db.prepare(
        'UPDATE office_invoice_delivery SET state=?,sent_at=?,error=? WHERE document_id=? AND id=?',
      ).run(
        state,
        state === 'sent' ? new Date().toISOString() : null,
        state === 'sent' ? '' : state,
        documentId,
        id,
      )
    if (attempt != null) finishHistory(db, attempt, state, messageId)
  }
  try {
    attempt = startHistory(db, {
      documentId,
      recipient,
      cc: cc.join(', '),
      bcc: bcc.join(', '),
      subject: title,
      kind: test ? 'test' : 'invoice',
    })
    const pdf = await documents(
      db,
      'docs.pdf',
      { id: documentId },
      { paymentKey, stripe, reauthenticate: async () => {} },
    )
    const content = Buffer.from(await pdf.arrayBuffer())
    checkCurrent()
    let rendered = { subject, body, html, text }
    // Tests never create a live tax-document grant. For delivery, bind the W-9 to the direct To address only.
    if (wantsW9 && !test) {
      w9Grant = grant(db, row.client_id, recipient, taxDocument.version)
      const secureLink = 'https://patrickfanella.co/pay/w9#' + w9Grant.token
      rendered = message(data, balance, link, input, secureLink)
    }
    submitted = true
    const result = await send({
      recipient,
      cc,
      bcc,
      subject: title,
      html: rendered.html,
      text: rendered.text,
      attachment: { name: `invoice-${data.number || documentId}.pdf`, content },
    })
    if (!result) {
      submitted = false
      fail('Invoice email could not be accepted by Brevo.', 503)
    }
    finish('sent', result.messageId)
    return { sent: true, recipient, link, ...(w9Grant ? { w9: true } : {}) }
  } catch (error) {
    if (w9Grant) {
      try {
        w9(db, 'w9.revoke', { id: w9Grant.id }, paymentKey)
      } catch {}
    }
    finish(submitted ? 'unknown' : 'failed')
    if (submitted) fail('Email has an unknown outcome. Check Brevo activity before retrying.', 503)
    throw error
  }
}
