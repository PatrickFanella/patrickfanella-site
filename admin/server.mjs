import { w9, grant, challenge, redeem } from './w9.mjs'
import { billing } from './billing.mjs'
import { time } from './time.mjs'
import { finance } from './finance.mjs'
import { delivery } from './delivery.mjs'
import { randomUUID } from 'node:crypto'
import { initializeRisk, assess, flag, sendAlerts, riskSummary, resolveRisk } from './risk-store.mjs'
import { riskClients } from './risk-clients.mjs'
import { createServer } from 'node:http'
import { readFileSync, mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { authentication } from './auth.mjs'
import { ledger } from './ledger.mjs'
import { terminal } from './terminal.mjs'
import { portal, publicPortal, sendReminders } from './portal.mjs'
import { contact, sendMail } from './contact.mjs'
import { documents } from './documents.mjs'
import { payments } from './payments.mjs'
import { stripeConnection } from './stripe-connection.mjs'
import { checkoutPage } from './checkout-page.mjs'
import { projects } from './projects.mjs'

const files = new Map()
for (const name of [
  'index.html',
  'receipt.html',
  'receipt.js',
  'office.css',
  'payment.css',
  'brand-icon.png',
  'brand-navy.png',
  'brand-light.png',
  'office.js',
  'w9.js',
  'w9-access.js',
  'billing.js',
  'finance.js',
  'risk.js',
  'risk-clients.js',
  'stripe.js',
  'embedded.js',
  'portal.js',
  'transactions.js',
  'terminal.js',
  'documents.js',
  'composer.js',
  'payments.js',
  'contact.js',
  'projects.js',
]) {
  files.set('/admin/' + name, new URL('./public/' + name, import.meta.url))
}
files.set('/pay/w9', new URL('./public/w9-access.html', import.meta.url))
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
const types = {
  png: 'image/png',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  woff2: 'font/woff2',
}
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

async function expirePaused(db, stripe, id) {
  const session = db
    .prepare("SELECT session_id FROM office_stripe_payments WHERE document_id=? AND state='open'")
    .get(id)?.session_id
  if (!session) return
  try {
    await stripe.client.checkout.sessions.expire(session)
  } catch {
    flag(db, {
      kind: 'Check active Checkout session',
      reference: session,
      documentId: id,
      detail:
        'New starts are paused. Verify the existing session in Stripe because expiration could not be confirmed.',
    })
  }
}

export function office(
  db,
  credentials,
  origin,
  paymentKey,
  connection = stripeConnection(db, paymentKey, origin),
  testDb = new DatabaseSync(':memory:'),
  testConnection = stripeConnection(testDb, paymentKey, origin, undefined, true),
) {
  const initialized = Promise.all([documents(db, 'docs.clients'), documents(testDb, 'docs.clients')])
  initializeRisk(db)
  initializeRisk(testDb)
  const auth = authentication(db, credentials)
  const attempts = new Map()
  function limit(key, max) {
    const now = Date.now()
    for (const [id, entry] of attempts) if (entry.until <= now) attempts.delete(id)
    if (!attempts.has(key)) attempts.set(key, { count: 0, until: now + 600000 })
    if (++attempts.get(key).count > max) fail(429, 'Too many attempts. Try again in ten minutes.')
  }
  const server = createServer(async (req, res) => {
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
      await initialized
      const path = req.url.split('?')[0]
      if (req.method === 'GET' && path === '/admin') return res.writeHead(302, { Location: '/admin/' }).end()
      const file = files.get(path === '/admin/' ? '/admin/index.html' : path)
      if (req.method === 'GET' && file) {
        res.setHeader('Content-Type', types[file.pathname.split('.').pop()])
        return res.end(readFileSync(file))
      }
      const respond = async (result) => {
        const bytes = Buffer.from(await result.arrayBuffer())
        res.writeHead(result.status, Object.fromEntries(result.headers))
        res.end(bytes)
      }
      const ip = req.headers['x-office-client'] || req.socket.remoteAddress
      if (path === '/pay/w9' && req.method === 'POST') {
        if (
          req.headers.origin !== origin ||
          req.headers['content-type']?.split(';')[0] !== 'application/json'
        )
          fail(403, 'Open the original document link.')
        limit('w9-' + ip, 30)
        const { token, code } = await readJson(req, 1024)
        if (typeof token !== 'string' || !token) fail(400, 'Open the original document link.')
        if (code !== undefined) {
          if (typeof code !== 'string' || !code) fail(400, 'Enter the verification code.')
          return await respond(redeem(db, token, code, paymentKey))
        }
        limit('w9-code-' + ip, 10)
        const pending = challenge(db, token)
        if (!pending) fail(400, 'Link unavailable. Wait a minute before requesting another code.')
        const sent = await sendMail({
          recipient: pending.recipient,
          subject: 'Your W-9 verification code',
          text:
            'Your code for Patrick Fanella’s Form W-9 is ' +
            pending.code +
            '. It expires in 10 minutes. If you did not request this, ignore this message. Never share this code.',
        })
        if (!sent) fail(503, 'Code delivery failed. Wait a minute and try again.')
        return json({ sent: true })
      }
      if (req.method === 'GET' && path.startsWith('/pay/portal/')) {
        limit('portal-' + ip, 100)
        if (path.endsWith('.pdf')) limit('portal-pdf-' + ip, 20)
        return await respond(await publicPortal(db, path, { stripe: connection.service, origin, paymentKey }))
      }
      const sandbox = path.startsWith('/pay/test/')
      const stripe = (sandbox ? testConnection : connection).service
      const payPath = sandbox ? path.replace('/pay/test/', '/pay/') : path
      if (payPath === '/pay/received' && req.method === 'GET')
        return checkoutPage(res, null, true, { sandbox })
      if (payPath === '/pay/webhook' && req.method === 'POST') {
        if (!stripe) fail(404, 'Checkout unavailable.')
        const raw = await rawBody(req, 512 * 1024)
        const storage = sandbox ? testDb : db
        let pause
        await stripe.webhook(raw, req.headers['stripe-signature'], (event) => {
          if (event.livemode === !sandbox) pause = assess(storage, event)
        })
        if (pause) await expirePaused(storage, stripe, pause)
        return json({ received: true })
      }
      const payment = payPath.match(/^\/pay\/([A-Za-z0-9_-]{32,128})$/)
      if (payment) {
        const id = payment[1]
        if (req.method === 'GET')
          return checkoutPage(res, stripe?.describe(id), false, { sandbox, embedded: stripe?.embedded })
        if (req.method === 'POST' && stripe) {
          if (req.headers.origin !== origin) fail(403, 'Use the invoice link.')
          if (!stripe.describe(id)) fail(409, 'Checkout unavailable or already in progress.')
          limit('pay-' + id, 30)
          if (stripe.embedded && req.headers['content-type'] !== 'application/json')
            fail(400, 'Enable JavaScript for secure checkout.')
          const location = await stripe.checkout(id)
          if (typeof location === 'object') return json(location)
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
      const test = input.sandbox === true
      if (test && !['terminal', 'ledger', 'stripe'].includes(action.split('.')[0]) && action !== 'docs.list')
        fail(400, 'Unavailable in test mode.')
      const storage = test ? testDb : db,
        selected = test ? testConnection : connection
      const provider = selected.service
      if (action.startsWith('w9.')) {
        if (action !== 'w9.info') await reauthenticate()
        if (action === 'w9.send') {
          limit('w9-send', 12)
          const access = grant(db, input.clientId, input.recipient, input.version)
          const sent = await sendMail({
            recipient: input.recipient.trim(),
            subject: 'Patrick Fanella • Form W-9',
            text: [
              'Here is my completed Form W-9 for your records.',
              origin + '/pay/w9#' + access.token,
              'Use this link to request a verification code at this address. Access expires after seven days or three downloads. Please keep this link private.',
              'Thank you,\nPatrick Fanella',
            ].join('\n\n'),
          })
          if (!sent) {
            w9(db, 'w9.revoke', { id: access.id }, paymentKey)
            fail(503, 'Could not send the email. The link was revoked.')
          }
          return json({ sent: true })
        }
        const result = w9(db, action, input, paymentKey)
        return result instanceof Response ? await respond(result) : json(result)
      }
      if (action === 'risk.summary') return json(riskSummary(db))
      if (action === 'risk.resolve') {
        await reauthenticate()
        return json(resolveRisk(db, input))
      }
      if (action.startsWith('risk.client') || action.startsWith('risk.evidence')) {
        const result = await riskClients(db, action, input)
        return result instanceof Response ? await respond(result) : json(result)
      }
      if (action === 'stripe.info') return json(selected.info())
      if (action === 'stripe.settings') return json(selected.settings())
      if (action === 'stripe.connect' || action === 'stripe.disconnect') {
        await reauthenticate()
        return json(
          action === 'stripe.connect'
            ? await selected.connect(input.apiKey, input)
            : await selected.disconnect(),
        )
      }
      if (action.startsWith('stripe.')) {
        if (!provider) fail(400, 'Connect this Stripe environment first.')
        if (action === 'stripe.health') return json(await selected.health())
        if (action === 'stripe.reconcile') return json(await provider.reconcile())
        if (action === 'stripe.overview') return json(provider.services.overview())
        if (action === 'stripe.demo' && test) {
          const sample =
            (await documents(storage, 'docs.clients')).clients[0] ??
            (await documents(storage, 'docs.client.save', { name: 'Sandbox customer' })).client
          const { document } = await documents(
            storage,
            'docs.save',
            {
              clientId: sample.id,
              type: 'invoice',
              status: 'sent',
              data: {
                issued: new Date().toISOString().slice(0, 10),
                client: { name: 'Sandbox customer' },
                items: [{ description: 'Test consulting', amount: 25 }],
                payment: { version: 0, stripe: true },
              },
            },
            { stripe: provider },
          )
          return json({ id: document.id, url: provider.link(document.id) })
        }
        if (action === 'stripe.retainer' || action === 'stripe.stop' || action === 'stripe.customer') {
          await reauthenticate()
          if (action === 'stripe.customer')
            return json({ id: await provider.services.customer(Number(input.clientId)) })
          return json(
            action === 'stripe.stop'
              ? await provider.services.stopRetainer(input.id)
              : await provider.services.startRetainer(input),
          )
        }
        fail(404, 'Unknown Stripe action.')
      }
      if (action === 'payments.save' || action === 'payments.reveal') await reauthenticate()
      if (action === 'payments.save' && input.settings?.defaults?.stripe && !stripe)
        fail(400, 'Connect Stripe before enabling checkout.')
      if (['payments.get', 'payments.save', 'payments.reveal'].includes(action)) {
        const updated = payments(db, action, input, paymentKey)
        if (action === 'payments.save')
          flag(db, {
            kind: 'Payment settings changed',
            reference: randomUUID(),
            detail: 'Confirm the change to invoice payment instructions.',
            review: false,
          })
        return json({ ...updated, stripeReady: !!stripe })
      }
      const previous =
        action === 'docs.client.save' && input.id
          ? db.prepare('SELECT * FROM office_clients WHERE id=?').get(Number(input.id))
          : action === 'delivery.remember'
            ? db
                .prepare(
                  'SELECT c.* FROM office_clients c JOIN office_documents d ON d.client_id=c.id WHERE d.id=?',
                )
                .get(Number(input.documentId))
            : null
      const handler = new Map([
        ['contact', contact],
        ['billing', billing],
        ['time', time],
        ['finance', finance],
        ['delivery', delivery],
        ['docs', documents],
        ['ledger', ledger],
        ['terminal', terminal],
        ['portal', portal],
        ['projects', projects],
      ]).get(action.split('.')[0])
      if (!handler) fail(404, 'Unknown action.')
      const result = await handler(storage, action, input, {
        paymentKey,
        reauthenticate,
        stripe: provider,
        origin,
      })
      const current = previous && db.prepare('SELECT * FROM office_clients WHERE id=?').get(previous.id)
      if (
        previous &&
        ['name', 'email', 'address', 'attention', 'profile'].some((k) => previous[k] !== current[k])
      ) {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='office_client_risk_profiles'").get())
          db.prepare(
            'UPDATE office_client_risk_profiles SET verified=0,verified_at=NULL WHERE client_id=?',
          ).run(previous.id)
        flag(db, {
          kind: 'Billing details changed',
          reference: randomUUID(),
          detail: 'Verify the new details for client ' + previous.id + ' using a known contact.',
        })
      }
      if (!(result instanceof Response)) return json(result)
      return await respond(result)
    } catch (error) {
      if (res.headersSent) return res.destroy()
      if (error.type?.startsWith?.('Stripe'))
        return json(
          {
            error:
              'Stripe could not complete this action. Check permissions, payment status and account setup.',
          },
          502,
        )
      if ([400, 401, 403, 404, 409, 413, 422, 429, 503].includes(error.status))
        return json({ error: error.message }, error.status)
      console.error('Office request failed', error.name, error.code)
      json({ error: 'Could not complete that request. Check the office service.' }, 500)
    }
  })
  let notifying = false
  server.alerts = async () => {
    if (notifying) return
    notifying = true
    try {
      await sendAlerts(db, sendMail, origin)
    } finally {
      notifying = false
    }
  }
  let working = false
  server.maintenance = async () => {
    if (working) return
    working = true
    try {
      await initialized
      await connection.service?.reconcile()
      await sendReminders(db, {
        stripe: connection.service,
        origin,
        send: ({ to, subject, text }) => sendMail({ recipient: to, subject, text }),
      })
    } finally {
      working = false
    }
  }
  return server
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
  const sandbox = new DatabaseSync(join(dir, 'stripe-sandbox.sqlite'))
  const server = office(db, JSON.parse(readFileSync(file, 'utf8')), origin, key, undefined, sandbox)
  setInterval(() => server.alerts().catch(() => console.error('Office alert delivery failed')), 60000).unref()
  setInterval(
    () => server.maintenance().catch(() => console.error('Office payment maintenance failed')),
    15 * 60 * 1000,
  ).unref()
  server.listen(8787, process.env.ADMIN_BIND || '127.0.0.1')
}
