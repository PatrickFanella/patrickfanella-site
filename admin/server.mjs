import { createServer } from 'node:http'
import { readFileSync, mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { authentication } from './auth.mjs'
import { contact } from './contact.mjs'
import { documents } from './documents.mjs'
import { payments } from './payments.mjs'
import { stripeConnection } from './stripe-connection.mjs'
import { checkoutPage } from './checkout-page.mjs'
import { projects } from './projects.mjs'

const files = new Map()
for (const name of [
  'index.html',
  'office.css',
  'office.js',
  'stripe.js',
  'documents.js',
  'payments.js',
  'contact.js',
  'projects.js',
]) {
  files.set('/admin/' + name, new URL('./public/' + name, import.meta.url))
}
for (const [name, font] of [
  ['body', 'hanken-grotesk'],
  ['display', 'big-shoulders-display'],
  ['mono', 'martian-mono'],
]) {
  files.set(
    '/admin/' + name + '.woff2',
    new URL(
      `../node_modules/@fontsource-variable/${font}/files/${font}-latin-wght-normal.woff2`,
      import.meta.url,
    ),
  )
}
const types = { html: 'text/html', css: 'text/css', js: 'text/javascript', woff2: 'font/woff2' }
const cookie = (token) =>
  `__Host-office=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${token ? 28800 : 0}`
const fail = (status, message) => {
  throw Object.assign(new Error(message), { status })
}

async function rawBody(req, limit) {
  let length = 0
  const chunks = []
  for await (const chunk of req) {
    length += chunk.length
    if (length > limit) fail(413, 'Request too large.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
async function readJson(req, limit) {
  const raw = await rawBody(req, limit)
  try {
    const data = JSON.parse(raw.toString())
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch {
    /* invalid JSON */
  }
  fail(400, 'Expected a JSON object.')
}

export function office(
  db,
  credentials,
  origin,
  paymentKey,
  connection = stripeConnection(db, paymentKey, origin),
) {
  const auth = authentication(db, credentials)
  const attempts = new Map()
  function limit(key, max) {
    const now = Date.now()
    for (const [id, entry] of attempts) if (entry.until <= now) attempts.delete(id)
    if (!attempts.has(key)) attempts.set(key, { count: 0, until: now + 600000 })
    if (++attempts.get(key).count > max) fail(429, 'Too many attempts. Try again in ten minutes.')
  }
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('X-Robots-Tag', 'noindex, nofollow')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-src 'self' blob:",
    )
    const json = (data, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    try {
      const path = req.url.split('?')[0]
      if (req.method === 'GET' && path === '/admin') return res.writeHead(302, { Location: '/admin/' }).end()
      const file = files.get(path === '/admin/' ? '/admin/index.html' : path)
      if (req.method === 'GET' && file) {
        res.setHeader('Content-Type', types[file.pathname.split('.').pop()])
        return res.end(readFileSync(file))
      }
      const stripe = connection.service
      if (path === '/pay/received' && req.method === 'GET') return checkoutPage(res, null, true)
      if (path === '/pay/webhook' && req.method === 'POST') {
        if (!stripe) fail(404, 'Checkout unavailable.')
        const raw = await rawBody(req, 512 * 1024)
        await stripe.webhook(raw, req.headers['stripe-signature'])
        return json({ received: true })
      }
      const payment = path.match(/^\/pay\/([A-Za-z0-9_-]{32,128})$/)
      if (payment) {
        const id = payment[1]
        if (req.method === 'GET') return checkoutPage(res, stripe?.describe(id))
        if (req.method === 'POST' && stripe) {
          if (req.headers.origin !== origin) fail(403, 'Use the invoice link.')
          if (!stripe.describe(id)) fail(409, 'Checkout unavailable or already in progress.')
          limit('pay-' + id, 30)
          const location = await stripe.checkout(id)
          if (new URL(location).origin !== 'https://checkout.stripe.com') fail(400, 'Checkout unavailable.')
          return res.writeHead(303, { Location: location }).end()
        }
      }
      const inquiry = path === '/contact/inquiry'
      if (req.method !== 'POST' || (!inquiry && path !== '/admin/api')) fail(404, 'Page not found.')
      if (req.headers.origin !== origin || req.headers['content-type']?.split(';')[0] !== 'application/json')
        fail(403, 'This request must come from the site.')
      const token = req.headers.cookie?.match(/(?:^|;\s*)__Host-office=([a-f0-9]{64})(?:;|$)/)?.[1]
      const active = auth.valid(token)
      const ip = req.headers['x-office-client'] || req.socket.remoteAddress
      if (inquiry) {
        limit('inbox', 100)
        limit('contact-' + ip, 8)
        await contact(db, 'contact.submit', await readJson(req, 65536))
        return json({ accepted: true })
      }
      const { action, input = {} } = await readJson(req, active ? 17 * 1024 * 1024 : 4096)
      if (typeof action !== 'string' || !input || typeof input !== 'object' || Array.isArray(input))
        fail(400, 'Invalid request.')
      if (action === 'session') return json({ active })
      if (action === 'login') {
        limit('login', 40)
        limit('login-' + ip, 8)
        const id = await auth.login(input)
        if (!id) fail(401, 'Check your password and use a fresh authenticator code.')
        res.setHeader('Set-Cookie', cookie(id))
        return json({ active: true })
      }
      if (!active) fail(401, 'Please sign in again.')
      if (action === 'logout') {
        auth.logout(token)
        res.setHeader('Set-Cookie', cookie(''))
        return json({ active: false })
      }
      if (action === 'contact.submit' || action === 'contact.importLegacy') fail(404, 'Unknown action.')
      async function reauthenticate() {
        limit('login', 40)
        limit('login-' + ip, 8)
        if (!(await auth.verify(input)) || !auth.valid(token))
          fail(
            403,
            'Enter your password and a fresh authenticator code. Wait for the next code if you just signed in.',
          )
      }
      if (action === 'stripe.info') return json(connection.info())
      if (action === 'stripe.connect') {
        await reauthenticate()
        return json(await connection.connect(input.apiKey))
      }
      if (action === 'payments.save' || action === 'payments.reveal') await reauthenticate()
      if (action === 'payments.save' && input.settings?.defaults?.stripe && !stripe)
        fail(400, 'Connect Stripe before enabling checkout.')
      if (['payments.get', 'payments.save', 'payments.reveal'].includes(action))
        return json({ ...payments(db, action, input, paymentKey), stripeReady: !!stripe })
      const handler = new Map([
        ['contact', contact],
        ['docs', documents],
        ['projects', projects],
      ]).get(action.split('.')[0])
      if (!handler) fail(404, 'Unknown action.')
      const result = await handler(
        db,
        action,
        input,
        handler === documents ? { paymentKey, reauthenticate, stripe } : undefined,
      )
      if (!(result instanceof Response)) return json(result)
      const bytes = Buffer.from(await result.arrayBuffer())
      res.writeHead(result.status, Object.fromEntries(result.headers))
      res.end(bytes)
    } catch (error) {
      if (res.headersSent) return res.destroy()
      if ([400, 401, 403, 404, 409, 413, 422, 429].includes(error.status))
        return json({ error: error.message }, error.status)
      console.error('Office request failed', error.name, error.code)
      json({ error: 'Could not complete that request. Check the office service.' }, 500)
    }
  })
}

if (import.meta.main) {
  process.umask(0o077)
  const { ADMIN_DATA: dir, ADMIN_ORIGIN: origin, ADMIN_CREDENTIALS: file } = process.env
  if (
    !isAbsolute(dir) ||
    !isAbsolute(file) ||
    new URL(origin).origin !== origin ||
    !origin.startsWith('https://')
  )
    throw new Error('Set absolute private data and credential paths and the HTTPS site origin.')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'office.sqlite'))
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000')
  const keyFile = process.env.ADMIN_PAYMENT_KEY_FILE
  const key = keyFile ? readFileSync(keyFile) : undefined
  if (key && key.length !== 32) throw new Error('The payment key must contain 32 random bytes.')
  office(db, JSON.parse(readFileSync(file, 'utf8')), origin, key).listen(
    8787,
    process.env.ADMIN_BIND || '127.0.0.1',
  )
}
