import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { documents } from './documents.mjs'
import { time } from './time.mjs'
import { billing } from './billing.mjs'
import { invoiceTotals } from '../business/lib.mjs'
async function fixture() {
  const db = new DatabaseSync(':memory:')
  const { client } = await documents(db, 'docs.client.save', {
    name: 'Business',
    profile: { fixedFee: 5000, agreement: '2026-11-20', billingEmail: 'ap@example.test' },
  })
  const clientId = client.id
  await time(db, 'time.project.save', {
    name: 'Consulting',
    clientId,
    billingKind: 'mixed',
    fixedFee: 5000,
    hourlyRate: 125,
  })
  const projectId = db.prepare('SELECT id FROM office_billing_projects').get().id
  const call = (action, input = {}) =>
    (action.startsWith('time.') ? time : billing)(db, action, { projectId, clientId, ...input })
  return { db, call }
}
test('mixed work and approved expenses become one draft exactly once', async () => {
  const { db, call } = await fixture()
  await call('time.charge.save', {
    chargeKind: 'fixed',
    amount: 5000,
    description: 'Exploration',
    occurredOn: '2026-12-15',
    billable: true,
  })
  for (const billable of [true, true, false])
    await call('time.entry.save', {
      description: 'Testing',
      seconds: 4500,
      rate: 125,
      billable,
      startedAt: '2026-12-15T12:00:00.000Z',
    })
  const expense = { amountCents: 2135, day: '2026-12-14', description: 'Transit', approval: 'pending' }
  await call('billing.expense.save', expense)
  assert.throws(() => call('billing.expense.save', { ...expense, approval: 'approved' }), /who approved/)
  const receipt = Buffer.from('%PDF-example')
  await call('billing.expense.save', {
    ...expense,
    approval: 'approved',
    approvedBy: 'Client',
    receipt: receipt.toString('base64'),
  })
  const { entries } = call('billing.entries')
  const selected = entries.filter((x) => x.ready)
  assert.equal(selected.length, 4)
  const attached = selected.find((x) => x.extension)
  assert.equal(attached.receipt, undefined)
  assert.deepEqual(Buffer.from(await call('billing.receipt', { id: attached.id }).arrayBuffer()), receipt)
  const input = { issued: '2026-12-15', selected }
  assert.throws(() => call('billing.draft', { ...input, selected: [selected[0], selected[0]] }), /changed/)
  assert.throws(() => call('billing.draft', { ...input, selected: [{ ...attached, amount: 2 }] }), /changed/)
  const { documentId } = call('billing.draft', input)
  const { document } = await documents(db, 'docs.get', { id: documentId })
  assert.equal(document.status, 'draft')
  assert.equal(document.data.number, '2026-001')
  assert.equal(document.data.client.email, 'ap@example.test')
  assert.equal(document.data.items.length, 3)
  assert.equal(document.data.items.find((x) => x.rate).quantity, 2.5)
  assert.equal(invoiceTotals(document.data).balance, 533385)
  assert.throws(() => call('billing.draft', input), /already invoiced/)
  assert.throws(() => call('billing.expense.delete', { id: attached.id }), /already billed/)
  await documents(db, 'docs.delete', { id: documentId })
  assert.equal(call('billing.entries').entries.filter((x) => x.ready).length, 4)
  assert.equal(call('billing.draft', input).number, '2026-002')
})
