import { createHash } from 'node:crypto'

export function initializeRisk(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS office_risk (
 id INTEGER PRIMARY KEY, kind TEXT NOT NULL, reference TEXT NOT NULL, document_id INTEGER,
 amount INTEGER NOT NULL, detail TEXT NOT NULL, review INTEGER NOT NULL, created INTEGER NOT NULL,
 resolved INTEGER, resolution TEXT, notified INTEGER, pause_until INTEGER,
 UNIQUE(kind,reference));
 CREATE INDEX IF NOT EXISTS risk_document ON office_risk(document_id,created);
 CREATE TABLE IF NOT EXISTS office_attempts (
 charge TEXT PRIMARY KEY, document_id INTEGER, instrument TEXT, created INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS office_risk_cases (
 reference TEXT PRIMARY KEY, state TEXT NOT NULL, updated INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS office_authorizations (
    charge TEXT PRIMARY KEY,document_id INTEGER,method TEXT,mandate TEXT,authentication TEXT);
    CREATE TABLE IF NOT EXISTS office_bank_history (
 customer INTEGER, instrument TEXT, charge TEXT UNIQUE, PRIMARY KEY(customer,instrument));`)
}
export function flag(
  db,
  {
    kind,
    reference,
    documentId = null,
    amountCents = 0,
    detail = '',
    review = true,
    pauseUntil = null,
    notify = true,
  },
) {
  initializeRisk(db)
  return db
    .prepare(
      'INSERT OR IGNORE INTO office_risk(kind,reference,document_id,amount,detail,review,created,pause_until,notified) VALUES(?,?,?,?,?,?,?,?,?)',
    )
    .run(
      kind,
      String(reference),
      documentId,
      amountCents,
      detail,
      Number(review),
      Date.now(),
      pauseUntil,
      notify ? null : 0,
    ).changes
}
export function held(db, id, includeReviews = false) {
  initializeRisk(db)
  return !!db
    .prepare(
      'SELECT 1 FROM office_risk WHERE document_id=? AND resolved IS NULL AND (pause_until>? OR (review=1 AND ?))',
    )
    .get(id, Date.now(), Number(includeReviews))
}

export async function sendAlerts(db, send, origin) {
  initializeRisk(db)
  const batch = db
    .prepare('SELECT id,kind FROM office_risk WHERE notified IS NULL ORDER BY id LIMIT 100')
    .all()
  if (!batch.length) return
  const sent = await send({
    recipient: process.env.CONTACT_NOTIFICATION_TO,
    subject: 'Payment activity needs attention',
    text:
      [...new Set(batch.map((x) => x.kind))].join('\n') +
      '\n\nOpen your private office to check the details.\n' +
      origin +
      '/admin/#risk',
  })
  if (sent)
    for (const item of batch)
      db.prepare('UPDATE office_risk SET notified=? WHERE id=?').run(Date.now(), item.id)
}

const digest = (value) => (value ? createHash('sha256').update(value).digest('hex') : null)
const table = (db, name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)

export function assess(db, event) {
  initializeRisk(db)
  const {
    type,
    data: { object: o },
  } = event
  const pi = type.startsWith('payment_intent.') ? o.id : o.payment_intent
  let id
  if (o.metadata?.office_payment_id && table(db, 'office_stripe_payments')) {
    id = db
      .prepare('SELECT document_id FROM office_stripe_payments WHERE id=? AND document_id=?')
      .get(o.metadata.office_payment_id, o.metadata.invoice_id ?? '')?.document_id
  }
  if (!id && pi && table(db, 'office_payment_ledger'))
    id = db
      .prepare(
        "SELECT document_id FROM office_payment_ledger WHERE reference=? AND source IN ('stripe','terminal')",
      )
      .get(pi)?.document_id
  if (!id && pi && table(db, 'office_terminal_payments'))
    id = db
      .prepare('SELECT document_id FROM office_terminal_payments WHERE payment_intent_id=?')
      .get(pi)?.document_id
  const amount = o.currency === 'usd' ? o.amount || 0 : 0
  const add = (kind, detail, extras = {}) =>
    flag(db, { kind, reference: o.id, documentId: id, amountCents: amount, detail, ...extras })
  if (type.startsWith('charge.dispute.')) {
    const closed = type.endsWith('.closed')
    db.prepare(
      `INSERT INTO office_risk_cases VALUES(?,?,?) ON CONFLICT(reference) DO UPDATE SET state=excluded.state,updated=excluded.updated WHERE state!='closed' AND excluded.updated>=updated`,
    ).run(o.id, closed ? 'closed' : 'open', event.created ?? 0)
    add(
      closed ? 'Dispute closed' : 'Dispute',
      'Check the dispute and evidence deadline in Stripe. Status: ' + o.status,
      { reference: event.id, review: !closed },
    )
  }
  if (type === 'radar.early_fraud_warning.created')
    add('Early fraud warning', 'Check the original charge and contact your client independently.')
  if (type === 'review.opened' || type === 'review.closed')
    add(
      type === 'review.opened' ? 'Stripe review' : 'Stripe review closed',
      'Check the decision in Stripe.',
      { review: type === 'review.opened' },
    )
  if (
    type === 'checkout.session.async_payment_failed' ||
    (type === 'charge.failed' && o.payment_method_details?.type === 'us_bank_account')
  )
    add('Bank payment failed', 'Verify the invoice balance before requesting another payment.', {
      reference: pi || o.id,
    })
  if (type === 'invoice.payment_failed')
    add('Recurring payment failed', 'Check the billing agreement and invoice in Stripe.', {
      reference: event.id,
    })
  if (type === 'charge.refunded' && o.currency === 'usd' && o.amount_refunded >= 100000)
    add('Large refund recorded', 'Confirm the refund in Stripe.', {
      reference: event.id,
      amountCents: o.amount_refunded,
      review: false,
    })
  if (!['charge.failed', 'charge.succeeded'].includes(type)) return
  const method = o.payment_method_details || {},
    card = method.card,
    bank = method.us_bank_account
  if (type === 'charge.failed' && bank && id && pi && table(db, 'office_payment_ledger')) {
    // Only an exact failed ACH charge can undo a posted payment. Disputes and refunds stay separate.
    db.exec('BEGIN IMMEDIATE')
    try {
      const changed = db
        .prepare(
          "UPDATE office_payment_ledger SET state='failed' WHERE source='stripe' AND kind='payment' AND state='succeeded' AND reference=? AND document_id=? AND amount_cents=? AND json_extract(metadata,'$.charge')=?",
        )
        .run(pi, id, amount, o.id)
      if (changed.changes) {
        db.prepare("UPDATE office_documents SET status='sent',updated_at=? WHERE id=? AND status='paid'").run(
          new Date().toISOString(),
          id,
        )
        db.prepare(
          "UPDATE office_stripe_payments SET state='failed' WHERE document_id=? AND state='paid'",
        ).run(id)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const blocked = o.outcome?.type === 'blocked'
  if (blocked) add('Blocked', 'Stripe blocked this payment. Check the reason before retrying.')
  if (type === 'charge.failed') {
    const now = Date.now()
    if (!add('Failed attempt', 'Payment did not succeed.', { review: false, notify: false }) || !id) return
    db.prepare('DELETE FROM office_attempts WHERE created<?').run(now - 600000)
    db.prepare('INSERT OR IGNORE INTO office_attempts VALUES(?,?,?,?)').run(
      o.id,
      id,
      digest(card?.fingerprint),
      now,
    )
    const stats = db
      .prepare('SELECT count(*) n,count(distinct instrument) cards FROM office_attempts WHERE document_id=?')
      .get(id)
    if ((stats.n >= 5 || stats.cards >= 3) && !held(db, id)) {
      add(
        'Checkout paused',
        'Five failures or three different failed cards in ten minutes. Verify the payer before resuming.',
        { pauseUntil: now + 600000 },
      )
      return id
    }
    return
  }
  if (id)
    db.prepare('INSERT OR IGNORE INTO office_authorizations VALUES(?,?,?,?,?)').run(
      o.id,
      id,
      method.type || null,
      typeof bank?.mandate === 'string' ? bank.mandate : null,
      card?.three_d_secure?.result || null,
    )
  const reasons = []
  if (o.outcome?.risk_level === 'elevated' || o.outcome?.risk_level === 'highest')
    reasons.push('Stripe reported increased risk')
  if (amount >= 1000000) reasons.push('Payment of $10,000 or more')
  if (card?.checks?.cvc_check === 'fail' || card?.checks?.address_postal_code_check === 'fail')
    reasons.push('Card verification mismatch')
  if (
    card?.country &&
    o.billing_details?.address?.country &&
    card.country !== o.billing_details.address.country &&
    amount > 100000
  )
    reasons.push('Card issuer and billing countries differ')
  if (id && amount >= 100000) {
    const client = db.prepare('SELECT client_id FROM office_documents WHERE id=?').get(id)?.client_id
    if (
      !client ||
      !table(db, 'office_payment_ledger') ||
      !db
        .prepare(
          "SELECT 1 FROM office_payment_ledger l JOIN office_documents d ON d.id=l.document_id WHERE d.client_id=? AND l.kind='payment' AND l.state='succeeded' AND l.reference!=?",
        )
        .get(client, pi || '')
    )
      reasons.push('First large payment from a new client')
  }
  if (card?.funding === 'prepaid' && amount > 50000) reasons.push('Prepaid card over $500')
  if (bank) {
    const customer = id
      ? db.prepare('SELECT client_id FROM office_documents WHERE id=?').get(id)?.client_id
      : null
    const instrument = digest(bank.fingerprint)
    if (customer && o.billing_details?.name && table(db, 'office_clients')) {
      const client = db.prepare('SELECT name,attention FROM office_clients WHERE id=?').get(customer)
      if (
        client &&
        ![client.name, client.attention].some(
          (name) => name?.trim().toLowerCase() === o.billing_details.name.trim().toLowerCase(),
        )
      )
        reasons.push('Billing name differs from the invoice client. Verify bank authorization')
    }
    if (!customer || !instrument) reasons.push('Unverified bank payment history')
    else {
      const prior = db
        .prepare('SELECT 1 FROM office_bank_history WHERE customer=? AND charge!=?')
        .get(customer, o.id)
      const known = db
        .prepare('SELECT 1 FROM office_bank_history WHERE customer=? AND instrument=? AND charge!=?')
        .get(customer, instrument, o.id)
      if (!prior) reasons.push('First recorded bank payment for this client')
      else if (!known && amount >= 100000) reasons.push('New bank account paying at least $1,000')
      db.prepare('INSERT OR IGNORE INTO office_bank_history VALUES(?,?,?)').run(customer, instrument, o.id)
    }
  }
  if (reasons.length) add('Verify payment', reasons.join(' · '))
}

export function riskSummary(db) {
  initializeRisk(db)
  const count = (sql) => db.prepare('SELECT count(*) n FROM ' + sql).get().n
  const items = db
    .prepare(
      `SELECT r.*,json_extract(d.data,'$.number') number FROM office_risk r LEFT JOIN office_documents d ON d.id=r.document_id ORDER BY (review=1 AND resolved IS NULL) DESC,r.id DESC LIMIT 250`,
    )
    .all()
  return {
    items,
    open: count('office_risk WHERE review=1 AND resolved IS NULL'),
    pending: count('office_risk WHERE notified IS NULL'),
    blocked: count("office_risk WHERE kind='Blocked'"),
    failed: count("office_risk WHERE kind='Failed attempt'"),
    disputes: count("office_risk_cases WHERE state='open'"),
    processing: table(db, 'office_stripe_payments')
      ? count("office_stripe_payments WHERE state='processing'")
      : 0,
    amount: db
      .prepare(
        "SELECT coalesce(sum(amount),0) amount FROM (SELECT max(amount) amount FROM office_risk WHERE review=1 AND resolved IS NULL AND kind='Verify payment' GROUP BY reference)",
      )
      .get().amount,
  }
}
export function resolveRisk(db, input) {
  const note = String(input.note || '').trim()
  if (
    !note ||
    note.length > 500 ||
    !Number.isSafeInteger(input.id) ||
    !db
      .prepare('UPDATE office_risk SET resolved=?,resolution=? WHERE id=? AND review=1 AND resolved IS NULL')
      .run(Date.now(), note, input.id).changes
  )
    throw Object.assign(Error('Enter a decision for an open review.'), { status: 400 })
  return { ok: true }
}
