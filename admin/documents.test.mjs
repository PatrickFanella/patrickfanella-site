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

test('document numbers are unique per type and invoice year', async () => {
  const db = create()
  await documents(db, 'docs.save', { type: 'invoice', data: { ...invoice, issued: '2026-12-31' } })
  const nextYear = await documents(db, 'docs.save', {
    type: 'invoice',
    data: { ...invoice, issued: '2027-01-01' },
  })
  assert.equal(nextYear.document.data.number, '2027-001')
  await assert.rejects(
    documents(db, 'docs.save', {
      type: 'invoice',
      data: { ...invoice, issued: '2027-01-02', number: '2027-001' },
    }),
    /already in use/,
  )
  const sow = await documents(db, 'docs.save', {
    type: 'sow',
    data: { ...invoice, date: '2027-01-02', agreement: '2027-01-01', project: 'Test' },
  })
  assert.equal(sow.document.data.number, 'SOW-2027-001')
})

test('manual document numbers advance their counter without accepting unsafe sequences', async () => {
  const db = create()
  await documents(db, 'docs.save', { type: 'invoice', data: { ...invoice, issued: '2027-01-01' } })
  await documents(db, 'docs.save', {
    type: 'invoice',
    data: { ...invoice, issued: '2027-01-02', number: '2027-010' },
  })
  const automatic = await documents(db, 'docs.save', {
    type: 'invoice',
    data: { ...invoice, issued: '2027-01-03' },
  })
  assert.equal(automatic.document.data.number, '2027-011')
  await assert.rejects(
    documents(db, 'docs.save', {
      type: 'invoice',
      data: { ...invoice, issued: '2027-01-04', number: '2027-9999999' },
    }),
    /sequence from 001/,
  )
})

test('numbered document previews label drafts and invoice duplicates reset billing details', async () => {
  const db = create()
  const preview = await documents(db, 'docs.preview', {
    type: 'sow',
    data: {
      date: '2027-01-02',
      agreement: '2027-01-01',
      client: { name: 'A Client' },
      project: 'Test',
      deliverables: [],
      fees: { kind: 'fixed', price: 100, schedule: [{ label: 'On signing', percent: 100 }] },
    },
  })
  assert.doesNotMatch(preview.html, /needs a number/i)
  const saved = await documents(db, 'docs.save', {
    type: 'invoice',
    data: {
      ...invoice,
      payments: [{ date: '2027-01-03', amount: 100 }],
      period: { from: '2027-01-01', to: '2027-01-02' },
      due: '2027-01-10',
    },
  })
  const copy = await documents(db, 'docs.duplicate', { id: saved.document.id })
  assert.equal(copy.document.data.payments, undefined)
  assert.equal(copy.document.data.period, undefined)
  assert.equal(copy.document.data.due, undefined)
  assert.equal(copy.document.data.issued, new Date().toISOString().slice(0, 10))
  assert.match(copy.document.data.number, new RegExp(`^${new Date().getUTCFullYear()}-\\d{3,6}$`))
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

test('existing clients survive profile migration, edits, and clearing defaults', async () => {
  const db = create()
  db.exec(`CREATE TABLE office_clients (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT, attention TEXT,
    address TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  INSERT INTO office_clients (name,notes,created_at,updated_at) VALUES ('Studio','Private note','2026','2026');`)
  const [old] = (await documents(db, 'docs.clients')).clients
  assert.deepEqual(old.profile, {})
  const profile = {
    fixedFee: 3200,
    agreement: '2026-05-15',
    paymentTermsDays: 0,
    billingEmail: 'studio@example.test',
  }
  await documents(db, 'docs.client.save', { ...old, profile })
  const [saved] = (await documents(db, 'docs.clients')).clients
  assert.equal(saved.notes, old.notes)
  assert.deepEqual(saved.profile, profile)
  await assert.rejects(
    documents(db, 'docs.client.save', { ...saved, profile: { ...profile, hourlyRate: 100 } }),
    /fixed fee or an hourly rate/,
  )
  const cleared = await documents(db, 'docs.client.save', { ...saved, profile: {} })
  assert.deepEqual(cleared.client.profile, {})
})

test('invalid sent invoices keep the next number available and paid invoices clear outstanding balances', async () => {
  const db = create()
  await assert.rejects(
    documents(db, 'docs.save', { type: 'invoice', status: 'sent', data: { issued: invoice.issued } }),
  )
  const { document: saved } = await documents(db, 'docs.save', {
    type: 'invoice',
    status: 'sent',
    data: { ...invoice, paymentTermsDays: 30 },
  })
  assert.equal(saved.data.number, '2027-001')
  const [sent] = (await documents(db, 'docs.list')).documents
  assert.equal(sent.outstanding, 20000)
  assert.equal(sent.due, '2027-01-31')
  await documents(db, 'docs.paid', { id: saved.id })
  assert.equal((await documents(db, 'docs.list')).documents[0].outstanding, 0)
})
