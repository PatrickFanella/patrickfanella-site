// @ts-check
// The five document types and the context they print with: the sender from the résumé, the
// standing terms from defaults.json (and business/private.json when it exists), and the brand
// fonts and artwork as data: URIs, so the page needs no network.
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { footer } from './lib.mjs'
import { agreement } from './templates/agreement.mjs'
import { invoice } from './templates/invoice.mjs'
import { nda } from './templates/nda.mjs'
import { proposal } from './templates/proposal.mjs'
import { sow } from './templates/sow.mjs'

export const templates = { invoice, proposal, agreement, sow, nda }

const root = new URL('../', import.meta.url)
/** @param {string} path */
const json = async path => JSON.parse(await readFile(new URL(path, root), 'utf8'))
/** @param {string} path @param {string} type */
const uri = async (path, type) => `data:${type};base64,${(await readFile(new URL(path, root))).toString('base64')}`
const font = (/** @type {string} */ name) => uri(`node_modules/@fontsource-variable/${name}/files/${name}-latin-wght-normal.woff2`, 'font/woff2')

/** @returns {Promise<import('./lib.mjs').Context>} */
export async function loadContext() {
  const resume = await json('src/content/resume.json')
  const defaults = await json('business/defaults.json')
  const own = existsSync(new URL('business/private.json', root)) ? await json('business/private.json') : {}
  // The ink art stretches to the strip it fills; the source file stays as it is.
  const inkSvg = (await readFile(new URL('public/assets/brand/patrick/ink.svg', root), 'utf8')).replace('<svg ', '<svg preserveAspectRatio="none" ')
  return {
    sender: { name: resume.name, email: resume.email, phone: resume.phone, website: resume.website, location: resume.location, ...defaults.sender, ...own.sender },
    terms: { ...defaults.terms, ...own.terms },
    assets: {
      body: await font('hanken-grotesk'), display: await font('big-shoulders-display'), mono: await font('martian-mono'),
      mark: await uri('public/assets/brand/patrick/pf-solid-wavy.svg', 'image/svg+xml'),
      ink: `data:image/svg+xml;base64,${Buffer.from(inkSvg).toString('base64')}`,
    },
  }
}

/**
 * One document as a complete HTML page, with its own `terms` laid over the standing ones.
 * @param {any} data @param {import('./lib.mjs').Context} ctx
 */
export function renderHtml(data, ctx) {
  const template = templates[/** @type {keyof templates} */ (data?.type)]
  if (!template) throw new Error(`type must be one of ${Object.keys(templates).join(', ')}; got ${data?.type}`)
  const terms = { ...ctx.terms, ...data.terms }
  if (data.paymentTermsDays != null) {
    if (!Number.isInteger(data.paymentTermsDays) || data.paymentTermsDays < 0) throw new Error('Payment terms must be a whole number of days.')
    terms.paymentTermsDays = data.paymentTermsDays
  }
  return template(data, { ...ctx, sender: { ...ctx.sender, ...data.from }, terms })
}

/**
 * The page footer: the document's name, such as "Invoice 2027-004", and on the documents sent to
 * win or bill work, a strip of the ink art.
 * @param {any} data @param {import('./lib.mjs').Context} ctx
 */
export const footerFor = (data, ctx) => footer({ ...ctx, sender: { ...ctx.sender, ...data.from } }, ({
  invoice: `Invoice ${data.number}`, proposal: `Proposal: ${data.project}`, agreement: 'Services agreement',
  sow: data.number, nda: 'Mutual nondisclosure agreement',
})[/** @type {keyof templates} */ (data.type)] ?? '', data.type === 'invoice' || data.type === 'proposal')
