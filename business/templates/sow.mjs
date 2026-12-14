// @ts-check
// A statement of work: one project under a signed services agreement, priced fixed or hourly.
import { cents, dollars, html, instalments, longDate, money, need, page, price, signatures } from '../lib.mjs'

/** @param {any} fees @param {Record<string, any>} t */
function feeTerms(fees, t) {
  if (fees.kind === 'fixed') {
    need({ type: 'sow', fees }, ['fees.price', 'fees.schedule'])
    return html`<p>Fixed price: <strong>${dollars(fees.price)}</strong>, invoiced in these instalments, each due ${t.paymentTermsDays} days after its invoice:</p>
<table><thead><tr><th>Instalment</th><th class="num">Amount</th></tr></thead>
<tbody>${instalments(fees.price, fees.schedule).map(part => html`<tr><td>${part.label}</td><td class="num">${money(part.amountCents)}</td></tr>`)}</tbody></table>`
  }
  if (fees.kind === 'hourly') {
    need({ type: 'sow', fees }, ['fees.rate'])
    const [low, high] = fees.estimate ?? []
    const cost = (/** @type {number} */ hours) => price(Math.round(hours * cents(fees.rate)))
    return html`<ul>
<li>Rate: <strong>${dollars(fees.rate)} an hour</strong>, invoiced ${fees.billing ?? t.billingCycle} with the hours worked and due ${t.paymentTermsDays} days after each invoice.</li>
${low != null ? html`<li>Estimate: ${low === high || high == null ? `${low} hours (${cost(low)})` : `${low} to ${high} hours (${cost(low)} to ${cost(high)})`}. This is an estimate, not a fixed price. Consultant will tell Client before the hours pass ${high ?? low}.</li>` : ''}
${fees.limit ? html`<li>Limit: no more than ${fees.limit} without Client’s written approval.</li>` : ''}
</ul>`
  }
  throw new Error('sow: fees.kind must be "fixed" or "hourly"')
}

/** @param {any} data @param {import('../lib.mjs').Context} ctx */
export function sow(data, ctx) {
  need(data, ['number', 'date', 'agreement', 'client.name', 'project', 'deliverables', 'fees.kind'])
  const t = ctx.terms, client = data.client
  /** @type {[string, unknown][]} */
  const sections = [
    ['Background', (data.background ?? []).map((/** @type {string} */ p) => html`<p>${p}</p>`)],
    ['Deliverables', html`<table><thead><tr><th>Deliverable</th><th>Accepted when</th></tr></thead><tbody>${data.deliverables.map((/** @type {any} */ d) => html`<tr>
      <td><strong>${d.name}</strong>${d.detail ? html`<br>${d.detail}` : ''}</td><td>${d.acceptance ?? 'Client accepts it under the agreement.'}</td></tr>`)}</tbody></table>`],
    ['Not included', data.excluded?.length ? html`<ul>${data.excluded.map((/** @type {string} */ x) => html`<li>${x}</li>`)}</ul><p>Work outside this list and the deliverables above is a change under the agreement.</p>` : null],
    ['Assumptions and Client’s part', data.assumptions?.length ? html`<ul>${data.assumptions.map((/** @type {string} */ x) => html`<li>${x}</li>`)}</ul>` : null],
    ['Schedule', html`<p>Work starts on ${longDate(data.start ?? data.date)}. Dates assume Client reviews work within ${t.reviewDays} business days.</p>
${data.milestones?.length ? html`<table><thead><tr><th>Milestone</th><th class="num">Target date</th></tr></thead><tbody>${data.milestones.map((/** @type {any} */ m) => html`<tr><td>${m.name}</td><td class="num">${longDate(m.date)}</td></tr>`)}</tbody></table>` : ''}`],
    ['Fees', feeTerms(data.fees, t)],
    ['Contacts', html`<dl class="facts"><dt>Client</dt><dd>${data.contacts?.client ?? `${client.signer?.name ?? client.name}, ${client.email ?? ''}`}</dd><dt>Consultant</dt><dd>${ctx.sender.name}, ${ctx.sender.email}, ${ctx.sender.phone}</dd></dl>`],
    ['Other terms', data.otherTerms?.length ? html`<ul>${data.otherTerms.map((/** @type {string} */ x) => html`<li>${x}</li>`)}</ul>` : null],
  ]
  const shown = sections.filter(([, content]) => content != null && !(Array.isArray(content) && !content.length))
  const body = html`
<p>This statement of work (“SOW”) for <strong>${data.project}</strong> is made under the services agreement dated ${longDate(data.agreement)} between ${ctx.sender.name} (“Consultant”) and ${client.name} (“Client”). That agreement’s terms apply to it.</p>
${shown.map(([title, content], i) => html`<section><h3>${i + 1}. ${title}</h3>${content}</section>`)}
${signatures(ctx, client)}`
  return page(ctx, { title: `${data.number}: ${data.project}, ${client.name}`, kind: 'Statement of work', number: `${data.number} · ${longDate(data.date)}`, body })
}
