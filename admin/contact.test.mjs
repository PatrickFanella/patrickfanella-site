import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import resume from '../src/content/resume.json' with { type: 'json' }
import { contact } from './contact.mjs'

test('stores, lists, updates and imports inquiries', async () => {
  delete process.env.RESEND_API_KEY
  delete process.env.BREVO_API_KEY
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

test('Brevo notifies the owner privately and acknowledges the visitor with current engagement information', async (t) => {
  const db = new DatabaseSync(':memory:')
  process.env.BREVO_API_KEY = 'fixture'
  process.env.CONTACT_NOTIFICATION_TO = 'owner@example.test'
  process.env.CONTACT_NOTIFICATION_FROM = 'site@example.test'
  const send = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 201 }))
  await contact(db, 'contact.submit', {
    name: 'Visitor',
    email: 'visitor@example.test',
    message: 'Private text',
  })
  assert.equal(send.mock.calls.length, 2)
  const [ownerUrl, ownerRequest] = send.mock.calls[0].arguments
  assert.equal(ownerUrl, 'https://api.brevo.com/v3/smtp/email')
  assert.equal(ownerRequest.headers['api-key'], 'fixture')
  const owner = JSON.parse(ownerRequest.body)
  assert.equal(owner.sender.email, 'site@example.test')
  assert.equal(owner.to[0].email, 'owner@example.test')
  assert.match(owner.textContent, /patrickfanella.co\/admin\//)
  assert.doesNotMatch(ownerRequest.body, /visitor|private text/i)

  const [visitorUrl, visitorRequest] = send.mock.calls[1].arguments
  assert.equal(visitorUrl, 'https://api.brevo.com/v3/smtp/email')
  const visitor = JSON.parse(visitorRequest.body)
  assert.equal(visitor.to[0].email, 'visitor@example.test')
  assert.equal(visitor.replyTo.email, resume.email)
  assert.doesNotMatch(visitorRequest.body, /owner@example/)
  assert.match(visitor.textContent, /respond promptly/)
  assert.match(visitor.textContent, /\$100–\$125 USD/)
  assert.match(visitor.textContent, /patrickfanella.co\/contact/)
  assert.doesNotMatch(visitorRequest.body, /Visitor|Private text/)
})

test('keeps owner alerts while deduplicating visitor receipts for one hour', async (t) => {
  const db = new DatabaseSync(':memory:')
  process.env.BREVO_API_KEY = 'fixture'
  process.env.CONTACT_NOTIFICATION_TO = 'owner@example.test'
  process.env.CONTACT_NOTIFICATION_FROM = 'site@example.test'
  const send = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 201 }))
  for (const message of ['First request', 'Follow-up request'])
    await contact(db, 'contact.submit', { name: 'Visitor', email: 'VISITOR@example.test', message })
  assert.equal((await contact(db, 'contact.list')).inquiries.length, 2)
  assert.equal(send.mock.calls.length, 3)
  const recipients = send.mock.calls.map((call) => JSON.parse(call.arguments[1].body).to[0].email)
  assert.deepEqual(recipients, ['owner@example.test', 'visitor@example.test', 'owner@example.test'])
})

test('stores inquiries when the configured provider fails', async (t) => {
  const db = new DatabaseSync(':memory:')
  process.env.BREVO_API_KEY = 'fixture'
  process.env.CONTACT_NOTIFICATION_TO = 'owner@example.test'
  process.env.CONTACT_NOTIFICATION_FROM = 'site@example.test'
  const send = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 500 }))
  const submitted = await contact(db, 'contact.submit', {
    name: 'Visitor',
    email: 'visitor@example.test',
    message: 'Please respond.',
  })
  assert.equal(submitted.accepted, true)
  assert.equal((await contact(db, 'contact.list')).inquiries.length, 1)
  assert.equal(send.mock.calls.length, 2)
})

test('does not send to malformed configured addresses', async (t) => {
  const db = new DatabaseSync(':memory:')
  process.env.BREVO_API_KEY = 'fixture'
  process.env.CONTACT_NOTIFICATION_TO = 'bad\naddress@example.test'
  process.env.CONTACT_NOTIFICATION_FROM = 'site@example.test'
  const send = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 201 }))
  await contact(db, 'contact.submit', {
    name: 'Visitor',
    email: 'visitor@example.test',
    message: 'Please respond.',
  })
  assert.equal(send.mock.calls.length, 1)
  assert.equal(JSON.parse(send.mock.calls[0].arguments[1].body).to[0].email, 'visitor@example.test')
})
