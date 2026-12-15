import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { TOTP, Secret } from 'otpauth'

const derive = (password, salt) =>
  promisify(scrypt)(password, salt, 64, {
    N: 131072,
    r: 8,
    p: 1,
    maxmem: 160 * 1024 * 1024,
  })

export async function credentials(password, secret) {
  if (password.length < 16 || password.length > 512 || !/^[A-Z2-7]{32}$/.test(secret))
    throw new Error('Use a 16–512 character password and a 32-character Base32 authenticator key.')
  const salt = randomBytes(16).toString('hex')
  return { salt, hash: (await derive(password, salt)).toString('hex'), secret }
}

export function authentication(db, { salt, hash, secret }) {
  const totp = new TOTP({ secret: Secret.fromBase32(secret) })
  db.exec('CREATE TABLE IF NOT EXISTS login (id INTEGER PRIMARY KEY, last_step INTEGER)')
  const consume = db.prepare(`INSERT INTO login VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET last_step=excluded.last_step WHERE last_step < excluded.last_step`)
  const sessions = new Map()
  let busy = false
  async function verify({ password, code }) {
    if (
      busy ||
      typeof password !== 'string' ||
      password.length > 512 ||
      typeof code !== 'string' ||
      !/^\d{6}$/.test(code)
    )
      return
    busy = true
    try {
      const key = await derive(password, salt)
      const timestamp = Date.now()
      const delta = totp.validate({ token: code, timestamp, window: 1 })
      if (!timingSafeEqual(key, Buffer.from(hash, 'hex')) || delta === null) return
      if (!consume.run(Math.floor(timestamp / 30000) + delta).changes) return
      return true
    } finally {
      busy = false
    }
  }
  return {
    verify,
    async login(input) {
      if (!(await verify(input))) return
      const timestamp = Date.now()
      const token = randomBytes(32).toString('hex')
      for (const [id, expiry] of sessions) if (expiry <= timestamp) sessions.delete(id)
      sessions.set(token, timestamp + 8 * 3600_000)
      return token
    },
    valid: (token) => sessions.get(token) > Date.now(),
    logout: (token) => sessions.delete(token),
  }
}
