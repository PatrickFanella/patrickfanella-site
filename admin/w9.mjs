import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto'

const DAY = 24 * 60 * 60 * 1000
const now = () => new Date().toISOString()
const fail = (message, status = 400) => Object.assign(new Error(message), { status })
const email = (value, field = 'Email') => {
  const result = String(value ?? '')
    .trim()
    .toLowerCase()
  if (
    typeof value !== 'string' ||
    result.length > 254 ||
    !/^[^\s,;<>@]+@[^\s,;<>@]+\.[^\s,;<>@]+$/.test(result)
  )
    throw fail(`Enter a valid ${field}.`)
  return result
}
const clientId = (value) => {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id < 1) throw fail('Choose a client.')
  return id
}
const hash = (value) => createHash('sha256').update(String(value)).digest('hex')
const derivedKey = (key) => {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw fail('W-9 encryption is unavailable.', 500)
  return createHmac('sha256', key).update('office-w9-encryption-v1').digest()
}
const safeEqual = (left, right) => {
  const a = Buffer.from(String(left)),
    b = Buffer.from(String(right))
  return a.length === b.length && timingSafeEqual(a, b)
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS office_w9_documents (
      version INTEGER PRIMARY KEY CHECK(version > 0), blank INTEGER NOT NULL CHECK(blank IN (0,1)),
      signed_date TEXT NOT NULL DEFAULT '', ciphertext BLOB NOT NULL, nonce BLOB NOT NULL, tag BLOB NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS office_w9_contacts (
      client_id INTEGER PRIMARY KEY REFERENCES office_clients(id) ON DELETE CASCADE,
      email TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS office_w9_grants (
      id TEXT PRIMARY KEY, client_id INTEGER NOT NULL REFERENCES office_clients(id) ON DELETE CASCADE,
      recipient TEXT NOT NULL, version INTEGER NOT NULL REFERENCES office_w9_documents(version), token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL, downloads INTEGER NOT NULL DEFAULT 0,
      last_download_at TEXT, revoked_at TEXT, external_at TEXT
    );
    CREATE INDEX IF NOT EXISTS office_w9_grants_client ON office_w9_grants(client_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS office_w9_challenges (
      grant_id TEXT PRIMARY KEY REFERENCES office_w9_grants(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL, expires_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sent_at TEXT NOT NULL
    );
  `)
}

function assertClient(db, id) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='office_clients'").get())
    throw fail('Clients are unavailable.', 409)
  if (!db.prepare('SELECT 1 FROM office_clients WHERE id=?').get(id)) throw fail('Client not found.', 404)
}
function seal(key, version, pdf) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', derivedKey(key), nonce, { authTagLength: 16 })
  cipher.setAAD(Buffer.from(`office-w9:${version}`))
  const ciphertext = Buffer.concat([cipher.update(pdf), cipher.final()])
  return { ciphertext, nonce, tag: cipher.getAuthTag() }
}
function open(key, row) {
  try {
    const nonce = Buffer.from(row.nonce),
      tag = Buffer.from(row.tag)
    if (nonce.length !== 12 || tag.length !== 16) throw new Error('bad ciphertext')
    const cipher = createDecipheriv('aes-256-gcm', derivedKey(key), nonce, { authTagLength: 16 })
    cipher.setAAD(Buffer.from(`office-w9:${row.version}`))
    cipher.setAuthTag(tag)
    return Buffer.concat([cipher.update(Buffer.from(row.ciphertext)), cipher.final()])
  } catch {
    throw fail('Saved W-9 could not be read.', 500)
  }
}
function pdfResponse(pdf, name) {
  return new Response(pdf, {
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="${name}"`,
      'cache-control': 'no-store',
    },
  })
}
function current(db, blank) {
  return db
    .prepare('SELECT * FROM office_w9_documents WHERE blank=? ORDER BY version DESC LIMIT 1')
    .get(blank ? 1 : 0)
}
function history(db) {
  return db
    .prepare(
      `SELECT id,client_id AS clientId,recipient,version,created_at AS created,expires_at AS expires,downloads,last_download_at AS lastDownload,revoked_at AS revoked,external_at AS external
    FROM office_w9_grants ORDER BY created_at DESC`,
    )
    .all()
    .map((row) => ({
      ...row,
      status: row.revoked
        ? 'revoked'
        : row.external
          ? 'provided externally'
          : new Date(row.expires).getTime() <= Date.now()
            ? 'expired'
            : row.downloads >= 3
              ? 'download limit reached'
              : 'active',
    }))
}
function info(db) {
  const signed = current(db, false),
    blank = current(db, true)
  return {
    version: signed?.version ?? 0,
    signedDate: signed?.signed_date ?? '',
    blank: Boolean(blank),
    history: history(db),
    contacts: Object.fromEntries(
      db
        .prepare('SELECT client_id,email FROM office_w9_contacts')
        .all()
        .map((row) => [row.client_id, row.email]),
    ),
  }
}

export function grant(db, rawClient, rawRecipient, requestedVersion) {
  migrate(db)
  const id = clientId(rawClient),
    recipient = email(rawRecipient, 'recipient')
  assertClient(db, id)
  const version = Number(current(db, false)?.version)
  if (Number(requestedVersion) !== version)
    throw fail('The W-9 changed. Review the current version before sending.', 409)
  if (
    !Number.isSafeInteger(version) ||
    !db.prepare('SELECT 1 FROM office_w9_documents WHERE version=? AND blank=0').get(version)
  )
    throw fail('Completed W-9 not found.', 404)
  const token = randomBytes(32).toString('base64url'),
    grantId = randomBytes(18).toString('base64url'),
    stamp = now()
  db.prepare(
    'INSERT INTO office_w9_grants(id,client_id,recipient,version,token_hash,created_at,expires_at) VALUES(?,?,?,?,?,?,?)',
  ).run(grantId, id, recipient, version, hash(token), stamp, new Date(Date.now() + 7 * DAY).toISOString())
  return { id: grantId, token }
}

export function challenge(db, token) {
  migrate(db)
  const row = db.prepare('SELECT * FROM office_w9_grants WHERE token_hash=?').get(hash(token))
  if (
    !row ||
    row.revoked_at ||
    row.external_at ||
    row.downloads >= 3 ||
    new Date(row.expires_at).getTime() <= Date.now()
  )
    return null
  const existing = db.prepare('SELECT * FROM office_w9_challenges WHERE grant_id=?').get(row.id)
  if (existing && new Date(existing.sent_at).getTime() > Date.now() - 60_000) return null
  const code = String(randomInt(1_000_000)).padStart(6, '0')
  db.prepare(
    `INSERT INTO office_w9_challenges(grant_id,code_hash,expires_at,attempts,sent_at) VALUES(?,?,?,?,?)
    ON CONFLICT(grant_id) DO UPDATE SET code_hash=excluded.code_hash,expires_at=excluded.expires_at,attempts=0,sent_at=excluded.sent_at`,
  ).run(row.id, hash(`${token}:${code}`), new Date(Date.now() + 10 * 60_000).toISOString(), 0, now())
  return { recipient: row.recipient, code }
}

export function redeem(db, token, code, key) {
  migrate(db)
  const row = db.prepare('SELECT * FROM office_w9_grants WHERE token_hash=?').get(hash(token))
  if (
    !row ||
    row.revoked_at ||
    row.external_at ||
    row.downloads >= 3 ||
    new Date(row.expires_at).getTime() <= Date.now()
  )
    throw fail('This W-9 link is unavailable.', 404)
  const challengeRow = db.prepare('SELECT * FROM office_w9_challenges WHERE grant_id=?').get(row.id)
  if (
    !challengeRow ||
    challengeRow.attempts >= 5 ||
    new Date(challengeRow.expires_at).getTime() <= Date.now() ||
    !safeEqual(challengeRow.code_hash, hash(`${token}:${String(code)}`))
  ) {
    if (challengeRow)
      db.prepare('UPDATE office_w9_challenges SET attempts=attempts+1 WHERE grant_id=?').run(row.id)
    throw fail('The verification code is invalid or expired.', 403)
  }
  const updated = db
    .prepare(
      'UPDATE office_w9_grants SET downloads=downloads+1,last_download_at=? WHERE id=? AND downloads<3',
    )
    .run(now(), row.id)
  if (!updated.changes) throw fail('This W-9 link is unavailable.', 404)
  db.prepare('DELETE FROM office_w9_challenges WHERE grant_id=?').run(row.id)
  const document = db
    .prepare('SELECT * FROM office_w9_documents WHERE version=? AND blank=0')
    .get(row.version)
  if (!document) throw fail('This W-9 version is unavailable.', 404)
  return pdfResponse(open(key, document), 'patrick-fanella-w9.pdf')
}

export function w9(db, action, input = {}, key) {
  migrate(db)
  if (action === 'w9.info') return info(db)
  if (action === 'w9.upload') {
    const blank = input.blank === true,
      encoded = String(input.pdf ?? '')
    if (!encoded || encoded.length > 14 * 1024 * 1024) throw fail('Upload a PDF smaller than 10 MB.')
    let pdf
    try {
      pdf = Buffer.from(encoded, 'base64')
    } catch {
      throw fail('Upload a valid PDF.')
    }
    if (pdf.length < 5 || pdf.length > 10 * 1024 * 1024 || !pdf.subarray(0, 5).equals(Buffer.from('%PDF-')))
      throw fail('Upload a valid PDF smaller than 10 MB.')
    const latest = db
      .prepare('SELECT COALESCE(MAX(version),0) AS version FROM office_w9_documents')
      .get().version
    const version = latest + 1,
      encrypted = seal(key, version, pdf),
      signedDate = blank ? '' : String(input.signedDate ?? '').trim()
    if (
      !blank &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(signedDate) ||
        !Number.isFinite(Date.parse(signedDate)) ||
        new Date(signedDate).toISOString().slice(0, 10) !== signedDate)
    )
      throw fail('Enter the W-9 signature date.')
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(
        'INSERT INTO office_w9_documents(version,blank,signed_date,ciphertext,nonce,tag,created_at) VALUES(?,?,?,?,?,?,?)',
      ).run(version, blank ? 1 : 0, signedDate, encrypted.ciphertext, encrypted.nonce, encrypted.tag, now())
      if (!blank)
        db.prepare(
          'UPDATE office_w9_grants SET revoked_at=? WHERE revoked_at IS NULL AND external_at IS NULL',
        ).run(now())
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return info(db)
  }
  if (action === 'w9.download') {
    const row = current(db, input.blank === true)
    if (!row) throw fail(input.blank ? 'Blank W-9 not found.' : 'Completed W-9 not found.', 404)
    return pdfResponse(open(key, row), input.blank ? 'fw9.pdf' : 'patrick-fanella-w9.pdf')
  }
  if (action === 'w9.contact') {
    const id = clientId(input.clientId)
    assertClient(db, id)
    db.prepare(
      `INSERT INTO office_w9_contacts(client_id,email,updated_at) VALUES(?,?,?) ON CONFLICT(client_id) DO UPDATE SET email=excluded.email,updated_at=excluded.updated_at`,
    ).run(id, email(input.email, 'accounts payable email'), now())
    return info(db)
  }
  if (action === 'w9.external') {
    const id = clientId(input.clientId)
    assertClient(db, id)
    const recipient = email(input.recipient, 'recipient'),
      signed = current(db, false)
    if (!signed) throw fail('Completed W-9 not found.', 404)
    const stamp = now(),
      grantId = randomBytes(18).toString('base64url')
    db.prepare(
      'INSERT INTO office_w9_grants(id,client_id,recipient,version,token_hash,created_at,expires_at,external_at) VALUES(?,?,?,?,?,?,?,?)',
    ).run(grantId, id, recipient, signed.version, hash(randomBytes(32)), stamp, stamp, stamp)
    return info(db)
  }
  if (action === 'w9.revoke') {
    const changed = db
      .prepare('UPDATE office_w9_grants SET revoked_at=? WHERE id=? AND revoked_at IS NULL')
      .run(now(), String(input.id ?? ''))
    if (!changed.changes) throw fail('W-9 access record not found.', 404)
    return info(db)
  }
  throw fail('Unknown W-9 action.', 404)
}
