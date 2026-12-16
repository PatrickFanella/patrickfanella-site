import { checkoutBrand } from './checkout-brand.mjs'
import { randomUUID } from 'node:crypto'
import { syncCharge } from './ledger.mjs'
import { reconcileTerminal } from './terminal.mjs'

const fail = (message) => {
  throw Object.assign(new Error(message), { status: 400 })
}
export function stripeServices(db, client, origin, live) {
  db.exec(`CREATE TABLE IF NOT EXISTS stripe_customers(
 client_id INTEGER PRIMARY KEY REFERENCES office_clients(id) ON DELETE CASCADE, customer TEXT NOT NULL UNIQUE);
 CREATE TABLE IF NOT EXISTS office_retainers(
 id TEXT PRIMARY KEY,client_id INTEGER REFERENCES office_clients(id) ON DELETE SET NULL, name TEXT NOT NULL, amount INTEGER NOT NULL,
 session TEXT UNIQUE, subscription TEXT UNIQUE, state TEXT NOT NULL, created_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS office_stripe_notices(
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, reference TEXT NOT NULL, created_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS office_stripe_health(id INTEGER PRIMARY KEY,last_webhook TEXT);`)
  function notice(id, kind, reference) {
    db.prepare('INSERT OR IGNORE INTO office_stripe_notices VALUES(?,?,?,?)').run(
      id,
      kind,
      reference,
      new Date().toISOString(),
    )
  }
  async function customer(clientId) {
    const person = db.prepare('SELECT * FROM office_clients WHERE id=?').get(clientId)
    if (!person) fail('Choose a saved client.')
    const profile = JSON.parse(person.profile || '{}')
    const args = {
      name: person.name,
      email: profile.billingEmail || person.email || undefined,
      metadata: { office_client: String(clientId) },
    }
    const row = db.prepare('SELECT customer FROM stripe_customers WHERE client_id=?').get(clientId)
    if (row) {
      await client.customers.update(row.customer, args)
      return row.customer
    }
    const created = await client.customers.create(args, {
      idempotencyKey: 'office-client-' + clientId + '-' + person.created_at,
    })
    db.prepare('INSERT OR IGNORE INTO stripe_customers VALUES(?,?)').run(clientId, created.id)
    return created.id
  }
  async function startRetainer({ clientId, name, amount }) {
    const amountCents = Math.round(Number(amount) * 100)
    if (
      !Number.isSafeInteger(amountCents) ||
      amountCents < 50 ||
      amountCents > 99999999 ||
      !/^\d+(\.\d{1,2})?$/.test(String(amount))
    )
      fail('Enter a monthly USD amount with up to two decimals.')
    if (typeof name !== 'string' || !name.trim() || name.length > 100) fail('Enter a short description.')
    const customerId = await customer(Number(clientId))
    const id = randomUUID()
    db.prepare(
      "INSERT INTO office_retainers(id,client_id,name,amount,state,created_at) VALUES(?,?,?,?,'creating',?)",
    ).run(id, clientId, name, amountCents, new Date().toISOString())
    try {
      const session = await client.checkout.sessions.create(
        {
          mode: 'subscription',
          branding_settings: checkoutBrand(origin),
          customer: customerId,
          payment_method_types: ['card', 'us_bank_account'],
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: 'usd',
                unit_amount: amountCents,
                recurring: { interval: 'month' },
                product_data: { name },
              },
            },
          ],
          metadata: { office_retainer: id },
          subscription_data: { metadata: { office_retainer: id } },
          success_url: origin + (live ? '/pay/received' : '/pay/test/received'),
        },
        { idempotencyKey: id },
      )
      db.prepare("UPDATE office_retainers SET state='awaiting consent',session=? WHERE id=?").run(
        session.id,
        id,
      )
      return { url: session.url }
    } catch (error) {
      db.prepare("UPDATE office_retainers SET state='failed' WHERE id=?").run(id)
      throw error
    }
  }
  async function stopRetainer(id) {
    const row = db.prepare('SELECT * FROM office_retainers WHERE id=?').get(id)
    if (!row) fail('Unknown retainer.')
    if (row.subscription) {
      const sub = await client.subscriptions.update(row.subscription, { cancel_at_period_end: true })
      if (!sub.cancel_at_period_end) fail('Stripe could not confirm cancellation.')
      db.prepare("UPDATE office_retainers SET state='ending' WHERE id=?").run(id)
    } else {
      await client.checkout.sessions.expire(row.session)
      db.prepare("UPDATE office_retainers SET state='expired' WHERE id=?").run(id)
    }
    return { ok: true }
  }
  async function handle(event) {
    const obj = event.data.object
    if (event.livemode !== live) return
    if (event.type.startsWith('checkout.') && obj.mode === 'subscription') {
      const row = db
        .prepare('SELECT * FROM office_retainers WHERE id=? AND session=?')
        .get(obj.metadata?.office_retainer || '', obj.id)
      if (!row) return
      if (event.type === 'checkout.session.expired' && !row.subscription)
        db.prepare("UPDATE office_retainers SET state='expired' WHERE id=?").run(row.id)
      if (obj.subscription) {
        const sub = await client.subscriptions.retrieve(obj.subscription)
        if (sub.metadata.office_retainer !== row.id) return
        db.prepare('UPDATE office_retainers SET subscription=?, state=? WHERE id=?').run(
          sub.id,
          sub.cancel_at_period_end ? 'ending' : sub.status,
          row.id,
        )
      }
    } else if (event.type.startsWith('customer.subscription.')) {
      if (!db.prepare('SELECT 1 FROM office_retainers WHERE subscription=?').get(obj.id)) return
      const sub = await client.subscriptions.retrieve(obj.id)
      db.prepare('UPDATE office_retainers SET state=? WHERE subscription=?').run(
        sub.status === 'canceled' ? 'canceled' : sub.cancel_at_period_end ? 'ending' : sub.status,
        sub.id,
      )
    } else if (event.type.startsWith('invoice.')) {
      const details = obj.parent?.subscription_details
      if (
        details?.metadata?.office_retainer &&
        db.prepare('SELECT 1 FROM office_retainers WHERE id=?').get(details.metadata.office_retainer)
      )
        notice(event.id, event.type, obj.id)
    } else if (event.type.startsWith('payment_intent.') || event.type.startsWith('terminal.reader.')) {
      const pi = event.type.startsWith('payment_intent.')
        ? obj.id
        : obj.action?.process_payment_intent?.payment_intent
      if (typeof pi === 'string') {
        const result = await reconcileTerminal(db, client, pi)
        if (event.type.endsWith('failed') && (result || obj.metadata?.office_payment_id))
          notice(event.id, event.type, pi)
      }
    } else if (event.type.startsWith('charge.') || event.type.startsWith('refund.')) {
      const pi = obj.payment_intent
      if (
        typeof pi === 'string' &&
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='office_payment_ledger'").get() &&
        db
          .prepare(
            "SELECT 1 FROM office_payment_ledger WHERE reference=? AND source IN ('stripe','terminal')",
          )
          .get(pi)
      ) {
        await syncCharge(db, client, pi)
        if (event.type.includes('dispute') || event.type.includes('refund')) notice(event.id, event.type, pi)
      }
    }
  }
  return {
    customer,
    startRetainer,
    stopRetainer,
    handle,
    notice,
    overview: () => ({
      retainers: db
        .prepare(
          'SELECT r.*, c.name client FROM office_retainers r LEFT JOIN office_clients c ON r.client_id=c.id ORDER BY r.created_at DESC',
        )
        .all(),
      notices: db.prepare('SELECT * FROM office_stripe_notices ORDER BY created_at DESC LIMIT 30').all(),
    }),
  }
}
