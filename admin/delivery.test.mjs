import { createStripe } from './stripe.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { delivery, email } from './delivery.mjs'
import { documents } from './documents.mjs'
import { recordPayment } from './ledger.mjs'
import { w9 } from './w9.mjs'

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
  const payload = {
    documentId: document.id,
    ...(await delivery(db, 'delivery.compose', { documentId: document.id })),
  }
  await assert.rejects(delivery(db, 'delivery.send', payload), /Verify your identity/)
  let authenticated = 0
  const sent = []
  const result = await delivery(db, 'delivery.send', payload, {
    reauthenticate: async () => authenticated++,
    send: async (message) => {
      sent.push(message)
      return true
    },
  })
  assert.equal(authenticated, 1)
  assert.equal(result.sent, true)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /\$75\.00/)
  assert.match(sent[0].text, /2027-01-08/)
  assert.ok(sent[0].attachment.content.subarray(0, 5).equals(Buffer.from('%PDF-')))
  await assert.rejects(
    delivery(db, 'delivery.send', payload, { reauthenticate: async () => {}, send: async () => true }),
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
  const payload = {
    documentId: document.id,
    ...(await delivery(db, 'delivery.compose', { documentId: document.id })),
  }
  await assert.rejects(
    delivery(db, 'delivery.send', payload, {
      reauthenticate: async () => {},
      send: async () => {
        throw Error('socket closed')
      },
    }),
    /unknown outcome/,
  )
  assert.equal(db.prepare('SELECT state FROM office_invoice_delivery').get().state, 'unknown')
  await assert.rejects(
    delivery(db, 'delivery.send', payload, { reauthenticate: async () => {}, send: async () => true }),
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

test('the recipient stays separate from Bill to, test mail is isolated and send matches the preview', async () => {
  const db = new DatabaseSync(':memory:')
  const { client } = await documents(db, 'docs.client.save', {
    name: 'Sample',
    attention: 'Chief',
    email: 'chief@example.test',
    profile: { signerName: 'Chief', billingContact: 'Printed Contact', billingEmail: 'printed@example.test' },
  })
  const { document } = await documents(db, 'docs.save', {
    type: 'invoice',
    clientId: client.id,
    status: 'sent',
    data: {
      issued: '2026-12-15',
      reference: 'Discovery',
      agreement: '2026-11-20',
      paymentTermsDays: 15,
      client: { name: 'Sample', attention: 'Printed Contact', email: 'printed@example.test' },
      items: [{ description: 'Work', amount: 5000 }],
    },
  })
  const query = { documentId: document.id }
  const state = await delivery(db, 'delivery.compose', query)
  assert.equal(state.to, '')
  assert.equal(state.name, '')
  const changes = { ...query, to: 'payable@example.test', name: 'Taylor Doe', version: state.version }
  await delivery(db, 'delivery.remember', changes)
  const current = await delivery(db, 'delivery.compose', query)
  assert.match(current.subject, /Discovery/)
  assert.match(current.body, /Hi Taylor,/)
  assert.match(current.html, /December 30, 2026/)
  assert.equal(current.to, changes.to)
  const { clients, documents: docs } = await documents(db, 'docs.list')
  assert.equal(clients[0].profile.billingEmail, 'printed@example.test')
  assert.equal(clients[0].profile.signerName, 'Chief')
  assert.equal(docs[0].data.client.email, 'printed@example.test')
  const mail = []
  const cfg = {
    reauthenticate: async () => {},
    send: async (payload) => {
      mail.push(payload)
      return { messageId: 'id-' + mail.length }
    },
  }
  const payload = {
    ...changes,
    version: current.version,
    cc: 'copy@example.test',
    bcc: 'hidden@example.test',
    bccSelf: true,
    subject: 'Invoice as discussed',
    body: 'Hi Taylor,\n\n<private> & more',
  }
  const preview = await delivery(db, 'delivery.preview', payload)
  assert.match(preview.html, /&lt;private&gt; &amp; more/)
  await assert.rejects(delivery(db, 'delivery.send', changes, cfg), /changed/)
  await assert.rejects(delivery(db, 'delivery.send', { ...payload, cc: payload.to }, cfg), /only once/)
  await assert.rejects(
    delivery(db, 'delivery.send', { ...payload, subject: 'test\r\nBcc: x@example.test' }, cfg),
    /subject/,
  )
  await assert.rejects(delivery(db, 'delivery.test', payload), /Verify/)
  await delivery(db, 'delivery.test', payload, cfg)
  assert.equal(mail[0].recipient, current.self)
  assert.deepEqual(mail[0].cc, [])
  assert.deepEqual(mail[0].bcc, [])
  assert.match(mail[0].subject, /^\[TEST\]/)
  assert.equal(mail[0].html, preview.html)
  assert.equal(db.prepare('SELECT count(*) n FROM office_invoice_delivery').get().n, 0)
  await delivery(db, 'delivery.send', payload, cfg)
  assert.equal(mail[1].recipient, payload.to)
  assert.deepEqual(mail[1].cc, [payload.cc])
  assert.deepEqual(mail[1].bcc, [payload.bcc, current.self])
  assert.equal(mail[1].html, preview.html)
  assert.equal(mail[1].subject, payload.subject)
  const { history } = await delivery(db, 'delivery.history', query)
  assert.equal(history.length, 2)
  assert.ok(history.every((x) => x.state === 'sent'))
  assert.equal(history.find((x) => x.kind === 'test').recipient, current.self)
  assert.equal(history.find((x) => x.kind === 'invoice').recipient, payload.to)
})
test('Brevo payload keeps blind copies out of the body and captures the message ID', async (t) => {
  const saved = { ...process.env }
  t.after(() => {
    for (const k of ['BREVO_API_KEY', 'CONTACT_NOTIFICATION_FROM']) {
      if (saved[k]) process.env[k] = saved[k]
      else delete process.env[k]
    }
  })
  process.env.BREVO_API_KEY = 'fixture'
  process.env.CONTACT_NOTIFICATION_FROM = 'sender@example.test'
  const result = await email(
    {
      recipient: 'accounts@example.test',
      cc: ['cc@example.test'],
      bcc: ['private@example.test'],
      subject: 'Invoice',
      text: 'Body',
      html: '<p>Body</p>',
      attachment: { name: 'invoice.pdf', content: Buffer.from('sample') },
    },
    async (url, opts) => {
      const data = JSON.parse(opts.body)
      assert.deepEqual(data.to, [{ email: 'accounts@example.test' }])
      assert.deepEqual(data.cc, [{ email: 'cc@example.test' }])
      assert.deepEqual(data.bcc, [{ email: 'private@example.test' }])
      assert.doesNotMatch(data.htmlContent + data.textContent, /private/)
      return Response.json({ messageId: '<id@example.test>' }, { status: 201 })
    },
  )
  assert.equal(result.messageId, '<id@example.test>')
})

test('W-9 links are opt-in, limited to the direct recipient, and omitted from test mail', async () => {
  const db = new DatabaseSync(':memory:')
  const paymentKey = Buffer.alloc(32, 7)
  const { client } = await documents(db, 'docs.client.save', { name: 'Tax client' })
  w9(
    db,
    'w9.upload',
    { pdf: Buffer.from('%PDF-1.7\nfixture').toString('base64'), signedDate: '2026-12-15' },
    paymentKey,
  )
  const { document } = await documents(db, 'docs.save', {
    type: 'invoice',
    clientId: client.id,
    status: 'sent',
    data: {
      issued: '2026-12-15',
      client: { name: 'Tax client' },
      items: [{ description: 'Work', amount: 100 }],
    },
  })
  const state = await delivery(db, 'delivery.compose', { documentId: document.id }, { paymentKey })
  assert.equal(state.w9.available, true)
  const draft = {
    documentId: document.id,
    version: state.version,
    name: 'Accounting',
    to: 'accounts@example.test',
    subject: state.subject,
    body: state.body,
    closing: state.closing,
    includeW9: true,
    w9Version: state.w9.version,
  }
  const preview = await delivery(db, 'delivery.preview', draft, { paymentKey })
  assert.match(preview.html, /secure-link-issued-when-sent/)
  const sent = []
  const config = {
    paymentKey,
    reauthenticate: async () => {},
    send: async (mail) => (sent.push(mail), { messageId: 'w9-' + sent.length }),
  }
  await delivery(db, 'delivery.test', draft, config)
  assert.equal(db.prepare('SELECT count(*) n FROM office_w9_grants').get().n, 0)
  assert.doesNotMatch(sent[0].text, /secure W-9 link/)
  await assert.rejects(delivery(db, 'delivery.send', { ...draft, bccSelf: true }, config), /Remove CC/)
  await assert.rejects(delivery(db, 'delivery.send', { ...draft, w9Version: 0 }, config), /W-9 changed/)
  await delivery(db, 'delivery.send', draft, config)
  assert.equal(db.prepare('SELECT count(*) n FROM office_w9_grants').get().n, 1)
  assert.match(sent[1].text, /https:\/\/patrickfanella\.co\/pay\/w9#/)
  assert.doesNotMatch(sent[1].html, /href="https:\/\/patrickfanella\.co\/pay\/w9/)
})
