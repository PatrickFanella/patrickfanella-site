import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { isCollecting, reconcileTerminal, terminal } from './terminal.mjs'

function fixture() {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE office_clients(id INTEGER PRIMARY KEY,name TEXT);
    CREATE TABLE office_documents(id INTEGER PRIMARY KEY,type TEXT,status TEXT,data TEXT,client_id INTEGER,updated_at TEXT)`)
  db.prepare('INSERT INTO office_clients VALUES(1,?)').run('Example client')
  db.prepare('INSERT INTO office_documents VALUES(1,?,?,?,?,?)').run(
    'invoice',
    'sent',
    JSON.stringify({ type: 'invoice', number: '2026-001', items: [{ description: 'Work', amount: 100 }] }),
    1,
    'now',
  )
  const intents = new Map()
  let next = 1
  let presented = 0
  const client = {
    terminal: {
      readers: {
        list: async () => ({
          data: [
            { id: 'tmr_online', label: 'Desk reader', status: 'online' },
            { id: 'tmr_offline', status: 'offline' },
          ],
        }),
        retrieve: async (id) => ({ id, status: id === 'tmr_online' ? 'online' : 'offline' }),
        processPaymentIntent: async (reader, input) => ({ reader, ...input }),
        cancelAction: async () => ({}),
      },
    },
    paymentIntents: {
      create: async (input) => {
        const intent = { id: `pi_${next++}`, status: 'requires_payment_method', amount_received: 0, ...input }
        intents.set(intent.id, intent)
        return intent
      },
      retrieve: async (id) => intents.get(id),
      cancel: async (id) => {
        const intent = intents.get(id)
        intent.status = 'canceled'
        return intent
      },
    },
    testHelpers: {
      terminal: {
        readers: {
          presentPaymentMethod: async () => {
            presented++
          },
        },
      },
    },
  }
  const stripe = {
    client,
    livemode: false,
    canMarkPaid: () => true,
    link: () => 'https://office.test/pay/example',
  }
  return { db, stripe, client, intents, presented: () => presented }
}

test('Terminal reserves a sent balance once, reconciles success, and leaves reader wait states active', async () => {
  const { db, stripe, intents } = fixture()
  const context = { stripe, origin: 'https://office.test', reauthenticate: async () => {} }
  const readers = await terminal(db, 'terminal.readers', { sandbox: true }, context)
  assert.equal(readers.readers.length, 2)
  await assert.rejects(
    terminal(db, 'terminal.collect', { sandbox: true, documentId: 1, readerId: 'tmr_offline' }, context),
    /offline/,
  )
  const { payment } = await terminal(
    db,
    'terminal.collect',
    { sandbox: true, documentId: 1, readerId: 'tmr_online' },
    context,
  )
  assert.equal(payment.amount_cents, 10000)
  assert.equal(isCollecting(db, 1), true)
  await assert.rejects(
    terminal(db, 'terminal.collect', { sandbox: true, documentId: 1, readerId: 'tmr_online' }, context),
    /already waiting/,
  )
  const waiting = await terminal(db, 'terminal.status', { sandbox: true, documentId: 1 }, context)
  assert.equal(waiting.payment.state, 'collecting')
  const intent = intents.get(payment.payment_intent_id)
  intent.status = 'succeeded'
  intent.amount_received = 10000
  const finished = await terminal(db, 'terminal.status', { sandbox: true, documentId: 1 }, context)
  assert.equal(finished.payment.state, 'succeeded')
  assert.equal(db.prepare('SELECT status FROM office_documents WHERE id=1').get().status, 'paid')
})

test('Terminal rejects incorrect or live-mode requests and cancels only its own collection', async () => {
  const { db, stripe, intents } = fixture()
  const context = { stripe, origin: 'https://office.test', reauthenticate: async () => {} }
  await assert.rejects(terminal(db, 'terminal.readers', {}, context), /Test-mode/)
  const { payment } = await terminal(
    db,
    'terminal.collect',
    { sandbox: true, documentId: 1, readerId: 'tmr_online' },
    context,
  )
  intents.get(payment.payment_intent_id).amount = 1
  assert.equal(await reconcileTerminal(db, stripe.client, payment.payment_intent_id), null)
  assert.equal(isCollecting(db, 1), true)
  intents.get(payment.payment_intent_id).amount = 10000
  await terminal(db, 'terminal.cancel', { sandbox: true, id: payment.id }, context)
  assert.equal(isCollecting(db, 1), false)
  assert.equal(intents.get(payment.payment_intent_id).status, 'canceled')
})

test('Terminal only presents test cards through a sandbox reader', async () => {
  const { db, stripe, presented } = fixture()
  const context = { stripe, origin: 'https://office.test', reauthenticate: async () => {} }
  await terminal(db, 'terminal.presentTestCard', { sandbox: true, readerId: 'tmr_online' }, context)
  assert.equal(presented(), 1)
  await assert.rejects(
    terminal(db, 'terminal.presentTestCard', { sandbox: false, readerId: 'tmr_online' }, context),
    /marked as sandbox/,
  )
})

test('Terminal can generate an invoice QR link without reader access', async () => {
  const { db } = fixture()
  const result = await terminal(
    db,
    'terminal.link',
    { sandbox: true, documentId: 1 },
    {
      stripe: { link: () => 'https://office.test/pay/test/example' },
      origin: 'https://office.test',
      reauthenticate: async () => {},
    },
  )
  assert.equal(result.link, 'https://office.test/pay/test/example')
  assert.match(result.qr, /^data:image\/png;base64,/)
})

test('Terminal retains a collection when starting the reader times out', async () => {
  const { db, stripe, client } = fixture()
  client.terminal.readers.processPaymentIntent = async () => {
    throw new Error('request timed out')
  }
  const context = { stripe, origin: 'https://office.test', reauthenticate: async () => {} }
  await assert.rejects(
    terminal(db, 'terminal.collect', { sandbox: true, documentId: 1, readerId: 'tmr_online' }, context),
    /remains reserved/,
  )
  assert.equal(isCollecting(db, 1), true)
  assert.equal(db.prepare('SELECT state FROM office_terminal_payments').get().state, 'collecting')
})
