import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { documents } from './documents.mjs'

const exec = promisify(execFile)

test('redacted invoice PDF excludes contacts, addresses, payment details and a live checkout link', async () => {
  const db = new DatabaseSync(':memory:')
  const secret = 'secret-value-that-must-not-appear'
  const { document } = await documents(
    db,
    'docs.save',
    {
      type: 'invoice',
      status: 'sent',
      data: {
        issued: '2027-01-02',
        client: {
          name: 'Example Company',
          attention: 'Private Contact',
          email: 'private-contact@example.test',
          address: ['41 Private Avenue'],
        },
        notes: secret,
        purchaseOrder: 'PRIVATE-PO-11',
        items: [{ description: 'Public research project', amount: 5000 }],
        payment: { version: 0, stripe: true },
        paymentInstructions: ['Routing number 987654321', secret],
      },
    },
    { stripe: {} },
  )
  const response = await documents(db, 'docs.redacted', { id: document.id })
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="invoice-1-redacted.pdf"')
  const directory = await mkdtemp(join(tmpdir(), 'redacted-invoice-'))
  try {
    const output = join(directory, 'invoice.pdf')
    const bytes = Buffer.from(await response.arrayBuffer())
    await writeFile(output, bytes)
    let text = bytes.toString('latin1')
    try {
      text = (await exec('pdftotext', ['-layout', output, '-'])).stdout
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    for (const value of [
      'Private Contact',
      'private-contact@example.test',
      '41 Private Avenue',
      secret,
      'PRIVATE-PO-11',
      '987654321',
    ])
      assert.ok(!text.includes(value), `redacted PDF exposed ${value}`)
    assert.ok(!text.includes('Example Company'))
    if (!text.startsWith('%PDF-')) {
      assert.match(text, /Client/)
      assert.match(text, /REDACTED.*NOT FOR PAYMENT/)
      assert.match(text, /QR code removed/)
      assert.match(text, /Public research project/)
      assert.match(text, /\$5,000\.00/)
      assert.match(text, /example\.invalid\/pay\/sample/)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
