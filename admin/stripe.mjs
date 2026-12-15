import { randomBytes } from 'node:crypto'
import Stripe from 'stripe'
import { invoiceTotals } from '../business/lib.mjs'

const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/
const failure = (message, status = 400) => Object.assign(new Error(message), { status })
const parse = (value) => JSON.parse(value)
const iso = () => new Date().toISOString()

// Keep this list beside the handler so deployment can register exactly the events it verifies.
export const stripeEvents = [
  'checkout.session.completed',
  'checkout.session.expired',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
]

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS office_stripe_payments (
      id INTEGER PRIMARY KEY,
      document_id INTEGER NOT NULL UNIQUE REFERENCES office_documents(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE,
      session_id TEXT UNIQUE,
      state TEXT NOT NULL DEFAULT 'open',
      amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'usd',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `)
}

function source(db, documentId) {
  const row = db.prepare('SELECT id,type,status,data FROM office_documents WHERE id=?').get(documentId)
  if (!row || row.type !== 'invoice' || row.status !== 'sent')
    throw failure('Only sent invoices can be paid online.')
  const data = parse(row.data)
  if (!data.payment?.stripe) throw failure('Stripe payment is not enabled for this invoice.')
  const amount = invoiceTotals(data).balance
  if (!Number.isSafeInteger(amount) || amount <= 0) throw failure('This invoice has no amount due.')
  return { row, data, amount }
}

function token() {
  return randomBytes(32).toString('base64url')
}

export function createStripe(db, { apiKey, webhookSecret, origin, client } = {}) {
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(origin ?? ''))
    throw new Error('Stripe needs the canonical HTTPS origin.')
  if (!client && !apiKey) return null
  const stripe = client ?? new Stripe(apiKey, { apiVersion: '2026-11-18.endive' })
  migrate(db)
  const expectedLive = /_(?:live)_/.test(apiKey ?? '')

  function findByToken(value) {
    if (!tokenPattern.test(String(value))) return null
    return db.prepare('SELECT * FROM office_stripe_payments WHERE token=?').get(value) ?? null
  }
  function link(documentId) {
    const payment = db.prepare('SELECT * FROM office_stripe_payments WHERE document_id=?').get(documentId)
    if (payment) return origin + '/pay/' + payment.token
    const { amount } = source(db, documentId)
    const value = token()
    db.prepare(
      'INSERT INTO office_stripe_payments (document_id,token,amount_cents,created_at,updated_at) VALUES (?,?,?,?,?)',
    ).run(documentId, value, amount, iso(), iso())
    return origin + '/pay/' + value
  }
  function describe(value) {
    const payment = findByToken(value)
    if (
      !payment ||
      (!['open', 'failed', 'expired'].includes(payment.state) &&
        !(payment.state === 'starting' && Date.parse(payment.updated_at) < Date.now() - 120000))
    )
      return null
    try {
      const { data, amount } = source(db, payment.document_id)
      if (amount !== payment.amount_cents) return null
      return { number: String(data.number ?? ''), balanceCents: amount }
    } catch {
      return null
    }
  }
  async function checkout(value) {
    const payment = findByToken(value)
    if (!payment) throw failure('Invalid payment link.', 404)
    // Reserve the invoice before awaiting Stripe, including across key rotation and restarts.
    if (
      !db
        .prepare(
          "UPDATE office_stripe_payments SET state='starting',updated_at=? WHERE id=? AND (state IN ('open','failed','expired') OR (state='starting' AND updated_at<?))",
        )
        .run(iso(), payment.id, new Date(Date.now() - 120000).toISOString()).changes
    )
      throw failure('Checkout is already in progress.', 409)
    try {
      return await start(payment)
    } finally {
      db.prepare("UPDATE office_stripe_payments SET state=? WHERE id=? AND state='starting'").run(
        payment.state === 'starting' ? 'open' : payment.state,
        payment.id,
      )
    }
  }
  async function start(payment) {
    const { data, amount } = source(db, payment.document_id)
    if (amount !== payment.amount_cents) throw failure('This invoice changed. Create a new payment link.')
    if (payment.session_id && payment.state !== 'failed' && payment.state !== 'expired') {
      const prior = await stripe.checkout.sessions.retrieve(payment.session_id)
      if (prior.status === 'open' && prior.url) return prior.url
      if (prior.status !== 'expired') throw failure('This payment has already been submitted.', 409)
    }
    const session = await stripe.checkout.sessions.create(
      {
        mode: 'payment',
        payment_method_types: ['card', 'us_bank_account'],
        line_items: [
          {
            price_data: {
              currency: 'usd',
              unit_amount: amount,
              product_data: { name: 'Invoice ' + data.number },
            },
            quantity: 1,
          },
        ],
        success_url: origin + '/pay/received',
        cancel_url: origin + '/pay/' + payment.token,
        metadata: {
          office_payment_id: String(payment.id),
          invoice_id: String(payment.document_id),
          invoice_number: String(data.number),
        },
        payment_intent_data: {
          metadata: { office_payment_id: String(payment.id), invoice_id: String(payment.document_id) },
        },
      },
      { idempotencyKey: 'invoice-' + payment.token + '-' + (payment.session_id || 'initial') },
    )
    if (!session.id || !session.url) throw new Error('Stripe did not create a checkout session.')
    const result = db
      .prepare(
        "UPDATE office_stripe_payments SET session_id=?,state='open',updated_at=? WHERE id=? AND state='starting'",
      )
      .run(session.id, iso(), payment.id)
    if (!result.changes) throw failure('Checkout changed. Please reload the invoice.', 409)
    return session.url
  }
  function validated(object) {
    const id = Number(object?.metadata?.office_payment_id)
    const payment =
      Number.isSafeInteger(id) && id > 0
        ? db.prepare('SELECT * FROM office_stripe_payments WHERE id=?').get(id)
        : null
    if (
      !payment ||
      payment.session_id !== object.id ||
      object.mode !== 'payment' ||
      object.currency !== 'usd'
    )
      return null
    if (object.livemode !== expectedLive || object.amount_total !== payment.amount_cents) return null
    try {
      const { data, amount } = source(db, payment.document_id)
      if (amount !== payment.amount_cents || String(data.number) !== String(object.metadata.invoice_number))
        return null
    } catch {
      return null
    }
    return payment
  }
  function update(payment, state, paid = false) {
    const stamp = iso()
    db.prepare('UPDATE office_stripe_payments SET state=?,updated_at=? WHERE id=?').run(
      state,
      stamp,
      payment.id,
    )
    if (paid)
      db.prepare("UPDATE office_documents SET status='paid',updated_at=? WHERE id=? AND status='sent'").run(
        stamp,
        payment.document_id,
      )
  }
  function webhook(raw, signature) {
    if (!webhookSecret) throw failure('Stripe webhook signing is not configured.', 503)
    let event
    try {
      event = stripe.webhooks.constructEvent(raw, signature, webhookSecret)
    } catch {
      throw failure('Invalid Stripe signature.')
    }
    const payment = validated(event.data?.object)
    if (!payment || ['expired', 'failed'].includes(payment.state)) return { accepted: false }
    db.exec('BEGIN IMMEDIATE')
    try {
      if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) {
        const state = event.data.object.payment_status === 'paid' ? 'paid' : 'processing'
        if (payment.state !== 'paid') update(payment, state, state === 'paid')
      } else if (event.type === 'checkout.session.async_payment_failed') update(payment, 'failed')
      else if (event.type === 'checkout.session.expired' && payment.state !== 'processing')
        update(payment, 'expired')
      else {
        db.exec('ROLLBACK')
        return { accepted: false }
      }
      db.exec('COMMIT')
      return { accepted: true }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function status(documentId) {
    return (
      db.prepare('SELECT state FROM office_stripe_payments WHERE document_id=?').get(documentId)?.state ??
      null
    )
  }
  function canMarkPaid(documentId) {
    const row = db
      .prepare('SELECT state,session_id FROM office_stripe_payments WHERE document_id=?')
      .get(documentId)
    return !row || (row.state === 'open' && !row.session_id) || ['expired', 'failed'].includes(row.state)
  }
  return { link, describe, checkout, webhook, status, canMarkPaid }
}
