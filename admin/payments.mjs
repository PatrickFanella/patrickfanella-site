import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const blank = () => ({
  holder: '',
  bank: '',
  accountType: 'checking',
  routing: '',
  account: '',
  wireRouting: '',
  wireAccount: '',
  beneficiaryAddress: '',
  swiftBic: '',
  wireInstructions: '',
  link: '',
  instructions: '',
  defaults: {
    ach: true,
    wire: false,
    includeWire: false,
    check: true,
    online: false,
    stripe: false,
    notice: true,
    includeBank: false,
  },
})
const fail = (message, status = 400) => Object.assign(new Error(message), { status })

function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS office_payment_settings (
    version INTEGER PRIMARY KEY CHECK(version > 0), ciphertext BLOB NOT NULL, nonce BLOB NOT NULL,
    tag BLOB NOT NULL, created_at TEXT NOT NULL
  )`)
}
const usableKey = (key) => Buffer.isBuffer(key) && key.length === 32
function text(value, field, max) {
  const result = String(value ?? '').trim()
  if (result.length > max) throw fail(`${field} is too long.`)
  return result
}
function validRouting(value) {
  if (!/^\d{9}$/.test(value)) return false
  const d = [...value].map(Number)
  return (3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + d[2] + d[5] + d[8]) % 10 === 0
}
function redact(value) {
  return value ? (value.length <= 4 ? '••••' : '••••' + value.slice(-4)) : ''
}
function containsSensitive(textValue, settings) {
  return [settings.routing, settings.account, settings.wireRouting, settings.wireAccount]
    .filter(Boolean)
    .some((value) => textValue.includes(value))
}
function clean(input = {}, prior = blank()) {
  const routing = text(input.routing, 'Routing number', 9)
  const account = text(input.account, 'Account number', 17)
  const wireRouting = text(input.wireRouting, 'Wire routing number', 9)
  const wireAccount = text(input.wireAccount, 'Wire account number', 34)
  if (Boolean(routing) !== Boolean(account))
    throw fail('Enter both routing and account numbers, or leave both blank to keep the saved bank details.')
  if (routing && (!validRouting(routing) || /^0+$/.test(routing)))
    throw fail('Enter a valid nine-digit ACH routing number.')
  if (account && !/^\d{4,17}$/.test(account)) throw fail('Enter a 4–17 digit account number.')
  if (Boolean(wireRouting) !== Boolean(wireAccount))
    throw fail('Enter both wire numbers or leave both blank to keep the saved pair.')
  if (wireRouting && (!validRouting(wireRouting) || /^0+$/.test(wireRouting)))
    throw fail('Enter a valid nine-digit domestic wire routing number.')
  if (wireAccount && !/^[A-Za-z0-9-]{4,34}$/.test(wireAccount))
    throw fail('Enter a 4–34 character wire account number.')
  const accountType =
    input.accountType === 'savings'
      ? 'savings'
      : input.accountType === 'checking' || !input.accountType
        ? 'checking'
        : null
  if (!accountType) throw fail('Choose checking or savings.')
  const link = text(input.link, 'Payment link', 2048)
  if (link) {
    let url
    try {
      url = new URL(link)
    } catch {
      throw fail('Payment link must be a valid HTTPS address.')
    }
    if (
      !/^https:\/\//i.test(link) ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      /\s/.test(link)
    )
      throw fail('Payment link must be a valid HTTPS address.')
  }
  const defaults = { ...blank().defaults }
  for (const key of Object.keys(defaults))
    if (input.defaults?.[key] !== undefined) defaults[key] = input.defaults[key] === true
  const settings = {
    holder: text(input.holder, 'Account holder', 160),
    bank: text(input.bank, 'Bank name', 160),
    accountType,
    routing: routing || prior.routing || '',
    account: account || prior.account || '',
    wireRouting: wireRouting || prior.wireRouting || '',
    wireAccount: wireAccount || prior.wireAccount || '',
    beneficiaryAddress: text(input.beneficiaryAddress, 'Beneficiary address', 500),
    swiftBic: text(input.swiftBic, 'SWIFT/BIC', 11).toUpperCase(),
    wireInstructions: text(input.wireInstructions, 'Wire instructions', 1000),
    link,
    instructions: text(input.instructions, 'Payment instructions', 2000),
    defaults,
  }
  if ((settings.account || settings.wireAccount) && (!settings.holder || !settings.bank))
    throw fail('Account holder and bank name are required with bank details.')
  if (settings.swiftBic && !/^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(settings.swiftBic))
    throw fail('Enter an 8 or 11 character SWIFT/BIC code.')
  if (!defaults.ach && !defaults.wire && !defaults.check && !defaults.online && !defaults.stripe)
    throw fail('Choose at least one payment method.')
  if (defaults.online && defaults.stripe) throw fail('Choose either an external payment link or Stripe.')
  if (defaults.online && !settings.link) throw fail('Add a payment link before enabling online payments.')
  if (defaults.includeBank && (!defaults.ach || !settings.account))
    throw fail('Enable ACH and save bank details before including them on invoices.')
  if (defaults.includeWire && (!defaults.wire || !settings.wireRouting || !settings.wireAccount))
    throw fail(
      'Enable wire transfer and save its routing and account numbers before including them on invoices.',
    )
  for (const [name, value] of Object.entries({
    holder: settings.holder,
    bank: settings.bank,
    beneficiaryAddress: settings.beneficiaryAddress,
    swiftBic: settings.swiftBic,
    wireInstructions: settings.wireInstructions,
    link: settings.link,
    instructions: settings.instructions,
  }))
    if (containsSensitive(value, settings)) throw fail(`Do not put routing or account numbers in ${name}.`)
  return settings
}
export function seal(key, version, settings, purpose = 'office-payment-settings') {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
  cipher.setAAD(Buffer.from(`${purpose}:${version}`))
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(settings), 'utf8'), cipher.final()])
  return { ciphertext, nonce, tag: cipher.getAuthTag() }
}
export function open(key, row, purpose = 'office-payment-settings') {
  try {
    const nonce = Buffer.from(row.nonce)
    const tag = Buffer.from(row.tag)
    if (nonce.length !== 12 || tag.length !== 16) throw new Error('Invalid payment ciphertext')
    const cipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
    cipher.setAAD(Buffer.from(`${purpose}:${row.version}`))
    cipher.setAuthTag(tag)
    return JSON.parse(
      Buffer.concat([cipher.update(Buffer.from(row.ciphertext)), cipher.final()]).toString('utf8'),
    )
  } catch {
    throw fail('Saved payment settings could not be read.', 500)
  }
}
function masked(settings) {
  return {
    ...settings,
    routing: redact(settings.routing),
    account: redact(settings.account),
    wireRouting: redact(settings.wireRouting),
    wireAccount: redact(settings.wireAccount),
  }
}
function latest(db) {
  return db.prepare('SELECT * FROM office_payment_settings ORDER BY version DESC LIMIT 1').get()
}

export function getPaymentVersion(db, key, version, reveal = false) {
  migrate(db)
  if (!usableKey(key)) throw fail('Payment settings are unavailable.', 503)
  if (!Number.isSafeInteger(version) || version < 1) throw fail('Payment settings version is invalid.')
  const row = db.prepare('SELECT * FROM office_payment_settings WHERE version=?').get(version)
  if (!row) throw fail('Payment settings version was not found.', 404)
  const settings = open(key, row)
  return reveal ? settings : masked(settings)
}

export function payments(db, action, input = {}, key) {
  migrate(db)
  const row = latest(db),
    available = usableKey(key)
  const summary = () => ({
    available,
    configured: !!row,
    version: row?.version ?? 0,
    settings: row && available ? masked(open(key, row)) : blank(),
  })
  if (action === 'payments.get') return summary()
  if (!available) throw fail('Payment settings are unavailable.', 503)
  if (action === 'payments.reveal') return row ? { ...summary(), settings: open(key, row) } : summary()
  if (action !== 'payments.save') throw fail('Unknown payment action.', 404)
  const version = Number(input.version),
    actual = row?.version ?? 0
  if (!Number.isSafeInteger(version) || version !== actual)
    throw fail('Payment settings changed. Reload them before saving.', 409)
  const settings = clean(input.settings, row ? open(key, row) : blank())
  const next = actual + 1,
    encrypted = seal(key, next, settings)
  db.prepare(
    'INSERT INTO office_payment_settings(version,ciphertext,nonce,tag,created_at) VALUES(?,?,?,?,?)',
  ).run(next, encrypted.ciphertext, encrypted.nonce, encrypted.tag, new Date().toISOString())
  return { available: true, configured: true, version: next, settings: masked(settings) }
}
