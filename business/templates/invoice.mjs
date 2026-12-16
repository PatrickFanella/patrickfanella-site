// @ts-check
import { addDays, cents, clientBlock, html, invoiceTotals, longDate, money, need, page } from '../lib.mjs'

/** @param {any} data @param {import('../lib.mjs').Context} ctx */
export function invoice(data, ctx) {
  need(data, ['number', 'issued', 'client.name', 'items'])
  const t = ctx.terms
  const paymentTermsDays = t.paymentTermsDays
  if (!Number.isInteger(paymentTermsDays) || paymentTermsDays < 0)
    throw new Error('invoice: paymentTermsDays must be a whole number of days')
  const lateFeePercentPerMonth = data.lateFeePercentPerMonth ?? t.lateFeePercentPerMonth
  if (data.applyLateFee === true && (!Number.isFinite(lateFeePercentPerMonth) || lateFeePercentPerMonth <= 0))
    throw new Error('invoice: lateFeePercentPerMonth must be greater than zero when late fees apply')
  const due = data.due ?? addDays(data.issued, paymentTermsDays)
  const { lines, subtotal, paid, balance } = invoiceTotals(data)
  const settled = balance <= 0
  const showRates = lines.some((line) => !line.flat)
  const stripe = !!(data.checkoutQR || data.redactedQR)
  const facts = [
    ['Issued', longDate(data.issued)],
    ['Due', settled ? 'Paid' : longDate(due)],
    data.due ? null : ['Terms', `Net ${paymentTermsDays}`],
    data.period ? ['Period', `${longDate(data.period.from)} to ${longDate(data.period.to)}`] : null,
    data.reference ? ['For', data.reference] : null,
    data.purchaseOrder ? ['PO', data.purchaseOrder] : null,
  ].filter(Boolean)
  const body = html`
    <div class="grid">
      <div>
        <p class="label">Bill to</p>
        ${clientBlock(data.client)}
      </div>
      <dl class="facts">
        ${facts.map(
          (fact) =>
            html`<dt>${fact?.[0]}</dt><dd>${fact?.[1]}</dd>`,
        )}
      </dl>
    </div>
    <table>
      <thead>
        <tr>
          <th>Description</th>
          ${showRates ? html`<th class="num">Qty</th><th class="num">Rate</th>` : ''}
          <th class="num">Amount</th>
        </tr>
      </thead>
      <tbody>
        ${lines.map(
          (line) =>
            html`<tr>
              <td>
                <strong>${line.description}</strong>${line.detail ? html`<br /><span class="dim">${line.detail}</span>` : ''}
              </td>
              ${showRates ? html`<td class="num">${line.flat ? '—' : `${line.quantity} ${line.unit}`}</td>
                <td class="num">${line.flat ? '—' : money(cents(line.rate ?? 0))}</td>` : ''}
              <td class="num">${money(line.amountCents)}</td>
            </tr>`,
        )}
      </tbody>
    </table>
    <div class="totals">
      ${
        paid
          ? html`<p><span class="label">Subtotal</span><span class="num">${money(subtotal)}</span></p>
              ${(data.payments ?? []).map((/** @type {any} */ p) => html`<p><span class="label">Paid ${longDate(p.date)}${p.method ? `, ${p.method}` : ''}</span><span class="num">−${money(cents(p.amount))}</span></p>`)}`
          : ''
      }
      <p class="due">
        <span class="label">${settled ? 'Balance' : 'Balance due'}</span
        ><span class="amount">${money(Math.max(balance, 0))}</span>
      </p>
      ${settled ? html`<p class="stamp">Paid in full</p>` : ''}
    </div>
    ${
      data.notes
        ? html`<p class="label">Notes</p>
            <p>${data.notes}</p>`
        : ''
    }
    <div class="closing">
      ${
        settled
          ? ''
          : html`<section class="pay">
              <div>
                <p class="label">How to pay</p>
                ${data.paymentLink && /^https:\/\//i.test(data.paymentLink) ? html`<p class="pay-link">
                  <strong>${data.redacted ? 'Online payment details removed' : stripe ? 'Pay online securely via Stripe' : 'Pay online'}</strong>
                  ${stripe && !data.redacted ? html`<br />Use the link or scan the QR code to pay by ACH bank transfer (preferred) or card.` : ''}
                  <br />${data.redacted ? html`<span>${data.paymentLink}</span>` : html`<a href="${data.paymentLink}">${data.paymentLink}</a>`}
                </p>` : ''}
                ${(data.paymentInstructions ?? t.paymentInstructions).map((/** @type {string} */ line, /** @type {number} */ i) =>
                  html`<p>${data.paymentLabels?.[i] ? html`<strong>${data.paymentLabels[i]}</strong> · ` : ''}${line}</p>`)}
                <p>Please reference invoice <strong>${data.number}</strong> with your payment.</p>
                ${data.payment?.notice ? html`<p class="dim"><em>For your security, verify any changes to payment instructions using a phone number you already have for me.</em></p>` : ''}
                ${data.agreement ? html`<p>This invoice is issued under the Consulting Agreement dated ${longDate(data.agreement)}.</p>` : ''}
                ${data.applyLateFee === true ? html`<p>A balance unpaid after its due date accrues ${lateFeePercentPerMonth}% a month.</p>` : ''}
              </div>
              ${data.redactedQR ? html`<div class="qr-placeholder">QR code removed</div>` :
                data.checkoutQR && /^data:image\/png;base64,/.test(data.checkoutQR) ? html`<img src="${data.checkoutQR}" width="112" height="112" alt="Scan to pay invoice" />` : ''}
            </section>`
      }
      <p class="thanks">Thank you.</p>
    </div>
    <style>
      body {
        display: flex;
        flex-direction: column;
        min-height: 9.65in;
      }
      body > * {
        flex-shrink: 0;
      }
      .facts {
        align-items: first baseline;
      }
      .facts dt {
        line-height: 1.4;
      }
      .facts dd {
        overflow-wrap: anywhere;
      }
      .closing {
        margin-top: auto;
        break-inside: avoid;
      }
      table {
        margin-top: 16pt;
      }
      .totals {
        margin: 4pt 0 18pt auto;
        width: 3.1in;
      }
      .totals p {
        display: flex;
        justify-content: space-between;
        column-gap: 14pt;
        flex-wrap: wrap;
        align-items: baseline;
        margin: 0 0 3pt;
      }
      .totals .label {
        margin: 0;
      }
      .totals .due {
        margin-top: 16pt;
        align-items: center;
        padding-top: 6pt;
        border-top: 1pt solid #0e1422;
      }
      .totals .amount {
        margin-left: auto;
        font:
          900 24pt/1 Display,
          sans-serif;
      }
      .stamp {
        justify-content: flex-end !important;
        margin-top: 6pt !important;
        font:
          800 11pt/1 Display,
          sans-serif;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        color: #ca5148;
      }
      .pay {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: 12pt;
        padding-top: 10pt;
        border-top: 1pt solid #465064;
        overflow-wrap: anywhere;
        break-inside: avoid;
      }
      .pay p {
        margin: 0 0 4pt;
      }
      .qr-placeholder {
        width: 112px;
        height: 112px;
        display: grid;
        place-items: center;
        border: 1pt dashed #465064;
        color: #465064;
        font: 8pt Mono, monospace;
      }
      .pay-link span, .pay-link a {
        color: #174797;
        text-decoration: underline;
        text-underline-offset: 2px;
        font-size: 8.5pt;
        overflow-wrap: anywhere;
        word-break: break-word;
      }
      .pay-link {
        margin-block: 7pt;
      }
      .thanks {
        margin: 10pt 0 0;
        font:
          800 12pt/1 Display,
          sans-serif;
        text-transform: uppercase;
        letter-spacing: 0.03em;
      }
    </style>`
  return page(ctx, {
    title: `Invoice ${data.number} from ${ctx.sender.name}`,
    kind: 'Invoice',
    number: `No. ${data.number}`,
    body,
  })
}
