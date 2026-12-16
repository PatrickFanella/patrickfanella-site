import { readdirSync, readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { addDays, dollars, instalments, invoiceTotals, longDate, money } from './lib.mjs'
import { loadContext, renderHtml } from './documents.mjs'

const examples = Object.fromEntries(readdirSync(new URL('examples/', import.meta.url)).filter(name => name.endsWith('.json'))
  .map(name => [name, JSON.parse(readFileSync(new URL(`examples/${name}`, import.meta.url), 'utf8'))]))
let ctx: Awaited<ReturnType<typeof loadContext>>
beforeAll(async () => { ctx = await loadContext() })

describe('money and dates', () => {
  it('prints cents on invoices and drops whole-dollar cents in prose', () => {
    expect(money(234375)).toBe('$2,343.75')
    expect(dollars(9600)).toBe('$9,600')
    expect(dollars(812.5)).toBe('$812.50')
  })
  it('counts days in UTC across months and years, and refuses impossible dates', () => {
    expect(longDate('2027-03-01')).toBe('March 1, 2027')
    expect(addDays('2027-03-01', 15)).toBe('2027-03-16')
    expect(addDays('2026-12-25', 15)).toBe('2027-01-09')
    expect(() => longDate('2027-02-30')).toThrow('not a real date')
    expect(() => longDate('3/1/2027')).toThrow('YYYY-MM-DD')
  })
})

describe('invoice totals', () => {
  const items = [{ description: 'a', quantity: 6.5, rate: 125 }, { description: 'b', quantity: 3.25, rate: 125 }, { description: 'c', amount: 300 }]
  it('multiplies hours by rate in cents and adds flat lines', () => {
    expect(invoiceTotals({ items })).toMatchObject({ subtotal: 151_875, paid: 0, balance: 151_875 })
  })
  it('subtracts payments', () => {
    expect(invoiceTotals({ items, payments: [{ amount: 1000 }] })).toMatchObject({ paid: 100_000, balance: 51_875 })
  })
  it('refuses a line with neither hours nor an amount', () => {
    expect(() => invoiceTotals({ items: [{ description: 'setup', quantity: 2 }] })).toThrow('"setup" needs quantity and rate')
  })
})

describe('fixed-price instalments', () => {
  it('splits by percent and gives the rounding to the last instalment', () => {
    const parts = instalments(999.99, [{ label: 'a', percent: 40 }, { label: 'b', percent: 30 }, { label: 'c', percent: 30 }])
    expect(parts.map(p => p.amountCents)).toEqual([40_000, 30_000, 29_999])
  })
  it('refuses instalments that do not add up to the price', () => {
    expect(() => instalments(9600, [{ label: 'a', percent: 50 }, { label: 'b', percent: 40 }])).toThrow('add up to 90')
    expect(() => instalments(9600, [{ label: 'a', amount: 4800 }, { label: 'b', amount: 4000 }])).toThrow('$8,800.00, not $9,600.00')
  })
})

describe('documents', () => {
  it.each(Object.keys(examples))('%s renders with every value filled in', name => {
    // Base64 fonts can spell "NaN" by chance, so look only at the text around them.
    const page = renderHtml(examples[name], ctx).replace(/data:[^'")\s]+/g, 'data:')
    expect(page).toContain(examples[name].client.name.replace('&', '&amp;'))
    expect(page).not.toMatch(/undefined|NaN|\[object /)
  })
  it('names every missing field instead of printing a gap', () => {
    expect(() => renderHtml({ type: 'invoice', client: {} }, ctx)).toThrow('invoice: missing number, issued, client.name, items')
    expect(() => renderHtml({ type: 'receipt' }, ctx)).toThrow('type must be one of')
  })
  it('escapes what the JSON says', () => {
    const page = renderHtml({ ...examples['invoice.json'], client: { name: '<b>Acme</b> & Co' } }, ctx)
    expect(page).toContain('&lt;b&gt;Acme&lt;/b&gt; &amp; Co')
  })
  it('prints a paid invoice as a receipt, without payment instructions', () => {
    const invoice = examples['invoice.json']
    const page = renderHtml({ ...invoice, payments: [{ date: '2027-03-10', amount: 2343.75, method: 'ACH' }] }, ctx)
    expect(page).toContain('Paid in full')
    expect(page).not.toContain('How to pay')
  })
  it('keeps agreement references and late fees as separate invoice choices', () => {
    const base = { ...examples['invoice.json'], agreement: '2027-01-04' }
    const agreementOnly = renderHtml(base, ctx)
    expect(agreementOnly).toContain('Consulting Agreement dated January 4, 2027')
    expect(agreementOnly).not.toContain('accrues')

    const terms = renderHtml({ ...base, paymentTermsDays: 30 }, ctx)
    expect(terms).toContain('Due</dt><dd>March 31, 2027')
    expect(terms).toContain('Terms</dt><dd>Net 30')

    const late = renderHtml({ ...base, applyLateFee: true, lateFeePercentPerMonth: 2 }, ctx)
    expect(late).toContain('accrues 2% a month')
  })
  it('requires a valid rate only when late fees are explicitly selected', () => {
    expect(() => renderHtml({ ...examples['invoice.json'], paymentTermsDays: 1.5 }, ctx)).toThrow('whole number')
    expect(() => renderHtml({ ...examples['invoice.json'], applyLateFee: true, lateFeePercentPerMonth: 0 }, ctx)).toThrow('greater than zero')
  })
  it('points every cross-reference in the agreement at a heading with that number', () => {
    const page = renderHtml(examples['agreement.json'], ctx)
    const refs = [...page.matchAll(/section (\d+)/g)].map(m => m[1])
    expect(refs.length).toBeGreaterThan(5)
    for (const n of refs) expect(page).toContain(`<h3>${n}. `)
    expect(page).toContain('<h3>7. Confidentiality</h3>')
  })
  it('lets the agreement forbid naming the client', () => {
    const page = renderHtml({ ...examples['agreement.json'], portfolio: false }, ctx)
    expect(page).toContain('will not name Client')
    expect(page).not.toContain('in a portfolio')
  })
})
