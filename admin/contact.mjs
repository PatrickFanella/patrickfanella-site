/** Private inquiry inbox. The caller owns authentication and request limits. */
import resume from '../src/content/resume.json' with { type: 'json' }
import consulting from '../src/content/consulting.json' with { type: 'json' }

const statuses = new Set(['new', 'replied', 'archived'])

function invalid(message, status = 422) {
  const error = new Error(message)
  error.status = status
  return error
}

function text(value, field, max = 10000) {
  const result = String(value ?? '').trim()
  if (!result) throw invalid(`${field} is required`)
  if (result.length > max) throw invalid(`${field} is too long`)
  return result
}

function normalizedEmail(value) {
  const result = text(value, 'Email', 320).toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result)) throw invalid('Enter a valid email address')
  return result
}

function configuredEmail(value) {
  try {
    return normalizedEmail(value)
  } catch {
    return null
  }
}

function setup(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS contact_inquiries (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, company TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new', created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'site', reply_note TEXT NOT NULL DEFAULT ''
  ); CREATE INDEX IF NOT EXISTS contact_inquiries_status ON contact_inquiries(status, created_at DESC);
  CREATE INDEX IF NOT EXISTS contact_inquiries_email_created_at ON contact_inquiries(email, created_at DESC);`)
}

function row(row) {
  return row && { ...row, id: Number(row.id) }
}

export async function sendMail({ recipient, subject, text, replyTo }) {
  const brevo = process.env.BREVO_API_KEY
  const apiKey = brevo || process.env.RESEND_API_KEY
  const sender = configuredEmail(process.env.CONTACT_NOTIFICATION_FROM)
  recipient = configuredEmail(recipient)
  replyTo = replyTo && configuredEmail(replyTo)
  if (!apiKey || !recipient || !sender) return false
  try {
    const response = await fetch(
      brevo ? 'https://api.brevo.com/v3/smtp/email' : 'https://api.resend.com/emails',
      {
        method: 'POST',
        signal: AbortSignal.timeout(8_000),
        headers: {
          ...(brevo ? { 'api-key': apiKey } : { authorization: `Bearer ${apiKey}` }),
          'content-type': 'application/json',
        },
        body: JSON.stringify(
          brevo
            ? {
                sender: { email: sender },
                to: [{ email: recipient }],
                ...(replyTo && { replyTo: { email: replyTo } }),
                subject,
                textContent: text,
              }
            : { from: sender, to: [recipient], ...(replyTo && { reply_to: replyTo }), subject, text },
        ),
      },
    )
    return response.ok
  } catch {
    return false
  }
}

async function notify(inquiry) {
  // Keep names and message contents out of the mail provider and notification previews.
  return sendMail({
    recipient: process.env.CONTACT_NOTIFICATION_TO,
    subject: `New portfolio inquiry #${inquiry.id}`,
    text: `A new inquiry arrived. Sign in to read it at https://patrickfanella.co/admin/#inquiries`,
  })
}

async function acknowledge(inquiry) {
  const { min, max, currency } = consulting.hourly
  return sendMail({
    recipient: inquiry.email,
    replyTo: resume.email,
    subject: 'I received your inquiry',
    text: `Thanks for getting in touch. I received your inquiry and will respond promptly.

I work remotely and in Chicago on backend systems, full-stack projects, and AI integrations. My hourly rate is $${min}–$${max} ${currency}. I also quote fixed prices for projects with a clear scope. Rates are negotiable.

If you have a deadline, budget range, or project brief, you can reply to this email with those details.

More about my services and past work
https://patrickfanella.co/contact/

Patrick Fanella`,
  })
}

/**
 * Dispatch the inquiry actions used by the server route and private admin UI.
 * `contact.submit` is deliberately public. All remaining actions require admin auth upstream.
 */
export async function contact(db, action, input = {}) {
  setup(db)
  const now = new Date().toISOString()
  if (action === 'contact.submit') {
    if (input.website) return { accepted: true } // honeypot: do not confirm its presence to bots
    const name = text(input.name, 'Name', 160)
    const address = normalizedEmail(input.email)
    const company = String(input.company ?? '')
      .trim()
      .slice(0, 200)
    const message = text(input.message, 'Message', 8000)
    const result = db
      .prepare(
        'INSERT INTO contact_inquiries (name,email,company,message,status,created_at,updated_at,source) VALUES (?,?,?,?,?,?,?,?)',
      )
      .run(name, address, company, message, 'new', now, now, 'site')
    const inquiry = row(
      db.prepare('SELECT * FROM contact_inquiries WHERE id = ?').get(result.lastInsertRowid),
    )
    const receiptCutoff = new Date(Date.parse(now) - 60 * 60 * 1000).toISOString()
    const recentReceipt = db
      .prepare('SELECT 1 FROM contact_inquiries WHERE email = ? AND created_at >= ? AND id != ? LIMIT 1')
      .get(address, receiptCutoff, inquiry.id)
    const [ownerNotified, visitorAcknowledged] = await Promise.all([
      notify(inquiry),
      recentReceipt ? null : acknowledge(inquiry),
    ])
    if (!ownerNotified) console.warn('Inquiry stored without owner notification', inquiry.id)
    if (visitorAcknowledged === false)
      console.warn('Inquiry stored without visitor acknowledgement', inquiry.id)
    return { accepted: true, id: inquiry.id }
  }

  if (action === 'contact.list') {
    const status = input.status && String(input.status)
    if (status && !statuses.has(status)) throw invalid('Unknown inquiry status', 400)
    const query = String(input.query ?? '')
      .trim()
      .slice(0, 200)
    const limit = Math.min(Math.max(Number(input.limit) || 50, 1), 100)
    const offset = Math.max(Number(input.offset) || 0, 0)
    const rows = status
      ? db
          .prepare(
            'SELECT * FROM contact_inquiries WHERE status = ? AND (name LIKE ? OR email LIKE ? OR company LIKE ? OR message LIKE ?) ORDER BY created_at DESC LIMIT ? OFFSET ?',
          )
          .all(status, `%${query}%`, `%${query}%`, `%${query}%`, `%${query}%`, limit + 1, offset)
      : db
          .prepare(
            'SELECT * FROM contact_inquiries WHERE name LIKE ? OR email LIKE ? OR company LIKE ? OR message LIKE ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
          )
          .all(`%${query}%`, `%${query}%`, `%${query}%`, `%${query}%`, limit + 1, offset)
    const hasMore = rows.length > limit
    return {
      inquiries: rows.slice(0, limit).map(row),
      hasMore,
      nextOffset: hasMore ? offset + limit : null,
      statuses: Object.fromEntries(
        db
          .prepare('SELECT status, count(*) AS count FROM contact_inquiries GROUP BY status')
          .all()
          .map((item) => [item.status, Number(item.count)]),
      ),
    }
  }

  if (action === 'contact.get') {
    const inquiry = row(db.prepare('SELECT * FROM contact_inquiries WHERE id = ?').get(Number(input.id)))
    if (!inquiry) throw invalid('Inquiry not found', 404)
    return { inquiry }
  }

  if (action === 'contact.update') {
    const id = Number(input.id)
    const status = String(input.status ?? '')
    if (!Number.isInteger(id) || !statuses.has(status)) throw invalid('Choose a valid status', 400)
    const note = String(input.replyNote ?? '')
      .trim()
      .slice(0, 4000)
    const result = db
      .prepare('UPDATE contact_inquiries SET status = ?, reply_note = ?, updated_at = ? WHERE id = ?')
      .run(status, note, now, id)
    if (!result.changes) throw invalid('Inquiry not found', 404)
    return { inquiry: row(db.prepare('SELECT * FROM contact_inquiries WHERE id = ?').get(id)) }
  }

  if (action === 'contact.importLegacy') {
    const entries = Array.isArray(input.inquiries) ? input.inquiries : []
    let imported = 0
    const insert = db.prepare(
      'INSERT INTO contact_inquiries (name,email,company,message,status,created_at,updated_at,source) VALUES (?,?,?,?,?,?,?,?)',
    )
    for (const entry of entries) {
      try {
        const created = new Date(entry.createdAt ?? entry.created_at ?? now)
        if (Number.isNaN(created.valueOf())) continue
        const name = text(entry.name, 'Name', 160),
          address = normalizedEmail(entry.email),
          message = text(entry.message, 'Message', 8000)
        const duplicate = db
          .prepare('SELECT id FROM contact_inquiries WHERE email = ? AND message = ? AND created_at = ?')
          .get(address, message, created.toISOString())
        if (!duplicate) {
          insert.run(
            name,
            address,
            String(entry.company ?? '')
              .trim()
              .slice(0, 200),
            message,
            statuses.has(entry.status) ? entry.status : 'new',
            created.toISOString(),
            now,
            'legacy',
          )
          imported++
        }
      } catch (error) {
        if (error.status !== 422) throw error
      }
    }
    return { imported }
  }
  throw invalid('Unknown contact action', 400)
}
