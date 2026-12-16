import { createStripe } from './stripe.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { delivery } from './delivery.mjs'
import { documents } from './documents.mjs'
import { recordPayment } from './ledger.mjs'

test('delivery only accepts a sent invoice with a billing email', async () => {
  const db = new DatabaseSync(':memory:')
  const { document } = await documents(db, 'docs.save', {
    type: 'invoice',
    status: 'draft',
    data: { issued: '2027-01-01', client: { name: 'Client' }, items: [{ description: 'Work', amount: 10 }] },
  })
  await assert.rejects(delivery(db, 'delivery.link', { documentId: document.id }), /sent invoice/)
  await documents(db, 'docs.save', {
    id: document.id,
    type: 'invoice',
    status: 'sent',
    data: {
      issued: '2027-01-01',
      client: { name: 'Client', email: 'client@example.test' },
      items: [{ description: 'Work', amount: 10 }],
      payment: { version: 0, ach: true },
    },
  })
  assert.deepEqual(await delivery(db, 'delivery.link', { documentId: document.id }), { link: null })
})

test('delivery requires fresh authentication, sends once, and uses the balance due', async () => {
  const db = new DatabaseSync(':memory:')
  const { document } = await documents(db, 'docs.save', {
    type: 'invoice',
    status: 'sent',
    data: {
      issued: '2027-01-01',
      paymentTermsDays: 7,
      client: { name: 'Client', email: 'billing@example.test' },
      items: [{ description: 'Work', amount: 100 }],
    },
  })
  recordPayment(db, {
    documentId: document.id,
    source: 'manual',
    method: 'ACH',
    reference: 'partial-1',
    amountCents: 2500,
  })
  await assert.rejects(delivery(db, 'delivery.send', { documentId: document.id }), /Verify your identity/)
  let authenticated = 0
  const sent = []
  const result = await delivery(
    db,
    'delivery.send',
    { documentId: document.id },
    {
      reauthenticate: async () => authenticated++,
      send: async (message) => {
        sent.push(message)
        return true
      },
    },
  )
  assert.equal(authenticated, 1)
  assert.equal(result.sent, true)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /\$75\.00/)
  assert.match(sent[0].text, /2027-01-08/)
  assert.ok(sent[0].attachment.content.subarray(0, 5).equals(Buffer.from('%PDF-')))
  await assert.rejects(
    delivery(
      db,
      'delivery.send',
      { documentId: document.id },
      { reauthenticate: async () => {}, send: async () => true },
    ),
    /already been emailed/,
  )
})

test('an ambiguous email outcome is held for manual Brevo verification', async () => {
  const db = new DatabaseSync(':memory:')
  const { document } = await documents(db, 'docs.save', {
    type: 'invoice',
    status: 'sent',
    data: {
      issued: '2027-01-01',
      client: { name: 'Client', email: 'billing@example.test' },
      items: [{ description: 'Work', amount: 10 }],
    },
  })
  await assert.rejects(
    delivery(
      db,
      'delivery.send',
      { documentId: document.id },
      {
        reauthenticate: async () => {},
        send: async () => {
          throw Error('socket closed')
        },
      },
    ),
    /socket closed/,
  )
  assert.equal(db.prepare('SELECT state FROM office_invoice_delivery').get().state, 'unknown')
  await assert.rejects(
    delivery(
      db,
      'delivery.send',
      { documentId: document.id },
      { reauthenticate: async () => {}, send: async () => true },
    ),
    /unknown outcome/,
  )
})

test('reopen preserves the invoice number and records the prior invoice without payment activity', async () => {
  const db = new DatabaseSync(':memory:')
  const { document } = await documents(db, 'docs.save', {
    type: 'invoice',
    status: 'sent',
    data: {
      issued: '2027-01-01',
      client: { name: 'Client', email: 'billing@example.test' },
      items: [{ description: 'Work', amount: 10 }],
    },
  })
  db.exec(`CREATE TABLE office_invoice_delivery (
    document_id INTEGER PRIMARY KEY,id TEXT NOT NULL UNIQUE,recipient TEXT NOT NULL,state TEXT NOT NULL,
    created_at TEXT NOT NULL,sent_at TEXT,error TEXT NOT NULL DEFAULT ''
  )`)
  db.exec(
    'INSERT INTO office_invoice_delivery(document_id,id,recipient,state,created_at,error) VALUES(' +
      document.id +
      ",'delivery-1','billing@example.test','sent','2027-01-01','')",
  )
  await assert.rejects(delivery(db, 'delivery.reopen', { documentId: document.id }), /Verify your identity/)
  const result = await delivery(
    db,
    'delivery.reopen',
    { documentId: document.id },
    { reauthenticate: async () => {} },
  )
  assert.equal(result.document.status, 'draft')
  assert.equal(result.document.data.number, document.data.number)
  assert.equal(db.prepare('SELECT status FROM office_documents WHERE id=?').get(document.id).status, 'draft')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM office_invoice_revisions').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM office_invoice_delivery').get().n, 0)
})

test('reopen rejects payment activity and uncertain delivery', async () => {
  const db = new DatabaseSync(':memory:')
  const saved = await documents(db, 'docs.save', {
    type: 'invoice',
    status: 'sent',
    data: {
      issued: '2027-01-01',
      client: { name: 'Client', email: 'billing@example.test' },
      items: [{ description: 'Work', amount: 10 }],
    },
  })
  recordPayment(db, {
    documentId: saved.document.id,
    source: 'manual',
    method: 'ACH',
    reference: 'activity-1',
    amountCents: 100,
  })
  await assert.rejects(
    delivery(db, 'delivery.reopen', { documentId: saved.document.id }, { reauthenticate: async () => {} }),
    /payment activity/,
  )
  const clean = await documents(db, 'docs.save', {
    type: 'invoice',
    status: 'sent',
    data: {
      issued: '2027-01-02',
      client: { name: 'Client', email: 'billing@example.test' },
      items: [{ description: 'Work', amount: 10 }],
    },
  })
  db.exec(
    'INSERT INTO office_invoice_delivery(document_id,id,recipient,state,created_at,error) VALUES(' +
      clean.document.id +
      ",'delivery-2','billing@example.test','unknown','2027-01-01','')",
  )
  await assert.rejects(
    delivery(db, 'delivery.reopen', { documentId: clean.document.id }, { reauthenticate: async () => {} }),
    /existing invoice email/,
  )
})

test('preview and delivery share a link, active checkout locks revisions, reopening rotates the URL', async () => {
  const db = new DatabaseSync(':memory:')
  await documents(db, 'docs.list')
  const stripe = createStripe(db, { client: {}, webhookSecret: 'whsec_test', origin: 'https://example.test' })
  const options = { stripe, reauthenticate: async () => {} }
  const input = {
    type: 'invoice',
    status: 'sent',
    data: {
      issued: '2026-12-15',
      client: { name: 'Example' },
      payment: { version: 0, stripe: true },
      items: [{ description: 'Work', amount: 50 }],
    },
  }
  const { document } = await documents(db, 'docs.save', input, options)
  const id = document.id
  const { html, error } = await documents(db, 'docs.preview', { ...input, id }, options)
  assert.ifError(error)
  const link = stripe.link(id)
  assert.ok(html.includes(link))
  db.prepare("UPDATE office_stripe_payments SET session_id='cs_active' WHERE document_id=?").run(id)
  await assert.rejects(delivery(db, 'delivery.reopen', { documentId: id }, options), /active/)
  db.prepare("UPDATE office_stripe_payments SET state='expired' WHERE document_id=?").run(id)
  await delivery(db, 'delivery.reopen', { documentId: id }, options)
  assert.equal(db.prepare('SELECT count(*) n FROM office_stripe_payments').get().n, 0)
  await documents(db, 'docs.save', { ...input, id, data: document.data }, options)
  assert.notEqual(stripe.link(id), link)
})
