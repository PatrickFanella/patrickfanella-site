import { chromium } from '@playwright/test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { Secret, TOTP } from 'otpauth'
import { credentials } from './auth.mjs'
import { office } from './server.mjs'
import { stripeConnection } from './stripe-connection.mjs'
import { stripeEvents } from './stripe.mjs'
import { rowsFor } from './ledger.mjs'

test('sandbox HTTP checkout isolates real records, reconciles missed events and tracks retainer consent', async (t) => {
  const live = new DatabaseSync(':memory:'),
    db = new DatabaseSync(':memory:')
  const key = randomBytes(32),
    origin = 'https://office.test'
  const token = () => randomBytes(20).toString('hex')
  const pk = 'pk_test_' + token()
  let session,
    subscription,
    removed = false
  const endpoint = {
    id: 'we_example',
    status: 'enabled',
    livemode: false,
    url: origin + '/pay/test/webhook',
    secret: token(),
    enabled_events: stripeEvents,
  }
  const client = {
    webhookEndpoints: {
      create: async () => endpoint,
      retrieve: async () => endpoint,
      del: async () => {
        removed = true
      },
    },
    balance: { retrieve: async () => ({ available: [{ amount: 100, currency: 'usd' }] }) },
    accounts: { retrieve: async () => ({ charges_enabled: true }) },
    paymentMethodConfigurations: {
      list: async () => ({ data: [{ is_default: true, card: { available: true } }] }),
    },
    customers: {
      list: async () => ({ data: [] }),
      create: async () => ({ id: 'cus_fixture' }),
      update: async () => ({}),
    },
    subscriptions: { retrieve: async () => subscription, update: async (id, values) => ({ id, ...values }) },
    paymentIntents: {
      retrieve: async () => ({
        id: 'pi_example',
        status: 'succeeded',
        amount_received: 2000,
        currency: 'usd',
        latest_charge: { id: 'ch_fixture', balance_transaction: { fee: 70 } },
      }),
    },
    checkout: {
      sessions: {
        list: async () => ({ data: [] }),
        retrieve: async () => session,
        create: async (input) => {
          assert.equal(input.branding_settings.icon.url, origin + '/admin/brand-icon.png')
          assert.equal(input.branding_settings.button_color, '#7EA4FF')
          if (input.mode === 'subscription') {
            subscription = { id: 'sub_demo', status: 'active', metadata: input.metadata }
            return { id: 'cs_monthly', url: 'https://checkout.stripe.com/example' }
          }
          assert.equal(input.ui_mode, 'embedded_page')
          assert.equal(input.line_items[0].price_data.unit_amount, 2000)
          assert.equal(input.metadata.office_customer, 'cus_fixture')
          assert.equal(input.customer, undefined)
          session = {
            id: 'cs_example',
            mode: 'payment',
            livemode: false,
            currency: 'usd',
            amount_total: 2000,
            status: 'open',
            metadata: input.metadata,
            client_secret: token(),
          }
          return session
        },
      },
    },
  }
  const connection = stripeConnection(db, key, origin, () => client, true)
  const secret = new Secret({ size: 20 }),
    password = token()
  const server = office(
    live,
    await credentials(password, secret.base32),
    origin,
    key,
    undefined,
    db,
    connection,
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    live.close()
    db.close()
  })
  const base = 'http://127.0.0.1:' + server.address().port
  let cookie = ''
  const api = async (action, input = {}) => {
    const response = await fetch(base + '/admin/api', {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ action, input }),
    })
    if (action === 'login') cookie = response.headers.get('set-cookie').split(';')[0]
    const body = await response.json()
    assert.equal(response.status, 200, body.error)
    return body
  }
  await api('login', { password, code: new TOTP({ secret }).generate() })
  await assert.rejects(connection.connect('rk_live_' + token()), /test/)
  await connection.connect('rk_test_' + token(), { publishableKey: pk, syncClients: true })
  const sandbox = { sandbox: true }
  assert.equal((await api('stripe.health', sandbox)).availableCents, 100)
  const { url, id } = await api('stripe.demo', sandbox)
  assert.equal((await api('docs.list')).documents.length, 0)
  assert.equal((await api('docs.list', sandbox)).documents.length, 1)
  await api('ledger.manual', {
    ...sandbox,
    documentId: id,
    method: 'check',
    reference: 'check-001',
    amountCents: 500,
  })
  const path = new URL(url).pathname
  assert.match(path, /^\/pay\/test\//)
  assert.equal((await fetch(base + path.replace('/test/', '/'))).status, 404)
  assert.match(await (await fetch(base + path)).text(), /TEST MODE/)
  const post = await fetch(base + path, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: '{}',
  })
  assert.deepEqual(await post.json(), { clientSecret: session.client_secret, publishableKey: pk })
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } })
  page.setDefaultTimeout(5000)
  await page.route('**/*', async (route) => {
    const request = route.request()
    if (request.url() === 'https://js.stripe.com/endive/stripe.js')
      return route.fulfill({
        contentType: 'application/javascript',
        body: `window.Stripe=()=>({createEmbeddedCheckoutPage:async()=>({mount(target){const frame=document.createElement('iframe');frame.style.width='100%';document.querySelector(target).append(frame)}})})`,
      })
    if (!request.url().startsWith(origin + '/')) return route.abort()
    const response = await fetch(base + request.url().slice(origin.length), {
      method: request.method(),
      headers: await request.allHeaders(),
      body: request.postDataBuffer(),
    })
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    })
  })
  await page.goto(url)
  await page.getByRole('button').click()
  const frame = page.locator('#checkout iframe')
  await frame.waitFor()
  assert.ok((await frame.boundingBox()).width >= 320)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await assert.rejects(connection.disconnect(), /Resolve/)
  Object.assign(session, {
    status: 'complete',
    payment_status: 'paid',
    payment_intent: { id: 'pi_example', status: 'succeeded' },
  })
  await api('stripe.reconcile', sandbox)
  await api('stripe.reconcile', sandbox)
  const records = rowsFor(db, id)
  assert.equal(records.invoice.status, 'paid')
  assert.equal(records.transactions.length, 2)
  const service = connection.service.services
  await service.startRetainer({ clientId: 1, name: 'Monthly service', amount: '99.50' })
  const row = service.overview().retainers[0]
  assert.equal(row.state, 'awaiting consent')
  await service.handle({
    type: 'checkout.session.completed',
    livemode: false,
    data: {
      object: {
        mode: 'subscription',
        id: row.session,
        metadata: subscription.metadata,
        subscription: subscription.id,
      },
    },
  })
  assert.equal(service.overview().retainers[0].state, 'active')
  await service.stopRetainer(row.id)
  assert.equal(service.overview().retainers[0].state, 'ending')
  subscription.status = 'canceled'
  await service.handle({
    type: 'customer.subscription.deleted',
    livemode: false,
    data: { object: subscription },
  })
  await connection.disconnect()
  assert.equal(removed, true)
})
