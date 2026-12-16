import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import Stripe from 'stripe'
import { chromium } from '@playwright/test'
import { office } from './server.mjs'
import { portal } from './portal.mjs'
import { documents } from './documents.mjs'
import { stripeConnection } from './stripe-connection.mjs'
import { stripeEvents } from './stripe.mjs'

test('encrypted setup, PDF and HTTP checkout handle retries and real Stripe signatures without network access', async (t) => {
  const db = new DatabaseSync(':memory:'),
    key = randomBytes(32),
    origin = 'https://office.test'
  const secret = randomBytes(32).toString('hex'),
    apiKey = 'rk_live_' + randomBytes(24).toString('hex')
  let created = 0,
    session,
    registrations = 0
  const endpoint = {
    id: 'we_fixture',
    url: origin + '/pay/webhook',
    status: 'enabled',
    livemode: true,
    secret,
  }
  const makeClient = () => ({
    webhooks: new Stripe('test').webhooks,
    webhookEndpoints: {
      create: async (input) => {
        registrations++
        assert.deepEqual(input.enabled_events, stripeEvents)
        assert.equal(input.url, endpoint.url)
        return endpoint
      },
      retrieve: async (id) => {
        assert.equal(id, endpoint.id)
        return endpoint
      },
    },
    checkout: {
      sessions: {
        list: async () => ({ data: [] }),
        create: async (input, options) => {
          assert.ok(options.idempotencyKey)
          assert.equal(input.branding_settings.logo.url, origin + '/admin/brand-navy.png')
          assert.equal(input.branding_settings.display_name, 'Patrick Fanella')
          assert.deepEqual(input.payment_method_types.sort(), ['card', 'link', 'us_bank_account'])
          assert.equal(input.line_items[0].price_data.unit_amount, 120055)
          session = {
            id: 'cs_fixture_' + ++created,
            payment_intent: 'pi_fixture' + created,
            url: 'https://checkout.stripe.com/c/pay/example',
            status: 'open',
            mode: 'payment',
            metadata: input.metadata,
            amount_total: 120055,
            currency: 'usd',
            livemode: true,
            payment_status: 'unpaid',
          }
          return session
        },
        retrieve: async () => session,
      },
    },
  })
  const setup = stripeConnection(db, key, origin, makeClient)
  await assert.rejects(setup.connect('invalid'))
  assert.equal((await setup.connect(apiKey)).connected, true)
  const row = db.prepare('SELECT * FROM office_stripe_connection').get()
  assert.ok(!Buffer.from(row.ciphertext).includes(apiKey))
  const connection = stripeConnection(db, key, origin, makeClient)
  assert.deepEqual(connection.info(), { available: true, connected: true })
  await connection.connect(apiKey)
  assert.equal(registrations, 1)
  const stripe = connection.service
  const data = {
    issued: '2026-12-15',
    client: { name: 'Sample customer' },
    items: [{ description: 'Testing', amount: 1300.55 }],
    payments: [{ amount: 100, date: '2026-12-15' }],
    payment: { stripe: true, version: 0 },
  }
  const { client } = await documents(db, 'docs.client.save', { name: 'Sample customer' })
  const input = { type: 'invoice', status: 'sent', data, clientId: client.id }
  await assert.rejects(documents(db, 'docs.save', input), /Connect Stripe/)
  const { document } = await documents(db, 'docs.save', input, { stripe })
  const id = document.id
  const pdf = await documents(db, 'docs.pdf', { id }, { stripe })
  const link = stripe.link(id)
  assert.ok(Buffer.from(await pdf.arrayBuffer()).includes(link))
  assert.equal(stripe.canMarkPaid(id), true)
  const server = office(db, { secret: 'A'.repeat(32) }, origin, key, connection)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    db.close()
  })
  const base = 'http://127.0.0.1:' + server.address().port
  const url = link.replace(origin, base)
  const markup = await (await fetch(url)).text()
  assert.match(markup, /\$1,200\.55/)
  assert.doesNotMatch(markup, /Sample customer/)
  assert.equal(created, 0)
  assert.equal((await fetch(url, { method: 'POST' })).status, 403)
  const pay = () => fetch(url, { method: 'POST', headers: { origin }, redirect: 'manual' })
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } })
  page.setDefaultTimeout(5000)
  await page.route(origin + '/**', async (route) => {
    const request = route.request()
    const response = await fetch(request.url().replace(origin, base), {
      method: request.method(),
      headers: await request.allHeaders(),
      redirect: 'manual',
    })
    if (request.method() === 'POST')
      return route.fulfill({
        body: String(response.status) + ' ' + response.headers.get('location'),
        contentType: 'text/plain',
      })
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    })
  })
  for (const asset of ['icon', 'navy', 'light']) {
    const png = await fetch(base + '/admin/brand-' + asset + '.png')
    assert.equal(png.headers.get('content-type'), 'image/png')
    const bytes = Buffer.from(await png.arrayBuffer())
    assert.ok(bytes.length < 512000 && bytes.readUInt32BE(20) >= 128)
    assert.equal(bytes.readUInt32BE(16) === bytes.readUInt32BE(20), asset === 'icon')
  }
  const access = await portal(
    db,
    'portal.create',
    { clientId: client.id },
    { origin, stripe, reauthenticate: async () => {} },
  )
  for (const target of [access.portal.url, origin + '/pay/received', origin + '/pay/test/received']) {
    await page.goto(target)
    await page.evaluate(() => document.fonts.ready)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    assert.equal(
      await page.evaluate(() => getComputedStyle(document.body).backgroundColor),
      'rgb(16, 19, 30)',
    )
    assert.equal(
      await page
        .locator('img[src="/admin/brand-icon.png"]')
        .first()
        .evaluate((el) => el.naturalWidth),
      512,
    )
  }
  await page.goto(link)
  await page.evaluate(() => document.fonts.ready)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.ok(await page.evaluate(() => Array.from(document.images).every((i) => i.naturalWidth > 0)))
  const label = await page.locator('.invoice-label').boundingBox()
  const price = await page.locator('.amount').boundingBox()
  assert.ok(price.y - label.y - label.height >= 10)
  await page.getByRole('button').click()
  await page.waitForLoadState()
  assert.equal(await page.locator('body').innerText(), '303 https://checkout.stripe.com/c/pay/example')
  const response = await pay()
  assert.equal(response.status, 303)
  assert.equal(response.headers.get('location'), session.url)
  assert.equal((await pay()).status, 303)
  assert.equal(created, 1)
  await assert.rejects(documents(db, 'docs.paid', { id }, { stripe }), /Check Stripe/)
  const notify = async (type, overrides = {}, valid = true) => {
    const body = JSON.stringify({ type, livemode: true, data: { object: { ...session, ...overrides } } })
    const signature = makeClient().webhooks.generateTestHeaderString({ payload: body, secret })
    return (
      await fetch(base + '/pay/webhook', {
        method: 'POST',
        body: valid ? body : body + ' ',
        headers: { 'stripe-signature': signature },
      })
    ).status
  }
  const warning = { id: 'issfr_example', payment_intent: 'pi_unknown' }
  assert.equal(await notify('radar.early_fraud_warning.created', warning, false), 400)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM office_risk').get().n, 0)
  for (let i = 0; i < 2; i++) assert.equal(await notify('radar.early_fraud_warning.created', warning), 200)
  assert.equal(db.prepare("SELECT COUNT(*) n FROM office_risk WHERE kind='Early fraud warning'").get().n, 1)
  const complete = 'checkout.session.completed',
    success = 'checkout.session.async_payment_succeeded'
  assert.equal(await notify(complete, {}, false), 400)
  await notify(success, { amount_total: 2, payment_status: 'paid' })
  assert.equal(stripe.status(id), 'open')
  session.status = 'complete'
  assert.equal((await pay()).status, 409)
  assert.equal(created, 1)
  await notify(complete)
  assert.equal(stripe.status(id), 'processing')
  assert.equal((await pay()).status, 409)
  await notify('checkout.session.async_payment_failed')
  await notify(complete)
  assert.equal(stripe.status(id), 'failed')
  assert.equal((await pay()).status, 303)
  assert.equal(created, 2)
  await notify(success, { payment_status: 'paid' })
  await notify(success, { payment_status: 'paid' })
  await notify(complete)
  assert.equal((await documents(db, 'docs.get', { id })).document.status, 'paid')
  assert.equal((await fetch(url)).status, 404)
  assert.equal(stripe.status(id), 'paid')
})
