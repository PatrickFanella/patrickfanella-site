const iso = () => new Date().toISOString()
const events = new Set([
  'delivered',
  'opened',
  'unique_opened',
  'clicked',
  'soft_bounce',
  'hard_bounce',
  'invalid_email',
  'deferred',
  'blocked',
  'error',
  'spam',
])
const states = new Set(['sending', 'sent', 'failed', 'unknown'])

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status })
}

function email(value, field = 'Email') {
  const result = String(value ?? '')
    .trim()
    .toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result)) fail(`Enter a valid ${field}.`)
  return result
}

function addresses(value, field) {
  if (!value) return []
  const result = [
    ...new Set(
      String(value)
        .split(',')
        .map((item) => email(item, field)),
    ),
  ]
  if (result.length > 20) fail(`${field} can contain at most 20 recipients.`)
  return result
}

const joined = (value) => addresses(value, 'recipient').join(',')

export function initHistory(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS office_email_delivery_history (
      id TEXT PRIMARY KEY, document_id INTEGER NOT NULL REFERENCES office_documents(id) ON DELETE CASCADE,
      recipient TEXT NOT NULL, cc TEXT NOT NULL DEFAULT '', bcc TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('invoice','test')), state TEXT NOT NULL CHECK(state IN ('sending','sent','failed','unknown')),
      message_id TEXT UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS office_email_delivery_history_document ON office_email_delivery_history(document_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS office_email_delivery_events (
      id INTEGER PRIMARY KEY, history_id TEXT NOT NULL REFERENCES office_email_delivery_history(id) ON DELETE CASCADE,
      email TEXT NOT NULL, event TEXT NOT NULL, occurred_at TEXT NOT NULL,
      UNIQUE(history_id,email,event,occurred_at)
    );
    CREATE INDEX IF NOT EXISTS office_email_delivery_events_history ON office_email_delivery_events(history_id, occurred_at DESC);
  `)
}

export function startHistory(db, { documentId, recipient, cc = '', bcc = '', subject, kind }) {
  initHistory(db)
  const id = crypto.randomUUID()
  const document = Number(documentId)
  if (!Number.isSafeInteger(document) || document < 1) fail('Choose an invoice.')
  if (!['invoice', 'test'].includes(kind)) fail('Choose an email type.')
  const stamp = iso()
  db.prepare(
    `INSERT INTO office_email_delivery_history(id,document_id,recipient,cc,bcc,subject,kind,state,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    document,
    email(recipient, 'recipient'),
    joined(cc),
    joined(bcc),
    String(subject ?? '')
      .trim()
      .slice(0, 300),
    kind,
    'sending',
    stamp,
    stamp,
  )
  return id
}

export function finishHistory(db, id, state, messageId = null, error = '') {
  initHistory(db)
  if (!states.has(state) || state === 'sending') fail('Choose a final email state.')
  const message = messageId == null ? null : String(messageId).slice(0, 500)
  const result = db
    .prepare('UPDATE office_email_delivery_history SET state=?,message_id=?,error=?,updated_at=? WHERE id=?')
    .run(state, message, String(error ?? '').slice(0, 500), iso(), String(id))
  if (!result.changes) fail('Email delivery record not found.', 404)
}

function local(db, documentId) {
  const rows = db
    .prepare('SELECT * FROM office_email_delivery_history WHERE document_id=? ORDER BY created_at DESC')
    .all(documentId)
  const eventsByHistory = db.prepare(
    'SELECT email,event,occurred_at FROM office_email_delivery_events WHERE history_id=? ORDER BY occurred_at DESC',
  )
  const result = rows.map((row) => ({
    id: row.id,
    recipient: row.recipient,
    cc: row.cc,
    bcc: row.bcc,
    subject: row.subject,
    kind: row.kind,
    state: row.state,
    created_at: row.created_at,
    events: eventsByHistory
      .all(row.id)
      .map((event) => ({ email: event.email, event: event.event, date: event.occurred_at })),
  }))
  if (
    !result.some((row) => row.kind === 'invoice') &&
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='office_invoice_delivery'").get()
  ) {
    const old = db.prepare('SELECT * FROM office_invoice_delivery WHERE document_id=?').get(documentId)
    if (old)
      result.push({
        id: `legacy-${documentId}`,
        recipient: old.recipient,
        cc: '',
        bcc: '',
        subject: 'Previously sent invoice',
        kind: 'invoice',
        state: old.state,
        created_at: old.sent_at || old.created_at,
        events: [],
      })
  }
  return result.sort((a, b) => b.created_at.localeCompare(a.created_at))
}

async function refresh(db, documentId, { fetch = globalThis.fetch, key = process.env.BREVO_API_KEY } = {}) {
  const sent = db
    .prepare(
      "SELECT * FROM office_email_delivery_history WHERE document_id=? AND state='sent' AND message_id IS NOT NULL",
    )
    .all(documentId)
  if (!sent.length) return null
  if (!key) return 'Brevo is not configured, so delivery events cannot be refreshed.'
  for (const row of sent) {
    const url = new URL('https://api.brevo.com/v3/smtp/statistics/events')
    url.searchParams.set('messageId', row.message_id)
    url.searchParams.set('limit', '500')
    let response
    try {
      response = await fetch(url, {
        headers: { accept: 'application/json', 'api-key': key },
        signal: AbortSignal.timeout(8_000),
      })
    } catch {
      return 'Brevo could not be reached. Cached delivery events are shown.'
    }
    if (!response.ok)
      return 'Brevo did not accept the delivery-history request. Cached delivery events are shown.'
    let body
    try {
      body = await response.json()
    } catch {
      return 'Brevo returned an unreadable delivery-history response. Cached delivery events are shown.'
    }
    const permitted = new Set([row.recipient, ...addresses(row.cc, 'CC'), ...addresses(row.bcc, 'BCC')])
    for (const event of Array.isArray(body.events) ? body.events : []) {
      const type = String(event.event ?? '').toLowerCase()
      const recipient = String(event.email ?? '').toLowerCase()
      if (event.messageId !== row.message_id || !events.has(type) || !permitted.has(recipient)) continue
      const occurredAt =
        typeof event.date === 'string' && !Number.isNaN(Date.parse(event.date))
          ? new Date(event.date).toISOString()
          : iso()
      db.prepare(
        'INSERT OR IGNORE INTO office_email_delivery_events(history_id,email,event,occurred_at) VALUES(?,?,?,?)',
      ).run(row.id, recipient, type, occurredAt)
    }
  }
  return null
}

export async function history(db, documentId, refreshEvents = false, options = {}) {
  initHistory(db)
  const id = Number(documentId)
  if (!Number.isSafeInteger(id) || id < 1) fail('Choose an invoice.')
  const warning = refreshEvents ? await refresh(db, id, options) : null
  return { history: local(db, id), warning }
}
