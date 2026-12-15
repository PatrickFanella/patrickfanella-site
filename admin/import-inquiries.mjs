#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { contact } from './contact.mjs'

const [databasePath, jsonPath] = process.argv.slice(2)
if (!databasePath || !jsonPath) {
  process.stderr.write('Usage: node admin/import-inquiries.mjs <admin.sqlite> <legacy-inquiries.json>\n')
  process.exitCode = 2
} else {
  const data = JSON.parse(readFileSync(jsonPath, 'utf8'))
  const inquiries = Array.isArray(data) ? data : data.inquiries
  const result = await contact(new DatabaseSync(databasePath), 'contact.importLegacy', { inquiries })
  process.stdout.write(`Imported ${result.imported} inquiries.\n`)
}
