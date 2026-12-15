import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { contact } from './contact.mjs'

test('stores, lists, updates and imports inquiries', async () => {
  delete process.env.RESEND_API_KEY
  const db = new DatabaseSync(':memory:')
  const submitted = await contact(db, 'contact.submit', {
    name: 'Ada Lovelace',
    email: 'ada@example.test',
    company: 'Analytical Engines',
    message: 'I need help with a backend.',
  })
  assert.equal(submitted.accepted, true)
  let listed = await contact(db, 'contact.list', { status: 'new' })
  assert.equal(listed.inquiries.length, 1)
  assert.equal(listed.inquiries[0].email, 'ada@example.test')
  await contact(db, 'contact.update', { id: submitted.id, status: 'replied', replyNote: 'Sent a reply.' })
  listed = await contact(db, 'contact.list', { status: 'replied' })
  assert.equal(listed.inquiries[0].reply_note, 'Sent a reply.')
  const imported = await contact(db, 'contact.importLegacy', {
    inquiries: [
      {
        name: 'Grace Hopper',
        email: 'grace@example.test',
        message: 'Legacy inquiry',
        createdAt: '2026-11-05T00:00:00.000Z',
      },
    ],
  })
  assert.equal(imported.imported, 1)
})

test('rejects malformed public submissions', async () => {
  await assert.rejects(
    contact(new DatabaseSync(':memory:'), 'contact.submit', { name: 'Ada', email: 'nope', message: 'Hello' }),
    (error) => error.status === 422,
  )
})
