import { checkoutBrand } from './checkout-brand.mjs'
import { randomBytes } from 'node:crypto'
import Stripe from 'stripe'
import { remaining, recordPayment, syncCharge } from './ledger.mjs'
import { isCollecting, reconcileTerminal } from './terminal.mjs'
import { stripeServices } from './stripe-services.mjs'
import { held } from './risk-store.mjs'

const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/
const failure = (message, status = 400) => Object.assign(new Error(message), { status })
const parse = (value) => JSON.parse(value)
const iso = () => new Date().toISOString()

// Keep this list beside the handler so deployment can register exactly the events it verifies.
export const stripeEvents = [
  'checkout.session.completed',
  'charge.refunded',
  'charge.updated',
  'charge.failed',
  'charge.succeeded',
  'charge.dispute.created',
  'charge.dispute.updated',
  'charge.dispute.closed',
  'radar.early_fraud_warning.created',
  'review.opened',
  'review.closed',
  'refund.updated',
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'payment_intent.processing',
  'payment_intent.canceled',
  'terminal.reader.action_failed',
  'terminal.reader.action_succeeded',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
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
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(office_stripe_payments)')
      .all()
      .map((row) => row.name),
  )
  if (!columns.has('checkout_attempts'))
    db.exec('ALTER TABLE office_stripe_payments ADD COLUMN checkout_attempts INTEGER NOT NULL DEFAULT 0')
  if (!columns.has('attempt_window_started_at'))
    db.exec('ALTER TABLE office_stripe_payments ADD COLUMN attempt_window_started_at TEXT')
}

function source(db, documentId) {
  const row = db.prepare('SELECT * FROM office_documents WHERE id=?').get(documentId)
  if (!row || row.type !== 'invoice' || row.status !== 'sent')
    throw failure('Only sent invoices can be paid online.')
  const data = parse(row.data)
  if (!data.payment?.stripe) throw failure('Stripe payment is not enabled for this invoice.')
  const amount = remaining(db, documentId)
  if (!Number.isSafeInteger(amount) || amount <= 0) throw failure('This invoice has no amount due.')
  return { row, data, amount }
}

function token() {
  return randomBytes(32).toString('base64url')
}

function isNewClient(db, row) {
  if (!row.client_id) return true
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='office_payment_ledger'").get()) return true
  return !db
    .prepare(
      `SELECT 1 FROM office_payment_ledger l
       JOIN office_documents d ON d.id=l.document_id
       WHERE d.client_id=? AND d.id<>? AND l.kind='payment' AND l.state='succeeded' AND l.amount_cents>0
       LIMIT 1`,
    )
    .get(row.client_id, row.id)
}

function requireThreeDSecure(db, row, amount) {
  return amount >= 500000 || (amount >= 100000 && isNewClient(db, row))
}

export function createStripe(
  db,
  { apiKey, webhookSecret, origin, client, sandbox = false, publishableKey = '', syncClients = false } = {},
) {
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(origin ?? ''))
    throw new Error('Stripe needs the canonical HTTPS origin.')
  if (!client && !apiKey) return null
  const stripe = client ?? new Stripe(apiKey, { apiVersion: '2026-11-18.endive' })
  migrate(db)
  const expectedLive = /_(?:live)_/.test(apiKey ?? '')

  const base = origin + (sandbox ? '/pay/test/' : '/pay/')
  const services = stripeServices(db, stripe, origin, expectedLive)
  function findByToken(value) {
    if (!tokenPattern.test(String(value))) return null
    return db.prepare('SELECT * FROM office_stripe_payments WHERE token=?').get(value) ?? null
  }
  function link(documentId) {
    const payment = db.prepare('SELECT * FROM office_stripe_payments WHERE document_id=?').get(documentId)
    if (payment) return base + payment.token
    const { amount } = source(db, documentId)
    const value = token()
    db.prepare(
      'INSERT INTO office_stripe_payments (document_id,token,amount_cents,created_at,updated_at) VALUES (?,?,?,?,?)',
    ).run(documentId, value, amount, iso(), iso())
    return base + value
  }
  function describe(value) {
    const payment = findByToken(value)
    if (
      !payment ||
      held(db, payment?.document_id) ||
      (!['open', 'failed', 'expired'].includes(payment.state) &&
        !(payment.state === 'starting' && Date.parse(payment.updated_at) < Date.now() - 120000))
    )
      return null
    try {
      const { data, amount } = source(db, payment.document_id)
      if (isCollecting(db, payment.document_id)) return null
      return { number: String(data.number ?? ''), balanceCents: amount }
    } catch {
      return null
    }
  }
  async function checkout(value) {
    const payment = findByToken(value)
    if (!payment) throw failure('Invalid payment link.', 404)
    if (held(db, payment.document_id))
      throw failure('This payment needs a quick verification before checkout can continue.', 409)
    if (isCollecting(db, payment.document_id)) throw failure('A card reader is collecting this invoice.', 409)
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
    const { row, data, amount } = source(db, payment.document_id)
    if (amount < 50) throw failure('The remaining balance is below the minimum checkout amount.')
    if (amount !== payment.amount_cents) {
      if (payment.session_id && payment.state === 'open')
        throw failure('Check the current open session before continuing.')
      db.prepare('UPDATE office_stripe_payments SET amount_cents=? WHERE id=?').run(amount, payment.id)
    }
    if (payment.session_id && payment.state !== 'failed' && payment.state !== 'expired') {
      const prior = await stripe.checkout.sessions.retrieve(payment.session_id)
      if (prior.status === 'open') return checkoutResult(prior)
      if (prior.status !== 'expired') throw failure('This payment has already been submitted.', 409)
    }
    // An invoice link can be retried safely, while repeated creation of new Checkout
    // sessions is contained to limit card testing and intentional session churn.
    const now = Date.now()
    const windowStarted = Date.parse(payment.attempt_window_started_at || '')
    const inWindow = Number.isFinite(windowStarted) && windowStarted > now - 60 * 60 * 1000
    const attempts = inWindow ? Number(payment.checkout_attempts || 0) : 0
    if (attempts >= 5)
      throw failure('Too many new checkout attempts. Please wait one hour or contact Patrick.', 429)
    const attempt = attempts + 1
    db.prepare(
      `UPDATE office_stripe_payments
       SET checkout_attempts=?,attempt_window_started_at=?
       WHERE id=? AND state='starting'`,
    ).run(attempt, inWindow ? payment.attempt_window_started_at : iso(), payment.id)
    // A public invoice URL never grants access to another customer's stored payment methods.
    const customerId = syncClients && row.client_id ? await services.customer(row.client_id) : undefined
    const session = await stripe.checkout.sessions.create(
      {
        mode: 'payment',
        branding_settings: checkoutBrand(origin),
        payment_method_types: ['card', 'us_bank_account', 'link'],
        // Automatic prefers Financial Connections instant verification and retains
        // microdeposits as a customer-safe fallback when instant verification is unavailable.
        payment_method_options: {
          us_bank_account: { verification_method: 'automatic' },
          ...(requireThreeDSecure(db, row, amount) ? { card: { request_three_d_secure: 'any' } } : {}),
        },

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
        ...(publishableKey
          ? { ui_mode: 'embedded_page', return_url: base + 'received' }
          : { success_url: base + 'received', cancel_url: base + payment.token }),
        metadata: {
          office_payment_id: String(payment.id),
          invoice_id: String(payment.document_id),
          invoice_number: String(data.number),
          ...(customerId ? { office_customer: customerId } : {}),
        },
        payment_intent_data: {
          metadata: { office_payment_id: String(payment.id), invoice_id: String(payment.document_id) },
        },
      },
      { idempotencyKey: 'invoice-' + payment.token + '-' + (payment.session_id || 'initial') },
    )
    if (!session.id || !(session.url || session.client_secret))
      throw new Error('Stripe did not create a checkout session.')
    const result = db
      .prepare(
        "UPDATE office_stripe_payments SET session_id=?,state='open',updated_at=? WHERE id=? AND state='starting'",
      )
      .run(session.id, iso(), payment.id)
    if (!result.changes) throw failure('Checkout changed. Please reload the invoice.', 409)
    return checkoutResult(session)
  }
  function checkoutResult(session) {
    if (session.client_secret && publishableKey)
      return { clientSecret: session.client_secret, publishableKey }
    if (!session.url) throw failure('Checkout unavailable.')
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
  function update(payment, state, intent) {
    const stamp = iso()
    db.prepare('UPDATE office_stripe_payments SET state=?,updated_at=? WHERE id=?').run(
      state,
      stamp,
      payment.id,
    )
    if (state === 'paid') {
      if (!/^pi_[a-zA-Z0-9]+$/.test(intent || '')) throw new Error('Invalid payment intent')
      recordPayment(db, {
        documentId: payment.document_id,
        source: 'stripe',
        reference: intent,
        amountCents: payment.amount_cents,
        method: 'Stripe',
        metadata: { paymentIntent: intent },
      })
    }
  }
  function webhook(raw, signature, onVerified = () => {}) {
    if (!webhookSecret) throw failure('Stripe webhook signing is not configured.', 503)
    let event
    try {
      event = stripe.webhooks.constructEvent(raw, signature, webhookSecret)
    } catch {
      throw failure('Invalid Stripe signature.')
    }
    db.prepare('INSERT OR REPLACE INTO office_stripe_health VALUES(1,?)').run(iso())
    if (typeof event.livemode === 'boolean' && event.livemode !== expectedLive) return services.handle(event)
    onVerified(event)
    if (!event.type.startsWith('checkout.') || event.data.object.mode === 'subscription')
      return services.handle(event)
    return applySession(event)
  }
  function applySession(event) {
    const payment = validated(event.data?.object)
    if (!payment || ['expired', 'failed'].includes(payment.state)) return { accepted: false }
    db.exec('BEGIN IMMEDIATE')
    try {
      if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) {
        const state = event.data.object.payment_status === 'paid' ? 'paid' : 'processing'
        if (payment.state !== 'paid') update(payment, state, event.data.object.payment_intent)
      } else if (event.type === 'checkout.session.async_payment_failed') {
        update(payment, 'failed')
        services.notice(event.id || event.data.object.id, 'Bank payment failed', event.data.object.id)
      } else if (event.type === 'checkout.session.expired' && payment.state !== 'processing')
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
  function hasPending() {
    return !!(
      db
        .prepare(
          "SELECT 1 FROM office_stripe_payments WHERE state IN ('starting','processing') OR (state='open' AND session_id IS NOT NULL)",
        )
        .get() ||
      db
        .prepare(
          "SELECT 1 FROM office_retainers WHERE state NOT IN ('expired','failed','canceled','incomplete_expired')",
        )
        .get() ||
      (db.prepare("SELECT 1 FROM sqlite_master WHERE name='office_terminal_payments'").get() &&
        db
          .prepare(
            "SELECT 1 FROM office_terminal_payments WHERE state IN ('starting','processing','collecting')",
          )
          .get())
    )
  }
  let running = false
  async function reconcile() {
    if (running) return { busy: true }
    running = true
    let checked = 0,
      failed = 0
    async function attempt(fn) {
      try {
        await fn()
        checked++
      } catch {
        failed++
      }
    }
    try {
      for (const row of db
        .prepare(
          "SELECT * FROM office_stripe_payments WHERE session_id IS NOT NULL AND state IN ('open','processing')",
        )
        .all()) {
        await attempt(async () => {
          const session = await stripe.checkout.sessions.retrieve(row.session_id, {
            expand: ['payment_intent'],
          })
          if (session.status === 'open') return
          const intent = session.payment_intent
          const type =
            session.status === 'expired'
              ? 'expired'
              : intent?.status === 'requires_payment_method'
                ? 'async_payment_failed'
                : 'completed'
          applySession({
            type: 'checkout.session.' + type,
            data: { object: { ...session, payment_intent: intent?.id || intent } },
          })
        })
      }
      for (const row of db
        .prepare("SELECT session FROM office_retainers WHERE state='awaiting consent'")
        .all()) {
        await attempt(async () => {
          const session = await stripe.checkout.sessions.retrieve(row.session)
          if (session.status === 'open') return
          await services.handle({
            type: session.status === 'expired' ? 'checkout.session.expired' : 'checkout.session.completed',
            livemode: session.livemode,
            data: { object: session },
          })
        })
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='office_terminal_payments'").get())
        for (const row of db
          .prepare(
            "SELECT payment_intent_id FROM office_terminal_payments WHERE state IN ('processing','collecting')",
          )
          .all())
          await attempt(() => reconcileTerminal(db, stripe, row.payment_intent_id))
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='office_payment_ledger'").get())
        for (const row of db
          .prepare(
            "SELECT reference FROM office_payment_ledger WHERE source IN ('stripe','terminal') AND kind='payment' ORDER BY id DESC LIMIT 40",
          )
          .all())
          await attempt(() => syncCharge(db, stripe, row.reference))
      return { checked, failed }
    } finally {
      running = false
    }
  }
  return {
    link,
    describe,
    checkout,
    webhook,
    status,
    canMarkPaid,
    client: stripe,
    livemode: expectedLive,
    hasPending,
    reconcile,
    services,
    lastWebhook: () => db.prepare('SELECT last_webhook FROM office_stripe_health').get()?.last_webhook,
    embedded: !!publishableKey,
  }
}
