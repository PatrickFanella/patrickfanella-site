import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { assess, held, resolveRisk, riskSummary, sendAlerts } from './risk-store.mjs'

function fixture() {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE office_documents(id INTEGER,client_id INTEGER,data TEXT);
 INSERT INTO office_documents VALUES(1,2,'{"number":"INV-1"}');
 CREATE TABLE office_stripe_payments(id INTEGER,document_id INTEGER,state TEXT);
 INSERT INTO office_stripe_payments VALUES(3,1,'open')`)
  const emit = (type, id, fields = {}) =>
    assess(db, {
      type,
      id: 'evt_' + id,
      created: 100,
      data: {
        object: {
          id,
          currency: 'usd',
          amount: 10000,
          metadata: { office_payment_id: '3', invoice_id: '1' },
          ...fields,
        },
      },
    })
  return { db, emit }
}
test('duplicate charge events cannot inflate attempts, amount or alerts', async () => {
  const { db, emit } = fixture()
  const fail = (n) =>
    emit('charge.failed', 'ch_' + n, { payment_method_details: { card: { fingerprint: 'private' + n } } })
  fail(1)
  fail(1)
  fail(2)
  assert.equal(held(db, 1), false)
  assert.equal(fail(3), 1)
  assert.equal(held(db, 1), true)
  const state = riskSummary(db)
  assert.equal(state.failed, 3)
  assert.equal(state.open, 1)
  assert.equal(state.pending, 1)
  assert.doesNotMatch(JSON.stringify(state), /private/)
  await sendAlerts(db, async () => false, 'https://example.test')
  assert.equal(riskSummary(db).pending, 1)
  await sendAlerts(
    db,
    async ({ text }) => {
      assert.doesNotMatch(text, /private[0-9]|ch_3/)
      return true
    },
    'https://example.test',
  )
  assert.equal(riskSummary(db).pending, 0)
  const id = state.items[0].id
  assert.throws(() => resolveRisk(db, { id, note: '' }))
  resolveRisk(db, { id, note: 'Payment verified by telephone' })
  assert.equal(held(db, 1, true), false)
  assert.throws(() => resolveRisk(db, { id, note: 'overwrite' }))
})
test('high value, prepaid, ACH, disputes, and early warnings remain distinct from blocks', () => {
  const { db, emit } = fixture()
  for (let i = 0; i < 2; i++)
    emit('charge.succeeded', 'ch_1', {
      amount: 1000000,
      payment_method_details: { card: { funding: 'prepaid' } },
    })
  assert.equal(riskSummary(db).amount, 1000000)
  assert.equal(held(db, 1), false)
  assert.equal(held(db, 1, true), true)
  const bank = { payment_method_details: { us_bank_account: { fingerprint: 'secret' } } }
  emit('charge.succeeded', 'ch_2', bank)
  emit('charge.succeeded', 'ch_3', bank)
  emit('charge.failed', 'ch_4', { outcome: { type: 'blocked' } })
  emit('radar.early_fraud_warning.created', 'issfr_1')
  assert.equal(riskSummary(db).open, 4)
  emit('charge.dispute.closed', 'dp_1', { status: 'won' })
  emit('charge.dispute.created', 'dp_1', { status: 'needs_response' })
  assert.equal(riskSummary(db).disputes, 0)
  assert.equal(riskSummary(db).blocked, 1)
  assert.doesNotMatch(JSON.stringify(riskSummary(db)), /secret/)
})
test('five failures pause one invoice only; timeout restores checkout without clearing the flag', () => {
  const { db, emit } = fixture()
  for (let i = 1; i <= 5; i++) emit('charge.failed', 'ch_' + i)
  assert.ok(held(db, 1))
  assert.ok(!held(db, 2))
  db.exec('UPDATE office_risk SET pause_until=1')
  assert.ok(!held(db, 1))
  assert.ok(held(db, 1, true))
})
test('only the matching failed ACH charge reopens a posted payment', () => {
  const { db, emit } = fixture()
  db.exec(`ALTER TABLE office_documents ADD COLUMN status TEXT DEFAULT 'paid';
 ALTER TABLE office_documents ADD COLUMN updated_at TEXT;
 UPDATE office_stripe_payments SET state='paid';
 CREATE TABLE office_payment_ledger(document_id INTEGER,source TEXT,kind TEXT,state TEXT,reference TEXT,amount_cents INTEGER,metadata TEXT);
 INSERT INTO office_payment_ledger VALUES(1,'stripe','payment','succeeded','pi_1',10000,'{"charge":"ch_match"}')`)
  const bank = {
    payment_intent: 'pi_1',
    payment_method_details: { type: 'us_bank_account', us_bank_account: {} },
  }
  emit('charge.failed', 'ch_other', bank)
  assert.equal(db.prepare('SELECT status FROM office_documents').get().status, 'paid')
  emit('charge.failed', 'ch_match', bank)
  assert.equal(db.prepare('SELECT status FROM office_documents').get().status, 'sent')
  assert.equal(db.prepare('SELECT state FROM office_payment_ledger').get().state, 'failed')
  assert.equal(db.prepare('SELECT state FROM office_stripe_payments').get().state, 'failed')
})
