import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createStripe } from './stripe.mjs'

function database() {
  const db = new DatabaseSync(':memory:')
  db.exec(
    'CREATE TABLE office_clients (id INTEGER PRIMARY KEY,name TEXT); CREATE TABLE office_documents (id INTEGER PRIMARY KEY,type TEXT,status TEXT,data TEXT,updated_at TEXT,client_id INTEGER)',
  )
  db.prepare('INSERT INTO office_documents VALUES (1,?,?,?,?,NULL)').run(
    'invoice',
    'sent',
    JSON.stringify({
      type: 'invoice',
      number: '2026-001',
      items: [{ description: 'Work', amount: 1250 }],
      payment: { stripe: true },
    }),
    'now',
  )
  return db
}
function fake() {
  const sessions = new Map()
  return {
    checkout: {
      sessions: {
        async create(input) {
          const id = 'cs_1'
          sessions.set(id, { id, status: 'open', url: 'https://checkout.example/cs_1', ...input })
          return sessions.get(id)
        },
        async retrieve(id) {
          return sessions.get(id)
        },
      },
    },
    webhooks: {
      constructEvent(raw) {
        return JSON.parse(Buffer.from(raw).toString())
      },
    },
  }
}

test('creates an unguessable link, a precise checkout, and verified payment state', async () => {
  const db = database(),
    client = fake()
  const stripe = createStripe(db, {
    client,
    webhookSecret: 'whsec_test',
    origin: 'https://patrickfanella.co',
  })
  const url = stripe.link(1),
    token = url.split('/').at(-1)
  assert.match(token, /^[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(stripe.describe(token), { number: '2026-001', balanceCents: 125000 })
  const checkout = await stripe.checkout(token)
  assert.equal(checkout, 'https://checkout.example/cs_1')
  assert.equal(await stripe.checkout(token), checkout)
  assert.equal(stripe.canMarkPaid(1), false)
  const accepted = stripe.webhook(
    Buffer.from(
      JSON.stringify({
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_1',
            payment_intent: 'pi_fixture',
            mode: 'payment',
            currency: 'usd',
            livemode: false,
            amount_total: 125000,
            payment_status: 'paid',
            metadata: { office_payment_id: '1', invoice_number: '2026-001' },
          },
        },
      }),
    ),
    'signature',
  )
  assert.deepEqual(accepted, { accepted: true })
  assert.equal(stripe.status(1), 'paid')
  assert.equal(db.prepare('SELECT status FROM office_documents WHERE id=1').get().status, 'paid')
  assert.equal(stripe.describe(token), null)
})

test('ignores forged, stale and failed Stripe events', async () => {
  const db = database(),
    stripe = createStripe(db, {
      client: fake(),
      webhookSecret: 'whsec_test',
      origin: 'https://patrickfanella.co',
    })
  const token = stripe.link(1).split('/').at(-1)
  await stripe.checkout(token)
  const event = {
    type: 'checkout.session.async_payment_succeeded',
    data: {
      object: {
        id: 'cs_wrong',
        mode: 'payment',
        currency: 'usd',
        livemode: false,
        amount_total: 125000,
        payment_status: 'paid',
        metadata: { office_payment_id: '1', invoice_number: '2026-001' },
      },
    },
  }
  assert.deepEqual(stripe.webhook(Buffer.from(JSON.stringify(event)), 'signature'), { accepted: false })
  assert.equal(stripe.status(1), 'open')
})
