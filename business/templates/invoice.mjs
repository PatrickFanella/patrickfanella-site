// @ts-check
import { addDays, cents, clientBlock, html, invoiceTotals, longDate, money, need, page } from '../lib.mjs'

/** @param {any} data @param {import('../lib.mjs').Context} ctx */
export function invoice(data, ctx) {
  need(data, ['number', 'issued', 'client.name', 'items'])
  const t = ctx.terms
  const paymentTermsDays = t.paymentTermsDays
  if (!Number.isInteger(paymentTermsDays) || paymentTermsDays < 0) throw new Error('invoice: paymentTermsDays must be a whole number of days')
  const lateFeePercentPerMonth = data.lateFeePercentPerMonth ?? t.lateFeePercentPerMonth
  if (data.applyLateFee === true && (!Number.isFinite(lateFeePercentPerMonth) || lateFeePercentPerMonth <= 0))
    throw new Error('invoice: lateFeePercentPerMonth must be greater than zero when late fees apply')
  const due = data.due ?? addDays(data.issued, paymentTermsDays)
  const { lines, subtotal, paid, balance } = invoiceTotals(data)
  const settled = balance <= 0
  const facts = [
    ['Invoice', data.number],
    ['Issued', longDate(data.issued)],
    ['Due', settled ? 'Paid' : longDate(due)],
    data.due ? null : ['Terms', `Net ${paymentTermsDays}`],
    data.period ? ['Period', `${longDate(data.period.from)} to ${longDate(data.period.to)}`] : null,
    data.reference ? ['For', data.reference] : null,
    data.purchaseOrder ? ['PO', data.purchaseOrder] : null,
  ].filter(Boolean)
  const body = html`
<div class="grid">
  <div><p class="label">Bill to</p>${clientBlock(data.client)}</div>
  <dl class="facts">${facts.map(fact => html`<dt>${fact?.[0]}</dt><dd>${fact?.[1]}</dd>`)}</dl>
</div>
<table>
  <thead><tr><th>Description</th><th class="num">Qty</th><th class="num">Rate</th><th class="num">Amount</th></tr></thead>
  <tbody>${lines.map(line => html`<tr>
    <td>${line.description}${line.detail ? html`<br><span class="dim">${line.detail}</span>` : ''}</td>
    <td class="num">${line.flat ? '' : `${line.quantity} ${line.unit}`}</td>
    <td class="num">${line.flat ? '' : money(cents(line.rate ?? 0))}</td>
    <td class="num">${money(line.amountCents)}</td></tr>`)}
  </tbody>
</table>
<div class="totals">
  ${paid ? html`<p><span class="label">Subtotal</span><span class="num">${money(subtotal)}</span></p>
  ${(data.payments ?? []).map((/** @type {any} */ p) => html`<p><span class="label">Paid ${longDate(p.date)}${p.method ? `, ${p.method}` : ''}</span><span class="num">−${money(cents(p.amount))}</span></p>`)}` : ''}
  <p class="due"><span class="label">${settled ? 'Balance' : 'Balance due'}</span><span class="amount">${money(Math.max(balance, 0))}</span></p>
  ${settled ? html`<p class="stamp">Paid in full</p>` : ''}
</div>
${settled ? '' : html`<section class="pay">
  ${data.checkoutQR && /^data:image\/png;base64,/.test(data.checkoutQR) ? html`<img src="${data.checkoutQR}" width="100" height="100" style="float:right" alt="Scan to pay invoice">` : ''}
  <p class="label">How to pay</p>
  ${(data.paymentInstructions ?? t.paymentInstructions).map((/** @type {string} */ line) => html`<p>${line}</p>`)}
  ${data.paymentLink && /^https:\/\//i.test(data.paymentLink) ? html`<p><a href="${data.paymentLink}">Pay online${data.checkoutQR ? ' with Stripe' : ''}</a>${data.checkoutQR ? ' · Scan the QR code or click the link.' : ' · ' + data.paymentLink}</p>` : ''}
  <p>Please put invoice ${data.number} on the payment.${data.agreement ? ` This invoice is issued under our services agreement dated ${longDate(data.agreement)}.` : ''}${data.applyLateFee === true ? ` A balance unpaid after its due date accrues ${lateFeePercentPerMonth}% a month.` : ''}</p>
</section>`}
${data.notes ? html`<p class="label">Notes</p><p>${data.notes}</p>` : ''}
<p class="thanks">Thank you.</p>
<style>
table { margin-top: 16pt; }
.totals { margin: 4pt 0 18pt auto; width: 3.1in; }
.totals p { display: flex; justify-content: space-between; align-items: baseline; margin: 0 0 3pt; }
.totals .label { margin: 0; }
.totals .due { margin-top: 6pt; padding-top: 6pt; border-top: 1pt solid #0e1422; }
.totals .amount { font: 900 24pt/1 Display, sans-serif; }
.stamp { justify-content: flex-end !important; margin-top: 6pt !important; font: 800 11pt/1 Display, sans-serif; text-transform: uppercase; letter-spacing: .08em; color: #ca5148; }
.pay { display: flow-root; max-width: 5.5in; overflow-wrap: anywhere; break-inside: avoid; }
.pay p { margin: 0 0 4pt; }
.thanks { margin-top: 18pt; font: 800 12pt/1 Display, sans-serif; text-transform: uppercase; letter-spacing: .03em; }
</style>`
  return page(ctx, { title: `Invoice ${data.number} from ${ctx.sender.name}`, kind: 'Invoice', number: `No. ${data.number}`, body })
}
