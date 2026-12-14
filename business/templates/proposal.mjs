// @ts-check
// A proposal: the problem, the plan and the price, sent before an agreement and SOW.
import { addDays, cents, clientBlock, dollars, html, longDate, need, page, price as whole } from '../lib.mjs'

/** @param {any} option */
const price = option => {
  if (option.price != null) return html`<strong>${dollars(option.price)}</strong><br><span class="dim">fixed price</span>`
  if (option.rate == null) throw new Error(`proposal: option "${option.name}" needs a price or a rate`)
  const [low, high] = option.hours ?? []
  const cost = (/** @type {number} */ hours) => whole(Math.round(hours * cents(option.rate)))
  const range = low == null ? '' : high == null || high === low ? `about ${low} hours, ${cost(low)}` : `${low} to ${high} hours, ${cost(low)} to ${cost(high)}`
  return html`<strong>${dollars(option.rate)} an hour</strong>${range ? html`<br><span class="dim">${range}</span>` : ''}`
}

/** @param {string[] | undefined} items */
const list = items => items?.length ? html`<ul>${items.map(item => html`<li>${item}</li>`)}</ul>` : null

/** @param {any} data @param {import('../lib.mjs').Context} ctx */
export function proposal(data, ctx) {
  need(data, ['date', 'client.name', 'project', 'summary', 'options'])
  const t = ctx.terms
  /** @type {[string, unknown][]} */
  const sections = [
    ['What you need', data.summary.map((/** @type {string} */ p) => html`<p>${p}</p>`)],
    ['What I will do', data.approach?.length ? html`<ol>${data.approach.map((/** @type {any} */ step) => html`<li><strong>${step.title}.</strong> ${step.detail}</li>`)}</ol>` : null],
    ['What you get', list(data.deliverables)],
    ['Timeline', data.timeline?.length ? html`<dl class="facts timeline">${data.timeline.map((/** @type {any} */ row) => html`<dt>${row.when}</dt><dd>${row.what}</dd>`)}</dl>` : null],
    ['Price', html`<table><thead><tr><th>Option</th><th>What it covers</th><th class="price">Price</th></tr></thead><tbody>${data.options.map((/** @type {any} */ option) => html`<tr>
      <td><strong>${option.name}</strong></td><td>${option.detail ?? ''}</td><td class="price">${price(option)}</td></tr>`)}</tbody></table>
      <p class="dim">Invoices are due ${t.paymentTermsDays} days after issue. Hosting, licences and model or API usage are billed to you directly by their providers.</p>`],
    ['Not included', list(data.excluded)],
    ['Next steps', list(data.nextSteps)],
  ]
  const shown = sections.filter(([, content]) => content != null && !(Array.isArray(content) && !content.length))
  const body = html`
<div class="grid">
  <div><p class="label">Prepared for</p>${clientBlock(data.client)}</div>
  <dl class="facts"><dt>Project</dt><dd><strong>${data.project}</strong></dd><dt>Date</dt><dd>${longDate(data.date)}</dd><dt>Valid until</dt><dd>${longDate(data.validUntil ?? addDays(data.date, 30))}</dd></dl>
</div>
${shown.map(([title, content]) => html`<section><h2>${title}</h2>${content}</section>`)}
<p class="close">Questions, or ready to go ahead? Email <strong>${ctx.sender.email}</strong> or call ${ctx.sender.phone}.</p>
<style>.timeline dt { min-width: 64pt; } .close { margin-top: 16pt; } td:first-child { white-space: nowrap; } .price { text-align: right; } td.price .dim { font-size: 8pt; }</style>`
  return page(ctx, { title: `Proposal for ${data.client.name}: ${data.project}`, kind: 'Proposal', number: data.number ?? longDate(data.date), body })
}
