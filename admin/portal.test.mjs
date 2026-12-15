import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { recordPayment } from './ledger.mjs'
import { portal, publicPortal, sendReminders } from './portal.mjs'

function db() {
  const value = new DatabaseSync(':memory:')
  value.exec(
    `CREATE TABLE office_clients(id INTEGER PRIMARY KEY,name TEXT,email TEXT); CREATE TABLE office_documents(id INTEGER PRIMARY KEY,type TEXT,status TEXT,client_id INTEGER,data TEXT);`,
  )
  value.prepare('INSERT INTO office_clients VALUES(?,?,?)').run(1, 'Client', 'client@example.test')
  value.prepare('INSERT INTO office_documents VALUES(?,?,?,?,?)').run(
    1,
    'invoice',
    'sent',
    1,
    JSON.stringify({
      type: 'invoice',
      number: '2026-001',
      issued: '2026-01-01',
      paymentTermsDays: 7,
      items: [{ description: 'Work', amount: 100 }],
    }),
  )
  value.prepare('INSERT INTO office_documents VALUES(?,?,?,?,?)').run(
    2,
    'invoice',
    'draft',
    1,
    JSON.stringify({
      type: 'invoice',
      number: 'Draft',
      issued: '2026-01-01',
      items: [{ description: 'No', amount: 1 }],
    }),
  )
  return value
}
const context = {
  origin: 'https://office.test',
  reauthenticate: async () => {},
}
test('client portals are revocable, scoped, and make reminders explicit', async () => {
  const value = db()
  assert.throws(() => portal(value, 'portal.create', { clientId: 1 }, {}), /Verify/)
  const created = await portal(value, 'portal.create', { clientId: 1, expiresDays: 30 }, context)
  assert.match(created.portal.url, /\/pay\/portal\/[A-Za-z0-9_-]{43}$/)
  const page = await publicPortal(value, new URL(created.portal.url).pathname, {
    origin: 'https://office.test',
  })
  const html = await page.text()
  assert.match(html, /2026-001/)
  assert.doesNotMatch(html, /Draft/)
  recordPayment(value, {
    documentId: 1,
    source: 'manual',
    reference: 'manual-portal-partial-1',
    amountCents: 2500,
    method: 'check',
  })
  const partialPage = await publicPortal(value, new URL(created.portal.url).pathname, {
    origin: 'https://office.test',
  })
  const partialHtml = await partialPage.text()
  assert.match(partialHtml, /\$75\.00 due/)
  assert.match(partialHtml, /Payment history/)
  assert.doesNotMatch(partialHtml, /manual-portal-partial-1/)
  assert.equal(
    (
      await publicPortal(value, '/pay/portal/not-a-token', {
        origin: 'https://office.test',
      })
    ).status,
    404,
  )
  await assert.rejects(
    portal(value, 'portal.reminders.save', { clientId: 1, enabled: true, reminderDays: 7 }, context),
    /Preview/,
  )
  const preview = portal(value, 'portal.reminders.preview', { clientId: 1 }, context)
  assert.match((await preview).preview.text, /is overdue/)
  await portal(
    value,
    'portal.reminders.save',
    { clientId: 1, enabled: true, reminderDays: 7, previewed: true },
    context,
  )
  assert.equal((await sendReminders(value, { origin: 'https://office.test' })).sent, 0)
  let sent = 0
  await sendReminders(value, {
    origin: 'https://office.test',
    send: async ({ to, text }) => {
      sent++
      assert.equal(to, 'client@example.test')
      assert.match(text, /pay\/portal/)
      return true
    },
  })
  assert.equal(sent, 1)
  value.prepare('UPDATE office_clients SET email=? WHERE id=1').run('changed@example.test')
  value.prepare('UPDATE office_client_portals SET last_reminded_at=NULL WHERE client_id=1').run()
  assert.equal(
    (
      await sendReminders(value, {
        origin: 'https://office.test',
        send: async () => true,
      })
    ).sent,
    0,
  )
  await portal(value, 'portal.revoke', { clientId: 1 }, context)
  assert.equal(
    (
      await publicPortal(value, new URL(created.portal.url).pathname, {
        origin: 'https://office.test',
      })
    ).status,
    404,
  )
})
