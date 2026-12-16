import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { challenge, grant, redeem, w9 } from './w9.mjs'

const key = () => randomBytes(32)
const pdf = (label = 'signed') => Buffer.from(`%PDF-1.4\n${label}`).toString('base64')
function setup() {
  const db = new DatabaseSync(':memory:')
  db.exec(
    "CREATE TABLE office_clients(id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT INTO office_clients VALUES(1,'Example')",
  )
  return db
}

test('encrypts completed and blank W-9 files and never exposes them from metadata', async () => {
  const db = setup(),
    secret = key()
  w9(db, 'w9.upload', { pdf: pdf(), signedDate: '2026-12-15' }, secret)
  w9(db, 'w9.upload', { pdf: pdf('blank'), blank: true }, secret)
  const state = w9(db, 'w9.info', {}, secret)
  assert.equal(state.version, 1)
  assert.equal(state.signedDate, '2026-12-15')
  assert.equal(state.blank, true)
  assert.equal(JSON.stringify(state).includes('%PDF-'), false)
  const row = db
    .prepare('SELECT quote(ciphertext) AS ciphertext FROM office_w9_documents WHERE version=1')
    .get()
  assert.doesNotMatch(row.ciphertext, /signed/)
  const response = w9(db, 'w9.download', {}, secret)
  assert.equal(await response.text(), '%PDF-1.4\nsigned')
  assert.throws(() => w9(db, 'w9.download', {}, key()), /could not be read/)
})

test('tracks contacts and secure recipient access with expiry, verification, limits, and revocation', async () => {
  const db = setup(),
    secret = key()
  w9(db, 'w9.upload', { pdf: pdf(), signedDate: '2026-12-15' }, secret)
  w9(db, 'w9.contact', { clientId: 1, email: 'Accounts@Example.Org' }, secret)
  assert.equal(w9(db, 'w9.info', {}, secret).contacts[1], 'accounts@example.org')
  const access = grant(db, 1, 'billing@example.org', 1)
  const sent = challenge(db, access.token)
  assert.equal(sent.recipient, 'billing@example.org')
  assert.equal(challenge(db, access.token), null)
  assert.throws(() => redeem(db, access.token, 'incorrect', secret), /verification code/)
  const response = redeem(db, access.token, sent.code, secret)
  assert.equal(response.headers.get('content-type'), 'application/pdf')
  assert.equal(await response.text(), '%PDF-1.4\nsigned')
  const again = challenge(db, access.token)
  await redeem(db, access.token, again.code, secret).text()
  const final = challenge(db, access.token)
  await redeem(db, access.token, final.code, secret).text()
  assert.equal(challenge(db, access.token), null)
  assert.equal(w9(db, 'w9.info', {}, secret).history[0].status, 'download limit reached')
  const revoke = grant(db, 1, 'billing@example.org', 1)
  w9(db, 'w9.revoke', { id: revoke.id }, secret)
  assert.equal(challenge(db, revoke.token), null)
})

test('revokes live grants when the signed W-9 changes and records external provision without a token', () => {
  const db = setup(),
    secret = key()
  w9(db, 'w9.upload', { pdf: pdf(), signedDate: '2026-12-15' }, secret)
  const access = grant(db, 1, 'billing@example.org', 1)
  w9(db, 'w9.upload', { pdf: pdf('new'), signedDate: '2027-01-01' }, secret)
  assert.equal(challenge(db, access.token), null)
  const state = w9(db, 'w9.external', { clientId: 1, recipient: 'ap@example.org' }, secret)
  assert.equal(state.version, 2)
  assert.equal(
    state.history.find((entry) => entry.recipient === 'ap@example.org').status,
    'provided externally',
  )
  assert.throws(() => grant(db, 99, 'x@example.com'), /Client not found/)
  assert.throws(() => w9(db, 'w9.upload', { pdf: 'not-pdf', signedDate: '2027-01-01' }, secret), /valid PDF/)
})

test('expired links, exhausted codes and stale versions cannot grant access', () => {
  const db = setup(),
    secret = key()
  w9(db, 'w9.upload', { pdf: pdf(), signedDate: '2026-11-04' }, secret)
  assert.throws(() => grant(db, 1, 'billing@example.org', 2), /changed/)
  const { token } = grant(db, 1, 'billing@example.org', 1)
  const { code } = challenge(db, token)
  for (let n = 0; n < 5; n++) assert.throws(() => redeem(db, token, 'incorrect', secret), /invalid/)
  assert.throws(() => redeem(db, token, code, secret), /invalid/)
  db.exec("UPDATE office_w9_grants SET expires_at='2001-01-01T00:00:00Z'")
  assert.equal(challenge(db, token), null)
  assert.throws(() => redeem(db, token, code, secret), /unavailable/)
})
