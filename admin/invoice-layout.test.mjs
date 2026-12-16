import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { chromium } from '@playwright/test'
import { loadContext, renderHtml } from '../business/documents.mjs'

const exec = promisify(execFile)
const paymentLink = 'https://patrickfanella.co/pay/this-is-a-real-invoice-payment-link-for-layout-testing'
const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL9tAAAAABJRU5ErkJggg=='

function data(amount, items = [{ description: 'Consulting services', amount }]) {
  return {
    type: 'invoice',
    number: '2026-010',
    issued: '2026-12-15',
    client: { name: 'Heatmap News, Inc.', attention: 'Accounts payable', email: 'billing@example.test' },
    items,
    paymentLink,
    checkoutQR: png,
    paymentInstructions: [
      'ACH is preferred for large invoices.',
      'Card payments are available through the secure link below.',
    ],
  }
}

async function printed(data) {
  const context = await loadContext()
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 816, height: 1056 } })
  await page.setContent(renderHtml(data, context), { waitUntil: 'load' })
  await page.evaluate(() => document.fonts.ready)
  const css = await page.locator('style').last().textContent()
  const payment = await page.locator('.pay').boundingBox()
  const closing = await page.locator('.closing').boundingBox()
  const due = await page.locator('.totals .due').evaluate((element) => {
    const style = getComputedStyle(element)
    return { marginTop: Number.parseFloat(style.marginTop), unit: style.marginTop }
  })
  const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true })
  await browser.close()
  return { pdf, css, payment, closing, due }
}

async function optionalCommand(command, args) {
  try {
    return await exec(command, args)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function pdfPageCount(pdf) {
  return (pdf.toString('latin1').match(/\/Type\s*\/Page(?!s)\b/g) ?? []).length
}

test('invoice print layout keeps payment details at the page bottom with a direct underlined URL and QR', async () => {
  const result = await printed(data(5000))
  assert.match(result.css, /\.facts\s*\{\s*align-items: first baseline;/)
  assert.match(result.css, /\.totals \.due\s*\{\s*margin-top: 16pt;/)
  assert.match(result.css, /text-decoration:\s*underline/)
  assert.ok(result.due.marginTop >= 21.3, `expected a 16pt due gap, got ${result.due.unit}`)
  assert.ok(
    result.payment?.y > 500,
    'payment section should remain in the lower portion of a one-page invoice',
  )
  assert.ok(result.closing?.y >= result.payment?.y, 'closing should follow payment information')
  const html = renderHtml(data(5000), await loadContext())
  assert.match(html, new RegExp(`href="${paymentLink}"`))
  assert.match(html, new RegExp(`>${paymentLink}</a>`))
  assert.match(html, /alt="Scan to pay invoice"/)
  assert.ok(result.pdf.byteLength > 10000)
})

test('large values and multi-page invoice retain readable due amount and final payment section', async () => {
  const large = await printed(data(999999.99))
  assert.match(renderHtml(data(999999.99), await loadContext()), /\$999,999\.99/)
  assert.ok(large.pdf.byteLength > 10000)

  const longItems = Array.from({ length: 34 }, (_, index) => ({
    description: `Research and engineering work item ${index + 1}`,
    detail: 'Collection analysis, implementation notes, verification and client-ready documentation.',
    quantity: 1,
    rate: 29411.7644117647,
  }))
  longItems[0] = { description: 'Annual consulting amount', amount: 999999.99 }
  const result = await printed(data(999999.99, longItems))
  assert.match(result.css, /font:\s*900 24pt\/1 Display/)
  assert.ok(result.pdf.byteLength > 25000)
  const directory = await mkdtemp(join(tmpdir(), 'invoice-layout-'))
  try {
    const file = join(directory, 'long-invoice.pdf')
    await writeFile(file, result.pdf)
    const info = await optionalCommand('pdfinfo', [file])
    if (info) assert.match(info.stdout, /Pages:\s+[2-9]/)
    else assert.ok(pdfPageCount(result.pdf) >= 2, 'long invoice should span multiple PDF pages')

    const text = await optionalCommand('pdftotext', ['-layout', file, '-'])
    if (text) {
      assert.match(text.stdout, /\$999,999\.99/)
      assert.match(text.stdout, /HOW TO PAY/)
      assert.match(text.stdout, /patrickfanella\.co\/pay\//)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('fixed, hourly and mixed invoices display only the relevant columns and payment options', async () => {
  const context = await loadContext()
  const flat = { description: 'Fixed project', amount: 5000 }
  const hourly = { description: 'Consulting', quantity: 2, unit: 'hr', rate: 125 }
  const fixed = renderHtml(
    {
      ...data(5000, [flat]),
      reference: 'Meeting records research and data collection',
      paymentTermsDays: 15,
      agreement: '2026-11-20',
      payment: { notice: true },
      paymentInstructions: ['Contact me for ACH instructions.', 'Make checks payable to Example.'],
      paymentLabels: { 0: 'Direct bank transfer', 1: 'Check' },
    },
    context,
  )
  assert.doesNotMatch(fixed, />Qty<|>Rate<|<dt>Invoice<\/dt>/)
  assert.match(fixed, /December 30, 2026/)
  assert.match(fixed, /align-items: center;/)
  assert.match(
    fixed,
    /Pay online securely via Stripe.*ACH bank transfer \(preferred\).*Direct bank transfer.*Check<.*reference invoice.*For your security.*Consulting Agreement dated November 20, 2026/s,
  )
  const mixed = renderHtml(data(5250, [flat, hourly]), context)
  assert.match(mixed, />Qty<.*>Rate<.*>—<.*>—<.*>2 hr<.*\$125.00.*\$5,250.00/s)
  const timed = renderHtml({ ...data(250, [hourly]), checkoutQR: undefined }, context)
  assert.match(timed, />Qty<.*>Rate<.*>2 hr</s)
  assert.doesNotMatch(timed, />—<|via Stripe|ACH bank transfer \(preferred\)/)
})
