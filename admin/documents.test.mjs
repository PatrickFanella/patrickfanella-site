import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { documents } from './documents.mjs'

const invoice = {
  issued: '2027-01-01',
  client: { name: 'A Client' },
  items: [{ description: 'Design', quantity: 2, rate: 100 }],
}
const create = () => new DatabaseSync(':memory:')

test('documents saves clients and a numbered invoice', async () => {
  const db = create()
  const savedClient = await documents(db, 'docs.client.save', {
    name: 'A Client',
    email: 'a@example.test',
    address: '1 Example Way',
  })
  const saved = await documents(db, 'docs.save', {
    type: 'invoice',
    clientId: savedClient.client.id,
    data: invoice,
  })
  assert.equal(saved.document.data.type, 'invoice')
  assert.match(saved.document.data.number, /^\d{4}-001$/)
  const list = await documents(db, 'docs.list')
  assert.equal(list.clients[0].address[0], '1 Example Way')
  assert.equal(list.documents[0].client_name, 'A Client')
})

test('sent documents are immutable and drafts can be duplicated', async () => {
  const db = create()
  const saved = await documents(db, 'docs.save', { type: 'invoice', status: 'sent', data: invoice })
  await assert.rejects(
    documents(db, 'docs.save', { id: saved.document.id, type: 'invoice', data: invoice }),
    (error) => error.status === 400,
  )
  const copy = await documents(db, 'docs.duplicate', { id: saved.document.id })
  assert.equal(copy.document.status, 'draft')
  assert.notEqual(copy.document.data.number, saved.document.data.number)
  const paid = await documents(db, 'docs.paid', { id: saved.document.id })
  assert.equal(paid.document.status, 'paid')
})

test('terms round-trip', async () => {
  const db = create()
  await documents(db, 'docs.terms.save', { terms: { paymentTermsDays: 30 } })
  assert.equal((await documents(db, 'docs.terms.get')).terms.paymentTermsDays, 30)
})

test('invoice sequence does not reuse a deleted number', async () => {
  const db = create()
  const first = await documents(db, 'docs.save', { type: 'invoice', data: invoice })
  await documents(db, 'docs.delete', { id: first.document.id })
  const second = await documents(db, 'docs.save', { type: 'invoice', data: invoice })
  assert.notEqual(first.document.data.number, second.document.data.number)
  assert.match(second.document.data.number, /-002$/)
})

test('preview renders branded document HTML and retains inquiry lead fields', async () => {
  const db = create()
  const result = await documents(db, 'docs.preview', {
    type: 'proposal',
    data: {
      date: '2027-01-01',
      client: { name: 'Inquiry Lead', email: 'lead@example.test' },
      project: 'A project',
      summary: ['A useful summary'],
      options: [{ title: 'Work', price: 1, scope: ['A useful summary'] }],
    },
  })
  assert.match(result.html, /Inquiry Lead/)
  assert.ok(result.html.includes('/admin/body.woff2'))
})

test('all five document types and both SOW fee structures print branded PDFs', async () => {
  const db = create()
  const { readFileSync } = await import('node:fs')
  for (const file of ['proposal', 'invoice', 'nda', 'agreement', 'sow-fixed', 'sow-hourly']) {
    const data = JSON.parse(readFileSync('business/examples/' + file + '.json', 'utf8'))
    const { document } = await documents(db, 'docs.save', { type: data.type, data, status: 'sent' })
    const pdf = await documents(db, 'docs.pdf', { id: document.id })
    assert.equal(
      Buffer.from(await pdf.arrayBuffer())
        .subarray(0, 5)
        .toString(),
      '%PDF-',
    )
  }
})
