import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { documents } from './documents.mjs'
import { ledger, recordPayment, remaining, rowsFor, syncCharge } from './ledger.mjs'
import { flag } from './risk-store.mjs'

async function fixture() {
  const db = new DatabaseSync(':memory:')
  const { document } = await documents(db, 'docs.save', {
    type: 'invoice',
    status: 'sent',
    data: {
      issued: '2027-01-01',
      client: { name: 'Client' },
      items: [{ description: 'Work', amount: 1000 }],
    },
  })
  return { db, id: document.id }
}
test('ledger calculates partials, fees, receipts, exports and never over-collects', async () => {
  const { db, id } = await fixture()
  assert.equal(remaining(db, id), 100000)
  recordPayment(db, {
    documentId: id,
    source: 'manual',
    method: 'check',
    reference: 'check-100',
    amountCents: 25000,
  })
  assert.equal(remaining(db, id), 75000)
  assert.throws(
    () =>
      recordPayment(db, {
        documentId: id,
        source: 'manual',
        method: 'cash',
        reference: 'cash-bad',
        amountCents: 75001,
      }),
    /exceeds/,
  )
  recordPayment(db, {
    documentId: id,
    source: 'stripe',
    method: 'card',
    reference: 'pi_test_100',
    amountCents: 75000,
    feeCents: 2475,
    metadata: { paymentIntent: 'pi_test_100', charge: 'ch_test_100' },
  })
  const rows = rowsFor(db, id)
  assert.equal(rows.invoice.remainingCents, 0)
  assert.equal(rows.transactions[1].netCents, 72525)
  assert.equal(
    (await ledger(db, 'ledger.receipt', { documentId: id, transactionId: rows.transactions[1].id })).amount,
    '$750.00',
  )
  assert.match((await ledger(db, 'ledger.csv')).csv, /pi_test_100/)
})
test('legacy paid invoices remain settled and Stripe syncing accepts only known payment intents', async () => {
  const { db, id } = await fixture()
  await documents(db, 'docs.paid', { id })
  assert.equal(remaining(db, id), 0)
  await assert.rejects(syncCharge(db, { paymentIntents: { retrieve() {} } }, 'pi_unknown'), /not linked/)
})
test('manual entries respect active Stripe collections and refunds keep a paid invoice settled', async () => {
  const { db, id } = await fixture()
  await assert.rejects(
    ledger(
      db,
      'ledger.manual',
      { documentId: id, amountCents: 100, method: 'cash', reference: 'cash-1' },
      { stripe: { canMarkPaid: () => false } },
    ),
    /active/,
  )
  recordPayment(db, {
    documentId: id,
    source: 'stripe',
    method: 'card',
    reference: 'pi_card_1',
    amountCents: 100000,
    metadata: { paymentIntent: 'pi_card_1', charge: 'ch_card_1' },
  })
  const row = rowsFor(db, id).transactions[0]
  const service = {
    client: {
      disputes: {
        async list() {
          return { data: [] }
        },
      },
      refunds: {
        count: 0,
        async create() {
          this.count += 1
          return { id: `re_refund_${this.count}`, status: 'succeeded' }
        },
      },
    },
  }
  const result = await ledger(
    db,
    'ledger.refund',
    { documentId: id, transactionId: row.id, amountCents: 20000 },
    { stripe: service, reauthenticate: async () => {} },
  )
  assert.equal(result.invoice.remainingCents, 0)
  assert.equal(result.transactions.at(-1).kind, 'refund')
  const second = await ledger(
    db,
    'ledger.refund',
    { documentId: id, transactionId: row.id, amountCents: 20000 },
    { stripe: service, reauthenticate: async () => {} },
  )
  assert.equal(second.transactions.filter((entry) => entry.kind === 'refund').length, 2)
  await assert.rejects(
    ledger(
      db,
      'ledger.refund',
      { documentId: id, transactionId: row.id, amountCents: 70000 },
      { stripe: service, reauthenticate: async () => {} },
    ),
    /valid refund/,
  )
})

test('refunds fail closed for disputes, holds, oversized amounts, and require an explicit large refund confirmation', async () => {
  const { db, id } = await fixture()
  recordPayment(db, {
    documentId: id,
    source: 'stripe',
    method: 'card',
    reference: 'pi_card_protected',
    amountCents: 100000,
    metadata: { paymentIntent: 'pi_card_protected', charge: 'ch_card_protected' },
  })
  const row = rowsFor(db, id).transactions[0]
  const calls = []
  const service = {
    client: {
      disputes: {
        async list() {
          return { data: [] }
        },
      },
      refunds: {
        async create(input) {
          calls.push(input)
          return { id: 're_protected', status: 'succeeded' }
        },
      },
    },
  }
  flag(db, {
    kind: 'Verify payment',
    reference: 'review-refund',
    documentId: id,
    detail: 'Review this payment before refunding.',
  })
  await assert.rejects(
    ledger(
      db,
      'ledger.refund',
      { documentId: id, transactionId: row.id, amountCents: 100 },
      { stripe: service, reauthenticate: async () => {} },
    ),
    /risk review/,
  )
  db.prepare('UPDATE office_risk SET resolved=? WHERE reference=?').run(Date.now(), 'review-refund')
  await assert.rejects(
    ledger(
      db,
      'ledger.refund',
      { documentId: id, transactionId: row.id, amountCents: 100000 },
      { stripe: service, reauthenticate: async () => {} },
    ),
    /Confirm/,
  )
  await assert.rejects(
    ledger(
      db,
      'ledger.refund',
      { documentId: id, transactionId: row.id, amountCents: 100001, confirmLargeRefund: true },
      { stripe: service, reauthenticate: async () => {} },
    ),
    /valid refund/,
  )
  service.client.disputes.list = async () => ({ data: [{ id: 'dp_open', status: 'needs_response' }] })
  await assert.rejects(
    ledger(
      db,
      'ledger.refund',
      { documentId: id, transactionId: row.id, amountCents: 100000, confirmLargeRefund: true },
      { stripe: service, reauthenticate: async () => {} },
    ),
    /dispute/,
  )
  assert.equal(calls.length, 0)
})

test('syncCharge reconciles Terminal fees plus dashboard refunds and disputes without reopening invoices', async () => {
  const { db, id } = await fixture()
  recordPayment(db, {
    documentId: id,
    source: 'terminal',
    method: 'card_present',
    reference: 'pi_terminal_1',
    amountCents: 100000,
    metadata: { paymentIntent: 'pi_terminal_1' },
  })
  const result = await syncCharge(
    db,
    {
      paymentIntents: {
        async retrieve() {
          return {
            status: 'succeeded',
            amount_received: 100000,
            latest_charge: { id: 'ch_terminal_1', balance_transaction: { fee: 3029, net: 96971 } },
          }
        },
      },
      refunds: {
        async list() {
          return { data: [{ id: 're_dashboard_1', amount: 25000, status: 'succeeded' }] }
        },
      },
      disputes: {
        async list() {
          return { data: [{ id: 'dp_dashboard_1', amount: 10000, status: 'needs_response' }] }
        },
      },
    },
    'pi_terminal_1',
  )
  assert.equal(result.invoice.remainingCents, 0)
  assert.equal(result.transactions[0].feeCents, 3029)
  assert.deepEqual(
    result.transactions.map((entry) => [entry.kind, entry.source, entry.state]),
    [
      ['payment', 'terminal', 'succeeded'],
      ['refund', 'terminal', 'succeeded'],
      ['dispute', 'terminal', 'needs_response'],
    ],
  )
})

test('a payment reference cannot be reused for another invoice', async () => {
  const { db, id } = await fixture()
  const { document } = await documents(db, 'docs.save', {
    type: 'invoice',
    status: 'sent',
    data: {
      issued: '2027-01-02',
      client: { name: 'Another client' },
      items: [{ description: 'Work', amount: 10 }],
    },
  })
  recordPayment(db, {
    documentId: id,
    source: 'manual',
    method: 'cash',
    reference: 'cash-shared-reference',
    amountCents: 100,
  })
  assert.throws(
    () =>
      recordPayment(db, {
        documentId: document.id,
        source: 'manual',
        method: 'cash',
        reference: 'cash-shared-reference',
        amountCents: 100,
      }),
    /another invoice/,
  )
})
test('unknown Stripe refund outcome prevents a duplicate retry', async () => {
  const { db, id } = await fixture()
  recordPayment(db, {
    documentId: id,
    source: 'stripe',
    method: 'card',
    reference: 'pi_pending',
    amountCents: 100000,
    metadata: { charge: 'ch_pending' },
  })
  const input = { documentId: id, transactionId: rowsFor(db, id).transactions[0].id, amountCents: 40000 }
  let calls = 0
  const service = {
    stripe: {
      client: {
        disputes: { list: async () => ({ data: [] }) },
        refunds: {
          create: async () => {
            calls++
            throw Error('timeout')
          },
        },
      },
    },
    reauthenticate: async () => {},
  }
  await assert.rejects(ledger(db, 'ledger.refund', input, service), /timeout/)
  await assert.rejects(ledger(db, 'ledger.refund', input, service), /review/)
  assert.equal(calls, 1)
  assert.equal(db.prepare('SELECT amount_cents FROM office_refund_reservations').get().amount_cents, 40000)
})
