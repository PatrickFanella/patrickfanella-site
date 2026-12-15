// @ts-check
// What every business document shares: escaping, money and dates, the invoice and payment
// arithmetic, and the branded page each document prints on. No file or browser access, so the
// tests call it directly; render.mjs loads the fonts and artwork and passes them in.

/** Text already escaped or built by `html`, inserted as it is. */
export class Raw {
  /** @param {string} value */
  constructor(value) { this.value = value }
  toString() { return this.value }
}

/** @param {unknown} value */
export const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c)

/** @param {unknown} value @returns {string} */
const piece = value => value == null || value === false ? '' : value instanceof Raw ? value.value
  : Array.isArray(value) ? value.map(piece).join('') : esc(value)

/** Template tag: escapes every value except Raw ones and joins arrays. @param {TemplateStringsArray} strings @param {unknown[]} values */
export const html = (strings, ...values) => new Raw(strings.reduce((out, s, i) => out + s + (i < values.length ? piece(values[i]) : ''), ''))

/** Fails with every missing field named, so a half-filled JSON file never prints. @param {any} data @param {string[]} paths */
export function need(data, paths) {
  const missing = paths.filter(path => path.split('.').reduce((v, key) => v?.[key], data) == null)
  if (missing.length) throw new Error(`${data.type ?? 'document'}: missing ${missing.join(', ')}`)
}

// Money is held in whole cents, so 18.5 hours at $125 is exactly $2,312.50.
/** @param {number} dollars */
export const cents = dollars => {
  if (typeof dollars !== 'number' || !Number.isFinite(dollars)) throw new Error(`not an amount: ${dollars}`)
  return Math.round(dollars * 100)
}
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
/** Always with cents, for invoice lines and totals. @param {number} amountCents */
export const money = amountCents => usd.format(amountCents / 100)
/** Without cents when there are none, for prices in prose: $9,600, $125, $2,312.50. @param {number} amountCents */
export const price = amountCents => money(amountCents).replace(/\.00$/, '')
/** @param {number} dollars */
export const dollars = dollars => price(cents(dollars))

// Dates are ISO days (2027-01-15) and stay in UTC, so no time zone moves them.
/** @param {string} iso */
const day = iso => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) throw new Error(`not a YYYY-MM-DD date: ${iso}`)
  const date = new Date(`${iso}T00:00:00Z`)
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== iso) throw new Error(`not a real date: ${iso}`)
  return date
}
/** @param {string} iso */
export const longDate = iso => day(iso).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' })
/** @param {string} iso @param {number} days */
export const addDays = (iso, days) => new Date(day(iso).getTime() + days * 86_400_000).toISOString().slice(0, 10)

/**
 * An invoice's lines and totals. A line is hours (quantity × rate) or a flat amount.
 * @param {{ items: { description: string, detail?: string, quantity?: number, rate?: number, amount?: number, unit?: string }[], payments?: { amount: number }[] }} invoice
 */
export function invoiceTotals(invoice) {
  if (!invoice.items?.length) throw new Error('invoice: needs at least one item')
  const lines = invoice.items.map(item => {
    if (item.amount != null) return { ...item, flat: true, amountCents: cents(item.amount) }
    if (item.quantity == null || item.rate == null) throw new Error(`invoice: "${item.description}" needs quantity and rate, or amount`)
    return { ...item, flat: false, unit: item.unit ?? 'hr', amountCents: Math.round(item.quantity * cents(item.rate)) }
  })
  const subtotal = lines.reduce((sum, line) => sum + line.amountCents, 0)
  const paid = (invoice.payments ?? []).reduce((sum, payment) => sum + cents(payment.amount), 0)
  return { lines, subtotal, paid, balance: subtotal - paid }
}

/**
 * Splits a fixed price into its instalments. Give every instalment a percent (summing to 100; the
 * last takes the rounding) or every one an amount (summing to the price).
 * @param {number} price @param {{ label: string, percent?: number, amount?: number }[]} schedule
 */
export function instalments(price, schedule) {
  const total = cents(price)
  if (!schedule?.length) throw new Error('payment schedule: needs at least one instalment')
  if (schedule.every(s => s.percent != null)) {
    const percent = schedule.reduce((sum, s) => sum + (s.percent ?? 0), 0)
    if (Math.abs(percent - 100) > 1e-9) throw new Error(`payment schedule: percents add up to ${percent}, not 100`)
    const parts = schedule.map(s => ({ ...s, amountCents: Math.round(total * (s.percent ?? 0) / 100) }))
    parts[parts.length - 1].amountCents += total - parts.reduce((sum, p) => sum + p.amountCents, 0)
    return parts
  }
  if (schedule.every(s => s.amount != null)) {
    const parts = schedule.map(s => ({ ...s, amountCents: cents(s.amount ?? 0) }))
    const sum = parts.reduce((all, p) => all + p.amountCents, 0)
    if (sum !== total) throw new Error(`payment schedule: instalments add up to ${money(sum)}, not ${money(total)}`)
    return parts
  }
  throw new Error('payment schedule: give every instalment a percent, or every one an amount')
}

/**
 * @typedef {{ name: string, email: string, phone: string, website: string, location: string, tagline: string, entity: string }} Sender
 * @typedef {{ body: string, display: string, mono: string, mark: string, ink: string }} Assets data: URIs
 * @typedef {{ sender: Sender, terms: Record<string, any>, assets: Assets }} Context
 */

/** The client's name and postal lines, for a "Bill to" or "Prepared for" block. @param {any} client */
export const clientBlock = client => html`<p><strong>${client.name}</strong>${client.attention ? html`<br>${client.attention}` : ''}${(client.address ?? []).map((/** @type {string} */ line) => html`<br>${line}`)}${client.email ? html`<br>${client.email}` : ''}</p>`

/** Signature lines for both parties. @param {Context} ctx @param {any} client */
export const signatures = (ctx, client) => html`<section class="sign" aria-label="Signatures">
  <div><p class="label">Consultant</p><div class="line"></div><p class="cap">Signature</p>
    <p><strong>${ctx.sender.name}</strong><br>${ctx.sender.email}</p><div class="line"></div><p class="cap">Date</p></div>
  <div><p class="label">Client: ${client.name}</p><div class="line"></div><p class="cap">Signature</p>
    ${client.signer?.name ? html`<p><strong>${client.signer.name}</strong>${client.signer.title ? html`, ${client.signer.title}` : ''}<br>${client.signer.email ?? client.email ?? ''}</p>`
      : html`<div class="line short"></div><p class="cap">Name and title</p>`}
    <div class="line"></div><p class="cap">Date</p></div>
</section>`

/**
 * The running footer Chromium prints in the bottom margin of every page. With `ink`, a strip of the
 * ink art sits above it, in the margin, where it can never cover the text.
 * @param {Context} ctx @param {string} label @param {boolean} ink
 */
export const footer = (ctx, label, ink) => `<div style="width:100%;margin:0 0.65in;font:400 6.5pt/1 Helvetica,Arial,sans-serif;color:#465064;-webkit-print-color-adjust:exact">
  ${ink ? `<img src="${ctx.assets.ink}" alt="" style="display:block;width:3.6in;height:.3in;margin:0 0 6pt auto;opacity:.45">` : ''}
  <div style="display:flex;justify-content:space-between"><span>${esc(ctx.sender.name)} · ${esc(ctx.sender.email)} · ${esc(ctx.sender.website.replace(/^https?:\/\//, ''))}</span>
  <span>${esc(label)} · Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div></div>`

/**
 * A whole document: fonts, the masthead with the PF mark and the three ink bands, then the body.
 * @param {Context} ctx @param {{ title: string, kind: string, number?: string, body: Raw }} doc
 */
export function page(ctx, doc) {
  const { assets: a, sender } = ctx
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(doc.title)}</title><style>
@font-face { font-family: Body; src: url('${a.body}'); font-weight: 100 900; }
@font-face { font-family: Display; src: url('${a.display}'); font-weight: 100 900; }
@font-face { font-family: Mono; src: url('${a.mono}'); font-weight: 100 900; }
@page { size: Letter; margin: 0.6in 0.65in 0.7in; }
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; color: #0e1422; font: 9.5pt/1.5 Body, sans-serif; }
a { color: inherit; text-decoration: none; }
p { margin: 0 0 6pt; }
.masthead { display: flex; justify-content: space-between; align-items: flex-end; gap: 24pt; }
.who { display: flex; flex: none; align-items: center; gap: 10pt; }
.who img { width: 38pt; height: 38pt; display: block; }
.who .name { margin: 0; font: 900 22pt/.88 Display, sans-serif; text-transform: uppercase; letter-spacing: .01em; }
.who .tag { margin: 5pt 0 0; font: 400 6.5pt/1.3 Mono, monospace; color: #465064; white-space: nowrap; }
.what { text-align: right; }
.what .kind { margin: 0; font: 900 25pt/.88 Display, sans-serif; text-transform: uppercase; }
.what .no { margin: 5pt 0 0; font: 500 7.5pt/1.3 Mono, monospace; color: #465064; }
.bands { margin: 10pt 0 16pt; }
.bands i { display: block; height: 1.5pt; margin-top: 1.5pt; }
.bands i:nth-child(1) { background: #8055aa; } .bands i:nth-child(2) { background: #ca5148; } .bands i:nth-child(3) { background: #d29528; }
h2 { margin: 16pt 0 5pt; font: 800 12.5pt/1.1 Display, sans-serif; text-transform: uppercase; letter-spacing: .03em; break-after: avoid; }
h3 { margin: 11pt 0 3pt; font: 700 9.5pt/1.35 Body, sans-serif; break-after: avoid; }
ul, ol { margin: 0 0 6pt; padding-left: 14pt; } li { margin: 0 0 3pt; }
ol.alpha { list-style: none; padding-left: 18pt; counter-reset: alpha; }
ol.alpha > li { counter-increment: alpha; position: relative; }
ol.alpha > li::before { content: "(" counter(alpha, lower-alpha) ")"; position: absolute; left: -18pt; }
.label { margin: 0 0 3pt; font: 500 6.5pt/1.3 Mono, monospace; text-transform: uppercase; letter-spacing: .08em; color: #465064; }
.dim { color: #465064; } .mono { font-family: Mono, monospace; }
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 18pt; }
.facts { display: grid; grid-template-columns: auto 1fr; gap: 2pt 12pt; margin: 0; }
.facts dt { font: 500 6.5pt/1.9 Mono, monospace; text-transform: uppercase; letter-spacing: .08em; color: #465064; }
.facts dd { margin: 0; }
table { width: 100%; border-collapse: collapse; margin: 4pt 0 8pt; }
th { text-align: left; font: 500 6.5pt/1.3 Mono, monospace; text-transform: uppercase; letter-spacing: .08em; color: #465064; padding: 0 6pt 5pt 0; border-bottom: 1pt solid #0e1422; }
td { vertical-align: top; padding: 6pt 6pt 6pt 0; border-bottom: .5pt solid rgb(14 20 34 / .18); }
th:last-child, td:last-child { padding-right: 0; }
.num { text-align: right; white-space: nowrap; } td.num, span.num { font: 400 8.5pt/1.5 Mono, monospace; }
tr { break-inside: avoid; }
.conspicuous { font-weight: 700; }
.sign { display: grid; grid-template-columns: 1fr 1fr; gap: 30pt; margin-top: 22pt; break-inside: avoid; }
.sign .line { height: 30pt; border-bottom: .75pt solid #0e1422; } .sign .line.short { height: 22pt; }
.sign .cap { margin: 2pt 0 8pt; font: 400 6.5pt/1.3 Mono, monospace; color: #465064; }
</style></head><body>
<header class="masthead">
  <div class="who"><img src="${a.mark}" alt="PF"><div><p class="name">${esc(sender.name)}</p><p class="tag">${esc(sender.tagline)}<br>${esc(sender.location)} · ${esc(sender.email)} · ${esc(sender.phone)}</p></div></div>
  <div class="what"><h1 class="kind">${esc(doc.kind)}</h1>${doc.number ? `<p class="no">${esc(doc.number)}</p>` : ''}</div>
</header>
<div class="bands" aria-hidden="true"><i></i><i></i><i></i></div>
${doc.body}
</body></html>`
}
