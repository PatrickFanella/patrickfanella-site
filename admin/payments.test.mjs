import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { getPaymentVersion, payments } from './payments.mjs'
import { forRendering, paymentOptions } from './invoice-payments.mjs'

const secret = () => randomBytes(32)
const settings = {
  holder: 'Patrick Fanella',
  bank: 'Example Bank',
  accountType: 'checking',
  routing: '021000021',
  account: '123456789',
  link: 'https://pay.example.test/invoice',
  instructions: 'Please use the invoice number as your payment reference.',
  defaults: { ach: true, check: true, online: false, notice: true, includeBank: false },
}

test('defaults empty payment settings and encrypts versioned details', () => {
  const db = new DatabaseSync(':memory:'),
    key = secret()
  const empty = payments(db, 'payments.get', {}, key)
  assert.equal(empty.configured, false)
  assert.equal(empty.version, 0)
  assert.equal(empty.settings.defaults.includeBank, false)
  const saved = payments(db, 'payments.save', { version: 0, settings }, key)
  assert.equal(saved.version, 1)
  assert.equal(saved.settings.routing, '••••0021')
  assert.equal(saved.settings.account, '••••6789')
  const row = db.prepare('SELECT quote(ciphertext) AS value FROM office_payment_settings').get()
  assert.doesNotMatch(row.value, /021000021|123456789/)
  assert.equal(getPaymentVersion(db, key, 1, true).routing, settings.routing)
  assert.equal(getPaymentVersion(db, key, 1).account, '••••6789')
})

test('keeps blank saved bank values, retains immutable versions, and rejects bad writes', () => {
  const db = new DatabaseSync(':memory:'),
    key = secret()
  payments(db, 'payments.save', { version: 0, settings }, key)
  const changed = payments(
    db,
    'payments.save',
    { version: 1, settings: { ...settings, holder: 'Patrick F.', routing: '', account: '' } },
    key,
  )
  assert.equal(changed.version, 2)
  assert.equal(getPaymentVersion(db, key, 1, true).holder, 'Patrick Fanella')
  assert.equal(getPaymentVersion(db, key, 2, true).account, settings.account)
  assert.throws(
    () => payments(db, 'payments.save', { version: 1, settings }, key),
    (error) => error.status === 409,
  )
  assert.throws(
    () => payments(db, 'payments.save', { version: 2, settings: { ...settings, routing: '123456789' } }, key),
    /valid nine-digit/,
  )
  assert.throws(
    () => payments(db, 'payments.save', { version: 2, settings: { ...settings, account: '' } }, key),
    /both routing/,
  )
  assert.throws(
    () =>
      payments(
        db,
        'payments.save',
        { version: 2, settings: { ...settings, link: 'http://pay.example.test' } },
        key,
      ),
    /HTTPS/,
  )
  assert.throws(
    () =>
      payments(
        db,
        'payments.save',
        { version: 2, settings: { ...settings, instructions: `Pay ${settings.routing}` } },
        key,
      ),
    /Do not put/,
  )
  assert.throws(
    () => payments(db, 'payments.save', { version: 2, settings: { ...settings, holder: '' } }, key),
    /holder and bank/,
  )
  assert.throws(
    () =>
      payments(
        db,
        'payments.save',
        { version: 2, settings: { ...settings, defaults: { ach: false, check: false, online: false } } },
        key,
      ),
    /at least one/,
  )
  assert.throws(
    () =>
      payments(
        db,
        'payments.save',
        { version: 2, settings: { ...settings, defaults: { ...settings.defaults, online: true }, link: '' } },
        key,
      ),
    /payment link/,
  )
  assert.throws(
    () =>
      payments(
        db,
        'payments.save',
        {
          version: 2,
          settings: { ...settings, defaults: { ...settings.defaults, ach: false, includeBank: true } },
        },
        key,
      ),
    /Enable ACH/,
  )
  assert.throws(
    () =>
      payments(
        db,
        'payments.save',
        { version: 2, settings: { ...settings, bank: `Bank ${settings.account}` } },
        key,
      ),
    /Do not put/,
  )
  assert.throws(
    () => getPaymentVersion(db, key, 9),
    (error) => error.status === 404,
  )
})

test('does not expose encrypted settings without an exact key', () => {
  const db = new DatabaseSync(':memory:'),
    key = secret()
  payments(db, 'payments.save', { version: 0, settings }, key)
  const unavailable = payments(db, 'payments.get', {}, undefined)
  assert.equal(unavailable.available, false)
  assert.equal(unavailable.settings.account, '')
  assert.throws(
    () => payments(db, 'payments.reveal', {}, Buffer.alloc(31)),
    (error) => error.status === 503,
  )
})

test('rejects wrong keys, damaged ciphertext and swapping versions', () => {
  const db = new DatabaseSync(':memory:')
  const key = secret()
  payments(db, 'payments.save', { version: 0, settings }, key)
  assert.throws(() => getPaymentVersion(db, secret(), 1, true), /could not be read/)
  db.exec('UPDATE office_payment_settings SET version=2')
  assert.throws(() => getPaymentVersion(db, key, 2, true), /could not be read/)
  db.exec('UPDATE office_payment_settings SET version=1, ciphertext=zeroblob(length(ciphertext))')
  assert.throws(() => getPaymentVersion(db, key, 1, true), /could not be read/)
})

test('encrypts wire details and only includes them when an invoice elects disclosure', () => {
  const db = new DatabaseSync(':memory:'),
    key = secret()
  const wire = {
    ...settings,
    wireRouting: '021000021',
    wireAccount: '987654321',
    beneficiaryAddress: '1 Example Plaza\nExample City, NY 10001',
    swiftBic: 'BOFAUS3N',
    wireInstructions: 'Use the invoice number as the wire reference.',
    defaults: { ...settings.defaults, wire: true, includeWire: false },
  }
  payments(db, 'payments.save', { version: 0, settings: wire }, key)
  const row = db.prepare('SELECT quote(ciphertext) AS value FROM office_payment_settings').get()
  assert.doesNotMatch(row.value, /987654321|BOFAUS3N/)
  assert.equal(payments(db, 'payments.get', {}, key).settings.wireAccount, '••••4321')
  const withoutNumbers = forRendering(db, key, {
    type: 'invoice',
    payment: { version: 1, wire: true, includeWire: false, notice: false },
  })
  assert.match(withoutNumbers.paymentInstructions.join('\n'), /contact me separately/)
  const disclosed = forRendering(
    db,
    key,
    { type: 'invoice', payment: { version: 1, wire: true, includeWire: true, notice: false } },
    true,
  )
  assert.match(disclosed.paymentInstructions.join('\n'), /987654321/)
  assert.match(disclosed.paymentInstructions.join('\n'), /BOFAUS3N/)
  assert.throws(
    () => paymentOptions({ version: 1, online: true, stripe: true }),
    /either a payment link or Stripe Checkout/,
  )
})
