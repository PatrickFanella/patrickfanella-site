// @ts-check
// A mutual nondisclosure agreement, for talks before any work is agreed.
import { html, longDate, need, page, signatures } from '../lib.mjs'
import { clauseList, confidentiality, general } from './clauses.mjs'

/** @param {any} data @param {import('../lib.mjs').Context} ctx */
export function nda(data, ctx) {
  need(data, ['effective', 'client.name', 'client.entity', 'client.email', 'purpose'])
  const t = ctx.terms, client = data.client
  const years = t.ndaDisclosureYears
  /** @type {[string, import('../lib.mjs').Raw][]} */
  const sections = [
    ['Purpose', html`<p>The parties want to share information in order to ${data.purpose} (the “Purpose”).</p>`],
    ['Confidentiality', clauseList(confidentiality(t, { shared: 'for the Purpose', use: 'for the Purpose', ends: 'the discloser asks', after: 'each disclosure' }))],
    ['No licence or commitment', html`<p>Sharing information grants no licence or other right to it, except to use it for the Purpose. Information is shared “as is”, without warranty. Neither party has to share any particular information or enter into any further agreement.</p>`],
    ['Term', html`<p>This Agreement covers information shared within ${years} ${years === 1 ? 'year' : 'years'} of the Effective Date. Either party may end it sooner by written notice; information already shared stays protected for the full period in section 2.</p>`],
    ['Remedies', html`<p>Unauthorised use or disclosure of Confidential Information may cause harm that money cannot fully repair, so the discloser may seek an injunction in addition to any other remedy.</p>`],
    ['General', clauseList(general(t))],
  ]
  const body = html`
<p>This mutual nondisclosure agreement (the “Agreement”) takes effect on ${longDate(data.effective)} (the “Effective Date”) between <strong>${ctx.sender.name}</strong>, ${ctx.sender.entity} (“Consultant”), and <strong>${client.name}</strong>, ${client.entity}${client.address?.length ? `, of ${client.address.join(', ')}` : ''} (“Client”). Each party may be the discloser or the recipient.</p>
${sections.map(([title, content], i) => html`<section><h3>${i + 1}. ${title}</h3>${content}</section>`)}
${signatures(ctx, client)}`
  return page(ctx, { title: `Mutual NDA between ${ctx.sender.name} and ${client.name}`, kind: 'Nondisclosure agreement', number: `Mutual · effective ${longDate(data.effective)}`, body })
}
