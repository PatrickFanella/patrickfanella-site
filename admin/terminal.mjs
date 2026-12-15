import { randomBytes } from 'node:crypto'
import QRCode from 'qrcode'

const fail = (message, status = 400) => {
  throw Object.assign(new Error(message), { status })
}
const now = () => new Date().toISOString()
const parse = (value) => JSON.parse(value)

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS office_terminal_payments (
      id INTEGER PRIMARY KEY,
      document_id INTEGER NOT NULL REFERENCES office_documents(id) ON DELETE CASCADE,
      reader_id TEXT NOT NULL,
      payment_intent_id TEXT NOT NULL UNIQUE,
      amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
      state TEXT NOT NULL DEFAULT 'collecting',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS office_terminal_payment_open
      ON office_terminal_payments(document_id)
      WHERE state IN ('starting', 'collecting', 'processing');
  `)
}

function invoice(db, documentId) {
  const row = db.prepare('SELECT * FROM office_documents WHERE id=?').get(Number(documentId))
  if (!row || row.type !== 'invoice' || row.status !== 'sent')
    fail('Only sent invoices can be collected in person.', 404)
  return { row, data: parse(row.data) }
}

function validIntent(intent, expected) {
  return (
    intent &&
    intent.id === expected.payment_intent_id &&
    intent.amount === expected.amount_cents &&
    (intent.status !== 'succeeded' || intent.amount_received === expected.amount_cents) &&
    intent.currency === 'usd' &&
    intent.payment_method_types?.includes('card_present')
  )
}

async function ledger() {
  return import('./ledger.mjs')
}

export function isCollecting(db, documentId) {
  migrate(db)
  return !!db
    .prepare(
      "SELECT 1 FROM office_terminal_payments WHERE document_id=? AND state IN ('starting','collecting','processing')",
    )
    .get(Number(documentId))
}

function readerSummary(reader) {
  return {
    id: reader.id,
    label: reader.label || reader.serial_number || reader.id,
    deviceType: reader.device_type,
    status: reader.status,
    location: reader.location,
    action: reader.action?.type || null,
  }
}

function liveClient(stripe, sandbox) {
  if (!stripe?.client) fail('Connect Stripe before collecting an in-person payment.', 503)
  if (sandbox && stripe.livemode) fail('Sandbox collection needs a test-mode Stripe connection.', 400)
  if (!sandbox && !stripe.livemode) fail('Test-mode collection must be marked as sandbox.', 400)
  return stripe.client
}

export async function reconcileTerminal(db, client, paymentIntentId) {
  migrate(db)
  const row = db
    .prepare('SELECT * FROM office_terminal_payments WHERE payment_intent_id=?')
    .get(paymentIntentId)
  if (!row) return null
  if (row.state === 'starting' || row.payment_intent_id.startsWith('pending_')) return row
  const intent = await client.paymentIntents.retrieve(paymentIntentId, {
    expand: ['latest_charge.balance_transaction'],
  })
  if (!validIntent(intent, row)) return null
  const stamp = now()
  if (intent.status === 'succeeded') {
    const { recordPayment } = await ledger()
    const charge =
      intent.latest_charge && typeof intent.latest_charge === 'object' ? intent.latest_charge : null
    const balance = charge?.balance_transaction
    recordPayment(db, {
      documentId: row.document_id,
      source: 'terminal',
      reference: intent.id,
      amountCents: intent.amount_received,
      feeCents: Number.isSafeInteger(balance?.fee) ? balance.fee : 0,
      method: 'card_present',
      metadata: { paymentIntent: intent.id, charge: charge?.id || null },
    })
    db.prepare("UPDATE office_terminal_payments SET state='succeeded',updated_at=? WHERE id=?").run(
      stamp,
      row.id,
    )
  } else if (intent.status === 'canceled') {
    db.prepare("UPDATE office_terminal_payments SET state='cancelled',updated_at=? WHERE id=?").run(
      stamp,
      row.id,
    )
  } else if (intent.status === 'processing') {
    db.prepare("UPDATE office_terminal_payments SET state='processing',updated_at=? WHERE id=?").run(
      stamp,
      row.id,
    )
  } else if (intent.status === 'requires_payment_method') {
    // This is the expected state while the reader waits for a card. Keep the
    // reservation so a second browser cannot charge the invoice twice.
    db.prepare("UPDATE office_terminal_payments SET state='collecting',updated_at=? WHERE id=?").run(
      stamp,
      row.id,
    )
  }
  return db.prepare('SELECT * FROM office_terminal_payments WHERE id=?').get(row.id)
}

export async function terminal(db, action, input = {}, { stripe, reauthenticate, origin } = {}) {
  migrate(db)
  const sandbox = input.sandbox === true
  if (!origin?.startsWith('https://')) fail('Terminal needs the canonical HTTPS site origin.', 500)
  if (action === 'terminal.readers') {
    const client = liveClient(stripe, sandbox)
    const readers = await client.terminal.readers.list({ limit: 100 })
    return { sandbox, readers: readers.data.map(readerSummary) }
  }
  if (action === 'terminal.status') {
    const client = liveClient(stripe, sandbox)
    const row = db
      .prepare('SELECT * FROM office_terminal_payments WHERE document_id=? ORDER BY id DESC LIMIT 1')
      .get(Number(input.documentId))
    if (!row) return { payment: null }
    const reconciled = await reconcileTerminal(db, client, row.payment_intent_id)
    return { payment: reconciled && { ...reconciled } }
  }
  if (!reauthenticate) fail('Confirm your identity before operating a card reader.', 403)
  await reauthenticate()
  if (action === 'terminal.presentTestCard') {
    const client = liveClient(stripe, sandbox)
    if (!sandbox) fail('Test card simulation is available only in the sandbox.')
    const readerId = String(input.readerId || '')
    if (!/^tmr_[A-Za-z0-9_]+$/.test(readerId)) fail('Choose a valid test reader.')
    const present = client.testHelpers?.terminal?.readers?.presentPaymentMethod
    if (!present) fail('This Stripe connection does not expose the Terminal test helper.', 503)
    await present.call(client.testHelpers.terminal.readers, readerId, { type: 'card_present' })
    return { presented: true }
  }
  if (action === 'terminal.link') {
    const documentId = Number(input.documentId)
    invoice(db, documentId)
    if (!stripe?.link) fail('Stripe Checkout is unavailable for this invoice.', 503)
    const link = stripe.link(documentId)
    return { link, qr: await QRCode.toDataURL(link, { margin: 3, width: 600 }) }
  }
  if (action === 'terminal.cancel') {
    const client = liveClient(stripe, sandbox)
    const row = db
      .prepare(
        "SELECT * FROM office_terminal_payments WHERE id=? AND state IN ('starting','collecting','processing')",
      )
      .get(Number(input.id))
    if (!row) fail('There is no active reader collection to cancel.', 404)
    if (row.state !== 'starting') {
      const reader = await client.terminal.readers.retrieve(row.reader_id)
      if (
        reader.action?.status === 'in_progress' &&
        reader.action.process_payment_intent?.payment_intent === row.payment_intent_id
      )
        await client.terminal.readers.cancelAction(row.reader_id)
      const cancelled = await client.paymentIntents.cancel(row.payment_intent_id)
      if (cancelled.status !== 'canceled') fail('Check the reader payment status before trying again.', 409)
    }
    db.prepare("UPDATE office_terminal_payments SET state='cancelled',updated_at=? WHERE id=?").run(
      now(),
      row.id,
    )
    return { cancelled: true }
  }
  if (action !== 'terminal.collect') fail('Unknown Terminal action.', 404)
  const client = liveClient(stripe, sandbox)
  const documentId = Number(input.documentId)
  const readerId = String(input.readerId || '')
  if (!Number.isSafeInteger(documentId) || documentId < 1 || !/^tmr_[A-Za-z0-9_]+$/.test(readerId))
    fail('Choose a valid invoice and Stripe reader.')
  const { data } = invoice(db, documentId)
  const { remaining } = await ledger()
  const amount = remaining(db, documentId)
  if (!Number.isSafeInteger(amount) || amount < 50)
    fail('This invoice has no balance eligible for Terminal collection.')
  if (isCollecting(db, documentId)) fail('This invoice is already waiting at a reader.', 409)
  if (!stripe.canMarkPaid(documentId)) fail('An online payment is still processing for this invoice.', 409)
  const reader = await client.terminal.readers.retrieve(readerId)
  if (reader.status !== 'online') fail('That reader is offline. Wake it and try again.', 409)
  if (
    invoice(db, documentId).row.status !== 'sent' ||
    remaining(db, documentId) !== amount ||
    !stripe.canMarkPaid(documentId)
  )
    fail('The invoice changed while the reader was being checked.', 409)
  // Reserve locally before the remote call. The unique partial index makes
  // duplicate browser clicks and a second admin session deterministic.
  const stamp = now()
  let reserved
  try {
    reserved = db
      .prepare(
        "INSERT INTO office_terminal_payments(document_id,reader_id,payment_intent_id,amount_cents,state,created_at,updated_at) VALUES(?,?,?,?, 'starting',?,?)",
      )
      .run(documentId, readerId, `pending_${randomBytes(16).toString('hex')}`, amount, stamp, stamp)
  } catch (error) {
    if (/UNIQUE/.test(error.message)) fail('This invoice is already waiting at a reader.', 409)
    throw error
  }
  let intent
  try {
    intent = await client.paymentIntents.create(
      {
        amount,
        currency: 'usd',
        payment_method_types: ['card_present'],
        capture_method: 'automatic',
        description: `Invoice ${data.number || documentId}`,
        metadata: { invoice_id: String(documentId), invoice_number: String(data.number || '') },
      },
      { idempotencyKey: `terminal-${reserved.lastInsertRowid}` },
    )
  } catch (error) {
    db.prepare("UPDATE office_terminal_payments SET state='failed',updated_at=? WHERE id=?").run(
      now(),
      reserved.lastInsertRowid,
    )
    throw error
  }
  if (
    !intent.id ||
    intent.amount !== amount ||
    intent.currency !== 'usd' ||
    !intent.payment_method_types?.includes('card_present')
  ) {
    db.prepare("UPDATE office_terminal_payments SET state='failed',updated_at=? WHERE id=?").run(
      now(),
      reserved.lastInsertRowid,
    )
    fail('Stripe returned an invalid Terminal payment.')
  }
  // Recheck after all remote work. An invoice can have been paid or moved to a
  // Checkout session while the reader was waking up.
  if (
    invoice(db, documentId).row.status !== 'sent' ||
    remaining(db, documentId) !== amount ||
    !stripe.canMarkPaid(documentId)
  ) {
    db.prepare("UPDATE office_terminal_payments SET state='cancelled',updated_at=? WHERE id=?").run(
      now(),
      reserved.lastInsertRowid,
    )
    await client.paymentIntents.cancel(intent.id).catch(() => undefined)
    fail('The invoice changed while the reader was being prepared.', 409)
  }
  const attached = db
    .prepare(
      "UPDATE office_terminal_payments SET payment_intent_id=?,state='collecting',updated_at=? WHERE id=? AND state='starting'",
    )
    .run(intent.id, now(), reserved.lastInsertRowid)
  if (!attached.changes) {
    await client.paymentIntents.cancel(intent.id).catch(() => undefined)
    fail('The reader collection was cancelled before it could start.', 409)
  }
  try {
    await client.terminal.readers.processPaymentIntent(readerId, { payment_intent: intent.id })
  } catch (error) {
    // A request timeout is ambiguous: Stripe may have accepted the action.
    // Keep the local reservation until Stripe confirms the PI was cancelled or
    // paid, rather than risking a second charge from a retry.
    try {
      await reconcileTerminal(db, client, intent.id)
    } catch {
      // The next refresh, webhook, or reconciliation will settle it.
    }
    const payment = db
      .prepare('SELECT * FROM office_terminal_payments WHERE id=?')
      .get(reserved.lastInsertRowid)
    if (payment?.state === 'succeeded') return { payment }
    if (payment?.state === 'cancelled')
      fail('Stripe cancelled the reader action. Check the reader and try again.', 409)
    fail(
      'Stripe did not confirm the reader action. The collection remains reserved until Stripe confirms it.',
      409,
    )
  }
  return {
    payment: db.prepare('SELECT * FROM office_terminal_payments WHERE id=?').get(reserved.lastInsertRowid),
  }
}
