// @ts-check
// The services agreement: the standing terms each statement of work is signed under.
import { dollars, html, longDate, need, page, signatures } from '../lib.mjs'
import { clauseList, confidentiality, general } from './clauses.mjs'

// Section order. Cross-references are built from it, so moving a section renumbers them too.
const order = ['sow', 'changes', 'fees', 'client', 'acceptance', 'ownership', 'confidentiality', 'ai', 'publicity', 'warranties', 'liability', 'contractor', 'term', 'general']
/** @param {string} key */
const sec = key => `section ${order.indexOf(key) + 1}`

/** @param {any} data @param {import('../lib.mjs').Context} ctx */
export function agreement(data, ctx) {
  need(data, ['effective', 'client.name', 'client.entity', 'client.email'])
  const t = ctx.terms, client = data.client
  /** @type {Record<string, [string, import('../lib.mjs').Raw]>} */
  const sections = {
    sow: ['Statements of work', html`<p>Consultant will provide the services described in statements of work (each an “SOW”) that both parties sign. Each SOW sets out the work, deliverables, schedule and fees for one project and is governed by this Agreement. If an SOW conflicts with this Agreement, this Agreement controls, unless the SOW names the section of this Agreement it changes.</p>`],
    changes: ['Changes', html`<p>Either party may propose a change to an SOW’s scope, schedule or fees. A change takes effect only when both parties agree to it in writing; email is enough. Consultant will not bill for work outside an SOW until Client approves it in writing. Approved work outside an SOW is billed at the SOW’s hourly rate or, if it has none, at ${dollars(t.standardHourlyRate)} an hour.</p>`],
    fees: ['Fees and payment', clauseList([
      ['Fees', html`Client will pay the fees set in each SOW: a fixed price, an hourly rate, or both. Hourly work is invoiced ${t.billingCycle} with the hours worked. Fixed-price work is invoiced on the schedule in the SOW.`],
      ['Due date', html`Invoices are due ${t.paymentTermsDays} days after the invoice date. A late payment accrues interest of ${t.lateFeePercentPerMonth}% a month, or the highest rate the law allows if that is lower, from its due date until it is paid.`],
      ['Pausing work', html`If an invoice is more than ${t.suspendAfterDays} days overdue, Consultant may pause work after telling Client in writing. Deadlines move by the length of the pause.`],
      ['Third-party costs', html`Client buys the hosting, software licences, model and API usage, and other third-party services its project uses, in its own name, unless the SOW says otherwise. Consultant’s other expenses are reimbursed at cost, and only if Client approves them in writing in advance.`],
      ['Taxes', html`Fees do not include sales, use or similar taxes. Client pays any such taxes on the services, other than taxes on Consultant’s income.`],
    ])],
    client: ['Client’s part', html`<p>Client will give Consultant timely access to the people, information, systems and accounts the work needs, and will answer questions and review work within ${t.reviewDays} business days unless the SOW sets other times. When a delay on Client’s side holds up the work, the schedule moves by the length of the delay. Client keeps backups of its own systems and data and decides which changes go to production.</p>`],
    acceptance: ['Acceptance', html`<p>Client has ${t.acceptanceDays} business days after a fixed-price deliverable is delivered to test it against the SOW’s acceptance criteria, and either accept it or tell Consultant in writing how it fails them. Consultant will correct the failures and deliver it again, and the review period starts again. A deliverable is accepted when Client accepts it, when the review period ends without a written rejection, or when Client uses it in production, whichever comes first.</p>`],
    ownership: ['Ownership', clauseList([
      ['Deliverables', html`When Client has paid all fees for a deliverable, Consultant assigns to Client all rights, title and interest, including intellectual property rights, in that deliverable, except Consultant Materials.`],
      ['Consultant Materials', html`“Consultant Materials” are tools, code, libraries, templates, methods and know-how that Consultant created before or apart from this Agreement and that are not specific to Client. Consultant keeps ownership of them. Where Consultant Materials are part of a deliverable, Consultant grants Client a perpetual, worldwide, non-exclusive, royalty-free, transferable licence to use, copy and modify them as part of that deliverable.`],
      ['Open source', html`Open-source components in a deliverable stay under their own licences. Consultant will not include a component whose licence would require Client to publish its own source code without Client’s written approval.`],
      ['Know-how', html`Each party may use the general skills and knowledge it gains from the work, provided it does not disclose the other’s Confidential Information.`],
    ])],
    confidentiality: ['Confidentiality', clauseList(confidentiality(t, {
      shared: 'in connection with this Agreement', use: 'to perform or receive the services', ends: 'this Agreement ends, or earlier when the discloser asks', after: 'this Agreement ends',
      extra: [['Credentials', html`Consultant will keep Client’s passwords, keys and other credentials in an encrypted password manager or secret store, and will stop using them when the work ends.`]],
    }))],
    ai: ['AI tools', html`<p>Consultant may use AI tools, such as coding assistants, in the work. Consultant will enter Client’s Confidential Information only into tools whose terms bar the provider from training models on it, and will review, test and take responsibility for any output used in a deliverable as for Consultant’s own work. An SOW may forbid or limit particular tools.</p>`],
    publicity: ['Publicity', data.portfolio
      ? html`<p>Consultant may name Client as a client and describe the work in general terms, without Confidential Information, in a portfolio, résumé or proposal. Client may withdraw this permission in writing at any time; Consultant will then make no new mentions.</p>`
      : html`<p>Consultant will not name Client or describe the work in public without Client’s written permission.</p>`],
    warranties: ['Warranties', clauseList([
      ['Workmanship', html`Consultant will perform the services in a professional and workmanlike manner, consistent with generally accepted industry standards.`],
      ['Corrections', html`For ${t.warrantyDays} days after a fixed-price deliverable is accepted, Consultant will correct at no charge any failure to meet the SOW’s acceptance criteria that Client reports in writing. Client’s only remedy for such a failure is that correction or, if Consultant cannot make it, a refund of the fees paid for that deliverable.`],
      ['Disclaimer', html`<span class="conspicuous">Except as this section states, the services and deliverables are provided “as is”, and Consultant disclaims all other warranties, express or implied, including warranties of merchantability, fitness for a particular purpose and non-infringement. Consultant does not warrant that software will be free of errors or that output from AI models will be accurate.</span>`],
    ])],
    liability: ['Limitation of liability', html`<p class="conspicuous">Neither party is liable to the other for indirect, incidental, special, consequential or punitive damages, or for lost profits, revenue or data, even if told they were possible. Each party’s total liability arising from this Agreement is limited to the fees paid and payable under the SOW the claim arises from in the 12 months before the event that caused it. These limits do not apply to Client’s duty to pay fees, or to liability for fraud, gross negligence or wilful misconduct.</p>`],
    contractor: ['Independent contractor', html`<p>Consultant is an independent contractor, not an employee, partner or agent of Client, and neither party may bind the other. Consultant decides how, when and where to do the work, consistent with the SOW; uses Consultant’s own equipment; pays Consultant’s own taxes; and receives no employee benefits. Consultant may work for others during this Agreement if doing so does not breach ${sec('confidentiality')}. Consultant will use subcontractors only with Client’s written approval and is responsible for their work.</p>`],
    term: ['Term and termination', clauseList([
      ['Term', html`This Agreement starts on the Effective Date and continues until either party ends it. Ending this Agreement ends every SOW under it.`],
      ['For convenience', html`Either party may end this Agreement or an SOW for any reason by giving ${t.terminationNoticeDays} days’ written notice.`],
      ['For breach', html`Either party may end this Agreement at once by written notice if the other materially breaches it and does not cure the breach within ${t.cureDays} days of written notice describing it.`],
      ['Final payment', html`On termination, Client pays for hourly work done up to the end date, for each fixed-price milestone completed, for the completed part of an unfinished milestone in proportion to the work done, and for approved expenses. Consultant refunds any prepaid fees not earned by the end date and hands over the work Client has paid for.`],
      ['Survival', html`These survive termination: ${sec('fees')} for amounts owed, ${sec('ownership')}, ${sec('confidentiality')}, the disclaimer in ${sec('warranties')}, ${sec('liability')} and ${sec('general')}.`],
    ])],
    general: ['General', clauseList(general(t, {
      entire: 'Terms in a purchase order, vendor registration or similar form do not apply, even if a party signs or accepts it.',
      changes: `changes to an SOW follow ${sec('changes')}`,
      extra: [['Events beyond control', html`Neither party is liable for a delay or failure caused by events beyond its reasonable control, such as an outage of a third-party service. This does not excuse paying for work already done.`]],
    }))],
  }
  const body = html`
<p>This services agreement (the “Agreement”) takes effect on ${longDate(data.effective)} (the “Effective Date”) between <strong>${ctx.sender.name}</strong>, ${ctx.sender.entity} (“Consultant”), and <strong>${client.name}</strong>, ${client.entity}${client.address?.length ? `, of ${client.address.join(', ')}` : ''} (“Client”).</p>
${order.map((key, i) => html`<section class="clause"><h3>${i + 1}. ${sections[key][0]}</h3>${sections[key][1]}</section>`)}
<p style="margin-top:14pt">Signed by the parties on the dates below.</p>
${signatures(ctx, client)}`
  return page(ctx, { title: `Services agreement between ${ctx.sender.name} and ${client.name}`, kind: 'Services agreement', number: `Effective ${longDate(data.effective)}`, body })
}
