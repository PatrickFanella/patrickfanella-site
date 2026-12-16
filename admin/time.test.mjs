import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { documents } from './documents.mjs'
import { time } from './time.mjs'

async function fixture() {
  const db = new DatabaseSync(':memory:')
  const { client } = await documents(db, 'docs.client.save', { name: 'Example Co' })
  const { client: other } = await documents(db, 'docs.client.save', { name: 'Other Co' })
  return { db, client, other }
}
test('time snapshots client and project rates and excludes nonbillable time', async () => {
  const { db, client } = await fixture()
  await time(db, 'time.client-rate.save', { clientId: client.id, hourlyRate: 120 })
  const { project } = await time(db, 'time.project.save', {
    clientId: client.id,
    name: 'Discovery',
    billingKind: 'mixed',
    hourlyRate: 150,
    fixedFee: 5000,
  })
  const { entry } = await time(db, 'time.entry.save', {
    clientId: client.id,
    projectId: project.id,
    description: 'Research',
    seconds: 5400,
  })
  assert.equal(entry.rate_cents, 15000)
  assert.equal(entry.amountCents, 22500)
  await time(db, 'time.project.save', {
    id: project.id,
    clientId: client.id,
    name: 'Discovery',
    billingKind: 'mixed',
    hourlyRate: 200,
  })
  assert.equal((await time(db, 'time.list')).entries[0].rate_cents, 15000)
  const active = await time(db, 'time.entry.start', {
    clientId: client.id,
    description: 'Admin',
    billable: false,
  })
  await time(db, 'time.entry.pause', { id: active.entry.id })
  await time(db, 'time.entry.resume', { id: active.entry.id })
  await time(db, 'time.entry.stop', { id: active.entry.id })
  const state = await time(db, 'time.unbilled', { clientId: client.id })
  assert.equal(state.unbilledEntries.length, 1)
  assert.equal(state.unbilledCents, 22500)
})
test('only one timer runs and projects stay scoped to a client', async () => {
  const { db, client, other } = await fixture()
  const project = (
    await time(db, 'time.project.save', {
      clientId: client.id,
      name: 'Build',
      billingKind: 'hourly',
      hourlyRate: 100,
    })
  ).project
  await assert.rejects(
    time(db, 'time.entry.save', {
      clientId: other.id,
      projectId: project.id,
      description: 'Bad',
      seconds: 1,
    }),
    /project/,
  )
  const active = await time(db, 'time.entry.start', { clientId: client.id, description: 'One' })
  await assert.rejects(
    time(db, 'time.entry.start', { clientId: client.id, description: 'Two' }),
    /current timer/,
  )
  await time(db, 'time.entry.stop', { id: active.entry.id })
})
test('billed time and charges preserve history and cannot be changed', async () => {
  const { db, client } = await fixture()
  const { document } = await documents(db, 'docs.save', {
    clientId: client.id,
    type: 'invoice',
    data: { issued: '2026-12-15', client: { name: 'Example Co' }, items: [{ description: 'Work', amount: 1 }] },
  })
  const entry = (
    await time(db, 'time.entry.save', { clientId: client.id, description: 'Build', seconds: 3600, rate: 100 })
  ).entry
  const charge = (
    await time(db, 'time.charge.save', {
      clientId: client.id,
      chargeKind: 'milestone',
      description: 'Milestone',
      amount: 1000,
    })
  ).charge
  db.prepare('UPDATE office_time_entries SET document_id=? WHERE id=?').run(document.id, entry.id)
  db.prepare('UPDATE office_billing_charges SET document_id=? WHERE id=?').run(document.id, charge.id)
  await assert.rejects(time(db, 'time.entry.delete', { id: entry.id }), /linked/)
  await assert.rejects(time(db, 'time.charge.delete', { id: charge.id }), /linked/)
  const state = await time(db, 'time.list', { clientId: client.id })
  assert.equal(state.entries.length, 1)
  assert.equal(state.charges.length, 1)
  assert.equal(state.unbilledCents, 0)
})
