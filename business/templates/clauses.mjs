// @ts-check
// Clauses the services agreement and the NDA share, written once so the two never drift.
// Each is [lead-in, text]; `clauseList` prints them as (a), (b), (c).
import { html } from '../lib.mjs'

/** @typedef {[string, import('../lib.mjs').Raw]} Clause */

/** @param {Clause[]} clauses */
export const clauseList = clauses => html`<ol class="alpha">${clauses.map(([lead, text]) => html`<li><strong>${lead}.</strong> ${text}</li>`)}</ol>`

/**
 * Confidentiality, both ways. `use` is what the recipient may use the information for, `ends` when
 * it must give it back, and `after` what the duties' term counts from.
 * @param {Record<string, any>} t @param {{ use: string, shared: string, ends: string, after: string, extra?: Clause[] }} o
 * @returns {Clause[]}
 */
export const confidentiality = (t, o) => [
  ['Meaning', html`“Confidential Information” means non-public information, in any form, that one party (the discloser) shares with the other (the recipient) ${o.shared}, and that is marked confidential or that a reasonable person would understand to be confidential. It includes source code, data, credentials, customer and personal information, and business plans.`],
  ['Exclusions', html`Confidential Information does not include information that is or becomes public through no fault of the recipient; that the recipient knew before receiving it, without a duty of confidence; that the recipient develops independently without using it; or that the recipient lawfully receives from someone else who owes no duty of confidence.`],
  ['Use and care', html`The recipient will use Confidential Information only ${o.use}, will protect it with at least reasonable care, and will share it only with people who need it for that use and are bound by duties of confidence at least as protective as these. The recipient is responsible for their compliance.`],
  ...(o.extra ?? []),
  ['Required disclosure', html`The recipient may disclose Confidential Information when a law, regulation or court order requires it, after giving the discloser prompt written notice where the law allows, so that the discloser can seek protection.`],
  ['Return or deletion', html`When ${o.ends}, the recipient will return or delete Confidential Information. Copies held in routine backups, or that the law requires the recipient to keep, may be kept and remain protected.`],
  ['Duration', html`These duties last ${t.confidentialityYears} years after ${o.after}, and for trade secrets and personal information, for as long as they remain trade secrets or personal information.`],
  ['Whistleblower notice', html`Under 18 U.S.C. § 1833(b), an individual is not liable under any federal or state trade secret law for disclosing a trade secret in confidence to a government official or a lawyer solely to report or investigate a suspected violation of law, or in a complaint or other document filed under seal in a lawsuit or other proceeding.`],
]

/**
 * The closing terms. `entire` adds to the entire-agreement clause; `extra` comes before severability.
 * @param {Record<string, any>} t @param {{ entire?: string, changes?: string, extra?: Clause[] }} [o]
 * @returns {Clause[]}
 */
export const general = (t, o = {}) => [
  ['Governing law', html`This Agreement is governed by the laws of the State of ${t.governingLaw}, without regard to its conflict-of-laws rules. Each party consents to the exclusive jurisdiction of ${t.venue} over any dispute arising from it.`],
  ['Notices', html`Notices under this Agreement must be in writing and may be sent by email to the addresses under the signatures, or to another address a party gives in writing. A notice is received when sent, unless the sender learns that it was not delivered.`],
  ['Entire agreement', html`This Agreement is the entire agreement between the parties about its subject and replaces earlier proposals and discussions about it.${o.entire ? ` ${o.entire}` : ''}`],
  ['Changes and waiver', html`This Agreement may be changed only in a writing signed by both parties${o.changes ? `; ${o.changes}` : ''}. Not enforcing a term is not a waiver of it.`],
  ['Assignment', html`Neither party may assign this Agreement without the other’s written consent, except to a successor to all or most of its business. This Agreement binds and benefits permitted successors.`],
  ...(o.extra ?? []),
  ['Severability', html`If a court finds a term unenforceable, that term is enforced as far as the law allows and the rest of this Agreement stays in effect.`],
  ['Signatures', html`This Agreement may be signed electronically and in counterparts, which together form one agreement.`],
]
