import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { documents } from './documents.mjs'
import { recordPayment } from './ledger.mjs'
import { riskClients } from './risk-clients.mjs'

test('verified client records stay private while the evidence package has payment facts', async () => {
  const db = new DatabaseSync(':memory:')
  const { client } = await documents(db, 'docs.client.save', {
    name: 'Example LLC',
    email: 'billing@example.test',
    profile: { entity: 'Example LLC' },
  })
  const { document } = await documents(db, 'docs.save', {
    clientId: client.id,
    type: 'invoice',
    status: 'sent',
    data: {
      issued: '2026-12-15',
      client: { name: 'Example LLC' },
      items: [{ description: 'Work', amount: 100 }],
    },
  })
  recordPayment(db, {
    documentId: document.id,
    source: 'manual',
    method: 'Wire',
    reference: 'wire-1234',
    amountCents: 10000,
  })
  db.prepare(
    'UPDATE office_documents SET data=json_set(data,\'$.payment\',json(\'{"includeBank":true,"includeWire":true}\')) WHERE id=?',
  ).run(document.id)
  const saved = riskClients(db, 'risk.client.save', {
    clientId: client.id,
    verified: true,
    preferredMethod: 'ach',
    agreementReference: 'Signed consulting agreement',
    billingContacts: [{ name: 'Jane Doe', email: 'jane@example.test', role: 'Finance' }],
    supportingRecords: [{ label: 'Scope delivery', reference: 'project record', date: '2026-12-15' }],
    riskNotes: 'Verify a new bank account independently.',
  })
  assert.equal(saved.profile.verified, true)
  assert.equal(saved.stats.receivedCents, 10000)
  const result = riskClients(db, 'risk.evidence.export', { clientId: client.id })
  assert.equal(result.package.client.authorizedBillingContacts[0].email, 'jane@example.test')
  assert.equal(result.package.payments[0].reference, 'wire-1234')
  assert.equal(JSON.stringify(result.package).includes('Verify a new bank account'), false)
  assert.equal('payment' in result.package.documents[0].data, false)
  db.prepare(
    "INSERT INTO office_risk(kind,reference,document_id,amount,detail,review,created) VALUES('Failed attempt','attempt-1',?,0,'Payment failed',0,0)",
  ).run(document.id)
  assert.equal(riskClients(db, 'risk.client.get', { clientId: client.id }).stats.failedPayments, 1)
})
