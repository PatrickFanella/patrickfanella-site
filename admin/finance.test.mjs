import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { finance } from './finance.mjs'

function fixture() {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE office_clients(id INTEGER PRIMARY KEY,name TEXT);
    CREATE TABLE office_documents(id INTEGER PRIMARY KEY,type TEXT,status TEXT,client_id INTEGER,data TEXT,created_at TEXT,updated_at TEXT);
    CREATE TABLE office_payment_ledger(document_id INTEGER,kind TEXT,source TEXT,amount_cents INTEGER,fee_cents INTEGER,state TEXT,metadata TEXT,created_at TEXT);
    INSERT INTO office_clients VALUES(1,'Alpha'),(2,'Beta');
    INSERT INTO office_documents VALUES
    (1,'invoice','paid',1,'{"items":[{"description":"work","amount":1000}]}','2026-01-01','2026-01-15'),
    (2,'invoice','sent',1,'{"items":[{"description":"work","amount":1000}]}','2026-01-02','2026-02-01'),
    (3,'invoice','paid',2,'{"items":[{"description":"historic","amount":800}],"payments":[{"amount":500}]}','2025-12-01','2026-01-10'),
    (4,'invoice','draft',2,'{"items":[{"description":"draft","amount":999}]}','2026-01-01','2026-01-01'),
    (5,'invoice','sent',2,'{"items":[{"description":"partly manual","amount":200}],"payments":[{"amount":50}]}','2026-02-01','2026-02-01');
    INSERT INTO office_payment_ledger VALUES
    (1,'payment','stripe',100000,320,'succeeded','{"feeKnown":true}','2026-01-10'),
    (1,'refund','stripe',-10000,0,'succeeded','{}','2026-01-20'),
    (2,'payment','manual',25000,0,'succeeded','{}','2026-02-01'),
    (2,'payment','stripe',10000,0,'succeeded','{}','2026-02-02'),
    (2,'dispute','stripe',-5000,0,'succeeded','{}','2026-02-03'),
    (1,'dispute','stripe',-2000,0,'lost','{}','2026-01-22'),
    (1,'dispute','stripe',-1000,0,'won','{}','2026-01-23'),
    (2,'payment','stripe',5000,0,'pending','{"feeKnown":true}','2026-02-03');`)
  return db
}

test('financial summary tracks ledger revenue, reversals, fees, legacy payments and outstanding balances', () => {
  const result = finance(fixture(), 'finance.summary')
  assert.deepEqual(result.totals, {
    grossCents: 185000,
    reversalsCents: 17000,
    netCents: 168000,
    feesCents: 320,
    legacyCents: 50000,
    feePendingCount: 1,
    afterFeesCents: 167680,
    outstandingCents: 80000,
    invoiceCount: 4,
    legacyCount: 1,
  })
  assert.equal(result.periods[0].key, '2026-01')
  assert.equal(result.periods[1].key, '2026-02')
  assert.equal(result.incomeByClient[0].key, 'Alpha')
  assert.equal(result.incomeByClient[0].netCents, 118000)
  assert.equal(result.incomeByClient[1].key, 'Beta')
  assert.equal(result.incomeByClient[1].legacyCents, 50000)
  assert.equal(result.incomeByClient[1].outstandingCents, 15000)
  assert.equal(result.incomeByClient[1].invoiceCount, 2)
})

test('financial summary supports a month range and empty offices', () => {
  const result = finance(fixture(), 'finance.summary', { from: '2026-02', to: '2026-02' })
  assert.equal(result.totals.netCents, 30000)
  assert.equal(result.totals.outstandingCents, 80000)
  assert.equal(result.periods.length, 1)
  assert.equal(finance(new DatabaseSync(':memory:'), 'finance.summary').totals.netCents, 0)
  assert.throws(() => finance(new DatabaseSync(':memory:'), 'finance.nope'), /Unknown/)
})
