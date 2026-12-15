// @ts-check
// Prints business documents to PDF: node business/render.mjs <file.json> [more.json ...]
// Each PDF is written beside its JSON file. See business/README.md.
import { readFile, writeFile } from 'node:fs/promises'
import { chromium } from '@playwright/test'
import { footerFor, loadContext, renderHtml } from './documents.mjs'

const files = process.argv.slice(2)
if (!files.length) {
  console.error('Usage: npm run doc -- <file.json> [more.json ...]')
  process.exit(2)
}
const ctx = await loadContext()
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  for (const file of files) {
    const data = JSON.parse(await readFile(file, 'utf8'))
    await page.setContent(renderHtml(data, ctx), { waitUntil: 'load' })
    await page.evaluate(() => document.fonts.ready)
    const pdf = await page.pdf({
      preferCSSPageSize: true, printBackground: true, tagged: true, outline: true,
      displayHeaderFooter: true, headerTemplate: '<span></span>', footerTemplate: footerFor(data, ctx),
    })
    const out = file.replace(/\.json$/i, '') + '.pdf'
    await writeFile(out, pdf)
    console.log(`${out}: ${(pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length} page(s)`)
  }
} finally { await browser.close() }
