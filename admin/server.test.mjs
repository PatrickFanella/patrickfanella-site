import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { TOTP, Secret } from 'otpauth'
import { credentials } from './auth.mjs'
import { office } from './server.mjs'
import { documents } from './documents.mjs'
import { recordPayment } from './ledger.mjs'
import { chromium } from '@playwright/test'

async function fixture(t) {
  delete process.env.RESEND_API_KEY
  delete process.env.BREVO_API_KEY
  const password = randomBytes(20).toString('hex')
  const secret = new Secret({ size: 20 })
  const db = new DatabaseSync(':memory:')
  const origin = 'https://office.test'
  const server = office(db, await credentials(password, secret.base32), origin, randomBytes(32))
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
  return { db, send, origin, base, password, code: () => new TOTP({ secret }).generate() }
}

test('private actions require both factors, same origin and a revocable session', async (t) => {
  const { send, password, code } = await fixture(t)
  for (const action of [
    'w9.info',
    'w9.upload',
    'w9.download',
    'w9.send',
    'w9.external',
    'w9.contact',
    'w9.revoke',
    'billing.receipt',
    'time.list',
    'finance.summary',
    'delivery.send',
    'delivery.preview',
    'delivery.compose',
    'delivery.test',
    'delivery.history',
    'delivery.remember',
    'delivery.reopen',
    'docs.list',
    'projects.list',
    'contact.list',
    'stripe.info',
    'stripe.connect',
  ])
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
  const { origin, base, password, code, db } = await fixture(t)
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
  await page.context().route(origin + '/**', async (route) => {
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
  page.setDefaultTimeout(6000)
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
  await page.getByRole('link', { name: 'Tax documents' }).click()
  await page.locator('[data-upload]').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.getByRole('link', { name: 'Payments' }).click()
  const paymentsForm = page.locator('.payments-form')
  await paymentsForm.waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  for (const [name, value] of Object.entries({
    holder: 'Test Consultant',
    bank: 'Example Bank',
    routing: '021000021',
    account: '00123456789',
    link: 'https://example.test/pay',
  }))
    await paymentsForm.locator('[name="' + name + '"]').fill(value)
  await paymentsForm.getByRole('button', { name: 'Save payment settings' }).click()
  const dialog = page.locator('dialog')
  db.exec('DELETE FROM login')
  await dialog.getByLabel('Password').fill(password)
  await dialog.getByLabel('Authenticator code').fill(code())
  await dialog.getByText('Confirm', { exact: true }).click()
  await paymentsForm.locator('[data-reveal]:enabled').waitFor()
  assert.equal(await paymentsForm.locator('[name=account]').inputValue(), '')
  await page.getByRole('link', { name: 'Inquiries' }).click()
  await page.getByText('Save as client').click()
  const field = (name) => page.locator('#view [name="' + name + '"]')
  await field('profile.project').waitFor()
  assert.equal(await field('email').inputValue(), 'client@example.test')
  for (const [key, value] of Object.entries({
    billingEmail: 'billing@example.test',
    billingContact: 'Accounts',
    invoiceRecipientName: 'Alex Example',
    invoiceRecipientEmail: 'alex@example.test',
    signerName: 'Example Person',
    signerTitle: 'Principal',
    entity: 'a test company',
    agreement: '2026-04-03',
    project: 'Research',
    fixedFee: '3200',
    purchaseOrder: 'PO-123',
    paymentTermsDays: '30',
  }))
    await field('profile.' + key).fill(value)
  await field('notes').fill('Internal details')
  await page.getByText('Save client').click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  assert.equal(await field('profile.fixedFee').inputValue(), '3200')
  await field('profile.project').fill('Research project')
  await page.getByText('Save client').click()
  await page.getByText('Research project', { exact: true }).waitFor()
  await page.getByLabel('Find a client').fill('billing@')
  await page.getByText('New invoice').click()
  await field('items.amount').waitFor()
  assert.equal(await field('items.amount').inputValue(), '3200')
  assert.equal(await field('items.description').inputValue(), 'Research project')
  assert.equal(await field('client.email').inputValue(), 'billing@example.test')
  assert.equal(await field('client.attention').inputValue(), 'Accounts')
  assert.equal(await field('paymentTermsDays').inputValue(), '30')
  assert.equal(await field('agreement').inputValue(), '2026-04-03')
  assert.equal(await field('applyLateFee').isChecked(), false)
  await field('issued').fill('2026-12-15')
  await page.getByText('Due 2027-01-14 · Net 30').waitFor()
  const preview = page.frameLocator('iframe')
  await preview.getByText(/agreement dated/i).waitFor()
  assert.equal(await field('payment.includeBank').isChecked(), false)
  await field('payment.includeBank').check()
  await preview.getByText(/Account number/).waitFor()
  assert.ok(!(await preview.locator('body').innerText()).includes('00123456789'))
  await field('payment.ach').uncheck()
  assert.equal(await field('payment.includeBank').isChecked(), false)
  await field('payment.online').check()
  await preview.getByText('Pay online').waitFor()
  assert.doesNotMatch(await preview.locator('body').innerText(), /Internal details|accrues/)
  await field('applyLateFee').check()
  await preview.getByText(/accrues/).waitFor()
  await field('applyLateFee').uncheck()
  await page.getByText('Save draft').click()
  await page.getByText('Download PDF').waitFor()
  const redactedDownload = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download redacted PDF' }).click()
  assert.equal((await redactedDownload).suggestedFilename(), 'invoice-2026-001-redacted.pdf')
  assert.equal(await field('number').inputValue(), '2026-001')
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: 'Mark sent', exact: true }).click()
  await page.getByRole('button', { name: 'Email invoice', exact: true }).click()
  await field('to').waitFor()
  assert.equal(await field('to').inputValue(), 'alex@example.test')
  assert.match(await field('body').inputValue(), /Hi Alex,/)
  await field('body').fill('Updated email body')
  await page.frameLocator('iframe[title="Invoice email preview"]').getByText('Updated email body').waitFor()
  await page.getByRole('button', { name: 'Send test to myself' }).click()
  await dialog.getByText('Cancel').click()
  await page.getByRole('button', { name: 'Send invoice', exact: true }).click()
  await dialog.getByText(/alex@example.test/).waitFor()
  await dialog.getByText('Cancel').click()
  assert.equal(db.prepare('SELECT count(*) n FROM office_email_delivery_history').get().n, 0)
  await page.getByRole('button', { name: 'Back to invoice' }).click()
  assert.equal(await field('client.email').inputValue(), 'billing@example.test')
  await page.getByText('All documents').click()
  await page.getByText('New invoice').click()
  await page.getByLabel('Saved client').selectOption({ label: 'Test client' })
  assert.equal(await field('items.amount').inputValue(), '3200')
  assert.equal(await field('agreement').inputValue(), '2026-04-03')
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByLabel('Saved client').selectOption({ label: 'Custom client' })
  assert.equal(await field('items.amount').inputValue(), '')
  assert.equal(await field('client.email').inputValue(), '')
  await page.getByText('All documents').click()
  await page.getByText('New services agreement').click()
  await page.getByLabel('Saved client').selectOption({ label: 'Test client' })
  assert.equal(await field('client.signer.title').inputValue(), 'Principal')
  assert.equal(await field('client.email').inputValue(), 'client@example.test')
  await page.getByRole('link', { name: 'Inquiries' }).click()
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
  const { document: paid } = await documents(db, 'docs.save', {
    type: 'invoice',
    status: 'sent',
    data: {
      issued: '2026-12-15',
      client: { name: 'Receipt client' },
      items: [{ description: 'Consulting', amount: 175 }],
    },
  })
  recordPayment(db, {
    documentId: paid.id,
    source: 'manual',
    method: 'check',
    amountCents: 17500,
    reference: 'private-ref',
  })
  for (const name of [
    'Projects',
    'Clients & terms',
    'Documents',
    'Inquiries',
    'Stripe',
    'Time & billing',
    'Finances',
    'Transactions',
    'Fraud & risk',
    'Collect',
    'Client portals',
    'Payments',
  ]) {
    await page.getByRole('link', { name, exact: true }).click()
    await page.locator('nav a[aria-current]').filter({ hasText: name }).waitFor()
    await page.locator('#view .panel').first().waitFor()
    if (name === 'Time & billing') {
      await page.getByLabel('Project name', { exact: true }).fill('Research')
      await page.getByLabel('Project hourly rate ($)').fill('125')
      await page.getByLabel('Flat fee ($)').fill('5000')
      await page.getByRole('button', { name: 'Create project' }).click()
      await page.getByText('Log hours manually', { exact: true }).click()
      const form = page.locator('details').filter({ hasText: 'Log hours manually' }).first()
      await form.locator('input[name="description"]').fill('Consulting')
      await form.locator('input[name="hours"]').fill('1.5')
      await form.getByText('Log time', { exact: true }).click()
      await page.locator('.billing-total').filter({ hasText: '$187.50' }).waitFor()
      await page.getByText('Create invoice draft', { exact: true }).click()
      await page.locator('[name="items.quantity"]').waitFor()
      assert.equal(await page.locator('[name="items.quantity"]').inputValue(), '1.5')
      continue
    }
    if (name === 'Transactions') {
      const opened = page.context().waitForEvent('page')
      await page.getByRole('link', { name: 'Receipt', exact: true }).click()
      const receipt = await opened
      receipt.setDefaultTimeout(5000)
      await receipt.locator('.receipt-amount').waitFor()
      await receipt.waitForFunction(
        () =>
          document.images[0]?.naturalWidth === 512 &&
          getComputedStyle(document.body).backgroundColor === 'rgb(16, 19, 30)',
      )
      assert.match(await receipt.locator('body').innerText(), /\$175.00/)
      assert.doesNotMatch(await receipt.locator('body').innerText(), /private-ref/)
      await receipt.emulateMedia({ media: 'print' })
      assert.equal(await receipt.locator('button').isVisible(), false)
      assert.equal(
        await receipt.evaluate(() => getComputedStyle(document.body).backgroundColor),
        'rgb(255, 255, 255)',
      )
      await receipt.close()
    }
    if (name === 'Client portals') {
      await page.locator('#view select').selectOption({ label: 'Test client' })
      await page.getByText('Create portal link', { exact: true }).click()
      await page.getByRole('dialog').getByText('Cancel').click()
    }
    if (name === 'Stripe') {
      assert.equal(await page.locator('#environment').inputValue(), 'test')
      await page.locator('#environment').selectOption('live')
      await page.getByText('Connect live account', { exact: true }).first().waitFor()
    }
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

test('payment changes and PDF disclosure require a fresh second factor beyond the session', async (t) => {
  const { db, send, password, code, base } = await fixture(t)
  const auth = { password, code: code() }
  const response = await send('login', auth)
  const cookie = response.headers.get('set-cookie').split(';')[0]
  for (const action of ['payments.get', 'payments.reveal', 'payments.save'])
    assert.equal((await send(action)).status, 401)
  assert.equal((await send('payments.reveal', auth, cookie)).status, 403)
  const settings = {
    bank: 'Example Bank',
    holder: 'Example Consultant',
    routing: '021000021',
    account: '00123456789',
    defaults: { ach: true, check: true, notice: true, online: false, includeBank: false },
    link: 'https://example.test/pay',
    instructions: 'Thank you for your business.',
  }
  const request = (action, input = {}) => send(action, input, cookie)
  // Reset only the fixture's consumed time step to simulate waiting for the next code.
  async function verify(action, input = {}) {
    db.exec('DELETE FROM login')
    return request(action, { ...input, password, code: code() })
  }
  assert.equal((await request('payments.save', { version: 0, settings })).status, 403)
  const saved = await (await verify('payments.save', { version: 0, settings })).json()
  assert.equal(saved.version, 1)
  assert.ok(!JSON.stringify(saved).includes(settings.account))
  assert.equal((await (await verify('payments.reveal')).json()).settings.account, settings.account)
  const invoice = {
    type: 'invoice',
    data: {
      issued: '2026-12-16',
      client: { name: 'Example' },
      items: [{ description: 'Testing', amount: 100 }],
      payment: {
        version: 1,
        ach: true,
        includeBank: true,
        online: true,
        notice: true,
        account: settings.account,
      },
    },
  }
  const { document } = await (await request('docs.save', invoice)).json()
  const { id } = document
  assert.equal(document.data.payment.account, undefined)
  const raw = db.prepare('SELECT data FROM office_documents WHERE id=?').get(id).data
  for (const v of [settings.account, settings.routing, settings.bank, settings.instructions, settings.link])
    assert.ok(!raw.includes(v))
  const preview = await (await request('docs.preview', invoice)).json()
  assert.ok(preview.html.includes('6789') && preview.html.includes(settings.link))
  assert.ok(!preview.html.includes(settings.account) && !preview.html.includes(settings.routing))
  assert.equal((await request('docs.pdf', { id })).status, 403)
  const redacted = await request('docs.redacted', { id })
  assert.equal(redacted.headers.get('content-type'), 'application/pdf')
  assert.match(redacted.headers.get('cache-control'), /no-store/)
  assert.equal(db.prepare('SELECT data FROM office_documents WHERE id=?').get(id).data, raw)
  const pdf = await verify('docs.pdf', { id })
  assert.equal(pdf.headers.get('content-type'), 'application/pdf')
  assert.match(pdf.headers.get('cache-control'), /no-store/)
  assert.ok((await pdf.arrayBuffer()).byteLength > 1000)
  const duplicate = await (await request('docs.duplicate', { id })).json()
  assert.equal(duplicate.document.data.payment.includeBank, false)
  assert.equal((await request('docs.pdf', { id: duplicate.document.id })).status, 200)
  const { client } = await (await request('docs.client.save', { name: 'Example' })).json()
  const clientId = client.id
  const { document: sent } = await (
    await request('docs.save', { ...invoice, id, status: 'sent', clientId })
  ).json()

  const result = await (await verify('portal.create', { clientId })).json()
  assert.ok(result.portal, result.error)
  const { portal } = result
  const url = base + new URL(portal.url).pathname + '/invoice/' + sent.id + '.pdf'
  const shared = await fetch(url)
  assert.equal(shared.headers.get('content-type'), 'application/pdf')
  assert.equal(Buffer.from(await shared.arrayBuffer()).includes(settings.link), false)
  db.exec('UPDATE office_client_portals SET enabled=0')
  assert.equal((await fetch(url)).status, 404)
})

test('W-9 requires fresh verification, sends only to the authorized address and consumes each code once', async (t) => {
  const { db, send, base, origin, password, code } = await fixture(t)
  const realFetch = globalThis.fetch
  const messages = []
  process.env.BREVO_API_KEY = 'test-only'
  process.env.CONTACT_NOTIFICATION_FROM = 'owner@example.org'
  t.after(() => {
    delete process.env.BREVO_API_KEY
    delete process.env.CONTACT_NOTIFICATION_FROM
  })
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.startsWith(base)) return realFetch(url, init)
    assert.equal(url, 'https://api.brevo.com/v3/smtp/email')
    messages.push(JSON.parse(init.body))
    return new Response('{}')
  })
  const session = await send('login', { password, code: code() })
  const cookie = session.headers.get('set-cookie').split(';')[0]
  const verify = () => {
    db.exec('DELETE FROM login')
    return { password, code: code() }
  }
  const { client } = await documents(db, 'docs.client.save', { name: 'Example' })
  for (const action of ['w9.upload', 'w9.send', 'w9.download', 'w9.contact', 'w9.revoke'])
    assert.equal((await send(action, {}, cookie)).status, 403)
  const pdf = Buffer.from('%PDF-1.7\nsynthetic document\n%%EOF')
  const upload = await send(
    'w9.upload',
    { ...verify(), pdf: pdf.toString('base64'), signedDate: '2026-01-01' },
    cookie,
  )
  assert.equal(upload.status, 200)
  const { version } = await (await send('w9.info', {}, cookie)).json()
  const recipient = 'billing@example.org'
  const sent = await send('w9.send', { ...verify(), recipient, clientId: client.id, version }, cookie)
  assert.equal(sent.status, 200)
  assert.equal(messages.length, 1)
  const token = messages[0].textContent.match(/w9#([\w-]+)/)[1]
  const post = (code, from = origin) =>
    fetch(base + '/pay/w9', {
      method: 'POST',
      headers: { origin: from, 'content-type': 'application/json' },
      body: JSON.stringify({ token, code, recipient: 'other@example.org' }),
    })
  assert.equal((await post(undefined, 'https://other.example')).status, 403)
  const page = await fetch(base + '/pay/w9')
  assert.match(page.headers.get('cache-control'), /no-store/)
  assert.equal(messages.length, 1)
  assert.equal((await post()).status, 200)
  assert.equal(messages.length, 2)
  for (const mail of messages) {
    assert.deepEqual(mail.to, [{ email: recipient }])
    assert.equal(mail.attachment, undefined)
  }
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const screen = await browser.newPage({ viewport: { width: 375, height: 812 } })
  screen.setDefaultTimeout(5000)
  await screen.route(origin + '/**', async (route) => {
    const req = route.request()
    assert.ok(!req.url().includes(token))
    const response = await fetch(base + req.url().slice(origin.length), {
      method: req.method(),
      headers: await req.allHeaders(),
      body: req.postDataBuffer(),
    })
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    })
  })
  await screen.goto(origin + '/pay/w9#' + token)
  assert.equal(screen.url(), origin + '/pay/w9')
  assert.equal(messages.length, 2)
  assert.ok(await screen.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  db.exec("UPDATE office_w9_challenges SET sent_at='2001-01-01T00:00:00Z'")
  await screen.getByRole('button', { name: 'Email me a code' }).click()
  await screen.getByLabel('Verification code').waitFor()
  const otp = messages[2].textContent.match(/\d{6}/)[0]
  await screen.getByLabel('Verification code').fill(otp)
  const pending = screen.waitForEvent('download')
  await screen.getByRole('button', { name: 'Download PDF' }).click()
  const file = await pending
  assert.equal(file.suggestedFilename(), 'Patrick-Fanella-W9.pdf')
  const { readFile } = await import('node:fs/promises')
  assert.deepEqual(await readFile(await file.path()), pdf)
  assert.equal((await post(otp)).status, 403)
})
