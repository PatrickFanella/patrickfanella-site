import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { TOTP, Secret } from 'otpauth'
import { credentials } from './auth.mjs'
import { office } from './server.mjs'
import { chromium } from '@playwright/test'

async function fixture(t) {
  delete process.env.RESEND_API_KEY
  delete process.env.BREVO_API_KEY
  const password = randomBytes(20).toString('hex')
  const secret = new Secret({ size: 20 })
  const db = new DatabaseSync(':memory:')
  const origin = 'https://office.test'
  const server = office(db, await credentials(password, secret.base32), origin)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    db.close()
  })
  const base = 'http://127.0.0.1:' + server.address().port
  const send = (action, input = {}, cookie = '', from = origin) =>
    fetch(base + '/admin/api', {
      method: 'POST',
      headers: { origin: from, 'content-type': 'application/json', cookie },
      body: JSON.stringify({ action, input }),
    })
  return { send, origin, base, password, code: () => new TOTP({ secret }).generate() }
}

test('private actions require both factors, same origin and a revocable session', async (t) => {
  const { send, password, code } = await fixture(t)
  for (const action of ['docs.list', 'projects.list', 'contact.list'])
    assert.equal((await send(action)).status, 401)
  const input = { password, code: code() }
  assert.equal((await send('login', { ...input, password: 'bad' })).status, 401)
  const result = await send('login', input)
  assert.equal(result.status, 200)
  const header = result.headers.get('set-cookie')
  assert.match(header, /Secure; HttpOnly; SameSite=Strict/)
  const cookie = header.split(';')[0]
  assert.equal((await send('login', input)).status, 401)
  assert.equal((await send('contact.list', {}, cookie, 'https://other.test')).status, 403)
  assert.equal((await send('contact.list', {}, cookie)).status, 200)
  assert.equal((await send('logout', {}, cookie)).status, 200)
  assert.equal((await send('contact.list', {}, cookie)).status, 401)
  for (let i = 0; i < 5; i++) await send('login')
  assert.equal((await send('login')).status, 429)
})

test('phone browser signs in, opens a proposal from a submitted inquiry and signs out', async (t) => {
  const { origin, base, password, code } = await fixture(t)
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') console.error(m.text())
  })
  // Exercise Secure cookies over an intercepted HTTPS origin without a public listener.
  await page.route(origin + '/**', async (route) => {
    const request = route.request()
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
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto(origin + '/admin/')
  assert.equal(
    await page.locator('html').evaluate((el) => getComputedStyle(el).backgroundColor),
    'rgb(16, 19, 30)',
  )
  assert.equal(await page.getByLabel('Password').evaluate((el) => getComputedStyle(el).colorScheme), 'dark')
  await page.evaluate(() =>
    fetch('/contact/inquiry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test client',
        email: 'client@example.test',
        message: '<script>Example</script>',
      }),
    }).then((r) => r.json()),
  )
  await page.getByLabel('Password').waitFor()
  await page.getByLabel('Password').fill(password)
  await page.getByLabel('Authenticator code').fill(code())
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByText('<script>Example</script>').waitFor()
  await page.getByText('Start a proposal').click()
  await page.locator('input[name="client.email"]').waitFor()
  assert.equal(
    await page
      .locator('#view input')
      .evaluateAll((inputs) => inputs.some((i) => i.value === 'client@example.test')),
    true,
  )
  for (const [name, value] of Object.entries({
    date: '2027-01-04',
    project: 'Example consulting',
    summary: 'Notes',
    'options.name': 'Option A',
    'options.price': '1200',
  }))
    await page.locator('[name="' + name + '"]').fill(value)
  await page.frameLocator('iframe').getByText('Example consulting', { exact: true }).first().waitFor()
  assert.equal(await page.locator('iframe').evaluate((el) => getComputedStyle(el).colorScheme), 'light')
  await page.getByText('Save draft').click()
  const download = page.waitForEvent('download')
  await page.getByText('Download PDF').click()
  assert.equal(await (await download).failure(), null)
  for (const name of ['Projects', 'Clients & terms', 'Documents', 'Inquiries']) {
    await page.getByRole('link', { name, exact: true }).click()
    await page.locator('#view .panel').first().waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name)
  }
  await page.getByText('Projects', { exact: true }).first().click()
  await page.getByText('Add project').click()
  await page.getByLabel('Title', { exact: true }).fill('Example site')
  await page.getByLabel('Slug', { exact: true }).fill('example-site')
  await page.getByLabel('Summary', { exact: true }).fill('Example project')
  await page.getByText('Save project').click()
  await page.getByText('Example site', { exact: true }).waitFor()
  assert.deepEqual(errors, [])
  await page.getByText('Sign out').click()
  await page.getByLabel('Password').waitFor()
})
