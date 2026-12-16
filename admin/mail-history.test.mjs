import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { finishHistory, history, initHistory, startHistory } from './mail-history.mjs'

function database() {
  const db = new DatabaseSync(':memory:')
  db.exec(
    'CREATE TABLE office_documents(id INTEGER PRIMARY KEY); INSERT INTO office_documents VALUES(1); CREATE TABLE office_invoice_delivery(document_id INTEGER,recipient TEXT,state TEXT,created_at TEXT,sent_at TEXT,error TEXT)',
  )
  return db
}

test('history stores recipients, caches only matching Brevo events and never records links', async () => {
  const db = database()
  const id = startHistory(db, {
    documentId: 1,
    recipient: 'Bill@Example.test',
    cc: 'cc@example.test',
    bcc: 'owner@example.test',
    subject: 'Invoice',
    kind: 'invoice',
  })
  finishHistory(db, id, 'sent', '<message@example.test>')
  let called = 0
  const result = await history(db, 1, true, {
    key: 'fixture',
    fetch: async (url) => {
      called++
      assert.equal(url.searchParams.get('messageId'), '<message@example.test>')
      return new Response(
        JSON.stringify({
          events: [
            {
              messageId: '<message@example.test>',
              event: 'delivered',
              email: 'bill@example.test',
              date: '2026-12-15T10:00:00Z',
              link: 'https://private.example',
            },
            {
              messageId: '<message@example.test>',
              event: 'opened',
              email: 'wrong@example.test',
              date: '2026-12-15T10:01:00Z',
            },
            {
              messageId: '<another@example.test>',
              event: 'clicked',
              email: 'cc@example.test',
              date: '2026-12-15T10:02:00Z',
            },
          ],
        }),
        { status: 200 },
      )
    },
  })
  assert.equal(called, 1)
  assert.equal(result.warning, null)
  assert.deepEqual(result.history[0].events, [
    { email: 'bill@example.test', event: 'delivered', date: '2026-12-15T10:00:00.000Z' },
  ])
  assert.ok(!JSON.stringify(result).includes('private.example'))
})

test('history remains useful when Brevo is unavailable and includes legacy delivery once', async () => {
  const db = database()
  db.prepare('INSERT INTO office_invoice_delivery VALUES(?,?,?,?,?,?)').run(
    1,
    'old@example.test',
    'sent',
    '2026-12-01T00:00:00Z',
    '2026-12-01T00:01:00Z',
    '',
  )
  let result = await history(db, 1)
  assert.equal(result.history[0].id, 'legacy-1')
  const id = startHistory(db, {
    documentId: 1,
    recipient: 'new@example.test',
    subject: 'New',
    kind: 'invoice',
  })
  finishHistory(db, id, 'sent', '<new@example.test>')
  result = await history(db, 1, true, { key: '', fetch: async () => assert.fail('must not fetch') })
  assert.equal(result.history.length, 1)
  assert.match(result.warning, /not configured/)
})

test('history validates recipients and preserves unknown outcomes', () => {
  const db = database()
  assert.throws(
    () => startHistory(db, { documentId: 1, recipient: 'invalid', subject: 'x', kind: 'invoice' }),
    /valid recipient/,
  )
  const id = startHistory(db, { documentId: 1, recipient: 'to@example.test', subject: 'x', kind: 'test' })
  finishHistory(db, id, 'unknown')
  assert.equal(
    db.prepare('SELECT state FROM office_email_delivery_history WHERE id=?').get(id).state,
    'unknown',
  )
  initHistory(db)
})
