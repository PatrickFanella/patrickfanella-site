import { createBillingDraft } from './documents.mjs'
import { payments } from './payments.mjs'
import { initTime } from './time.mjs'

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status })
}
function date(value) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\d$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString().slice(0, 10) !== value
  )
    fail('Choose a valid date.')
  return value
}
function init(db) {
  initTime(db)
  db.exec(`CREATE TABLE IF NOT EXISTS office_expenses(
 id INTEGER PRIMARY KEY AUTOINCREMENT,project_id INTEGER NOT NULL REFERENCES office_billing_projects(id) ON DELETE RESTRICT,day TEXT NOT NULL,description TEXT NOT NULL,
 amount_cents INTEGER NOT NULL,approval TEXT NOT NULL,approved_by TEXT NOT NULL,receipt BLOB,extension TEXT,
 document_id INTEGER REFERENCES office_documents(id) ON DELETE SET NULL);`)
}
const expenseFields = 'id,day,description,amount_cents,approval,approved_by,extension,document_id'
function expense(db, action, input) {
  const id = Number(input.id)
  if (action === 'billing.receipt') {
    const row = db.prepare('SELECT receipt,extension FROM office_expenses WHERE id=?').get(id)
    if (!row?.receipt) fail('Receipt unavailable.', 404)
    return new Response(row.receipt, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="expense-' + id + '.' + row.extension + '"',
      },
    })
  }
  const row =
    id &&
    db
      .prepare('SELECT * FROM office_expenses WHERE id=? AND project_id=? AND document_id IS NULL')
      .get(id, input.projectId)
  if (input.id && !row) fail('Expense already billed or missing.', 409)
  if (action === 'billing.expense.delete') {
    if (!row) fail('Choose an expense.')
    db.prepare('DELETE FROM office_expenses WHERE id=?').run(id)
    return { ok: true }
  }
  const description = String(input.description ?? '').trim(),
    approver = String(input.approvedBy ?? '').trim()
  if (
    !description ||
    description.length > 300 ||
    !Number.isSafeInteger(input.amountCents) ||
    input.amountCents <= 0 ||
    input.amountCents > 99999999
  )
    fail('Enter an expense description and a positive amount.')
  if (
    !['pending', 'approved', 'internal', 'declined'].includes(input.approval) ||
    approver.length > 160 ||
    (input.approval === 'approved' && !approver)
  )
    fail('Record who approved reimbursement.')
  let receipt = row?.receipt ?? null,
    extension = row?.extension ?? null
  if (input.receipt) {
    const data = Buffer.from(String(input.receipt), 'base64')
    if (data.length > 8 * 1024 * 1024) fail('Receipts can be up to 8 MB.', 413)
    extension =
      data.subarray(0, 5).toString() === '%PDF-'
        ? 'pdf'
        : data.subarray(0, 3).toString('hex') === 'ffd8ff'
          ? 'jpg'
          : data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
            ? 'png'
            : null
    if (!extension) fail('Attach a PDF, JPEG or PNG receipt.')
    receipt = data
  }
  const values = [
    date(input.day),
    description,
    input.amountCents,
    input.approval,
    approver,
    receipt,
    extension,
  ]
  if (row)
    db.prepare(
      'UPDATE office_expenses SET day=?,description=?,amount_cents=?,approval=?,approved_by=?,receipt=?,extension=? WHERE id=?',
    ).run(...values, id)
  else
    db.prepare(
      'INSERT INTO office_expenses(day,description,amount_cents,approval,approved_by,receipt,extension,project_id) VALUES(?,?,?,?,?,?,?,?)',
    ).run(...values, input.projectId)
  return { ok: true }
}

function draft(db, project, input, lines, paymentKey) {
  const client = db.prepare('SELECT * FROM office_clients WHERE id=?').get(project.client_id)
  if (!client) fail('Client no longer available.')
  const p = JSON.parse(client.profile)
  const { version, settings, available } = payments(db, 'payments.get', {}, paymentKey)
  const dates = lines.map((line) => line.day).sort()
  const data = {
    issued: date(input.issued),
    agreement: p.agreement,
    reference: project.name,
    purchaseOrder: p.purchaseOrder,
    paymentTermsDays: p.paymentTermsDays,
    client: {
      name: client.name,
      address: JSON.parse(client.address),
      email: p.billingEmail || client.email,
      attention: p.billingContact || (p.billingEmail ? '' : client.attention),
    },
    period: { from: dates[0], to: dates.at(-1) },
    payment: {
      ...settings.defaults,
      version: available ? version : 0,
      includeBank: false,
      includeWire: false,
    },
    items: invoiceItems(lines),
  }
  return createBillingDraft(db, client.id, data, paymentKey)
}

const sources = { time: 'office_time_entries', charge: 'office_billing_charges', expense: 'office_expenses' }
function entries(db, id) {
  const rows = []
  for (const [kind, table] of Object.entries(sources)) {
    const fields = kind === 'expense' ? expenseFields : '*'
    for (const row of db
      .prepare('SELECT ' + fields + ' FROM ' + table + ' WHERE project_id=? ORDER BY id DESC')
      .all(id)) {
      const day = kind === 'time' ? row.started_at.slice(0, 10) : row.day || row.occurred_on
      const amount =
        kind === 'time'
          ? row.billable
            ? Math.round((row.seconds * row.rate_cents) / 3600)
            : 0
          : row.amount_cents
      const eligible =
        kind === 'expense'
          ? row.approval === 'approved'
          : row.billable && (kind !== 'time' || row.state === 'stopped')
      rows.push({
        ...row,
        kind,
        day,
        amount,
        key: kind + '-' + row.id,
        ready: !!(eligible && !row.document_id && amount > 0),
      })
    }
  }
  return rows.sort((a, b) => b.day.localeCompare(a.day))
}
function invoiceItems(lines) {
  const groups = new Map()
  for (const line of lines) {
    const key = line.kind === 'time' ? JSON.stringify([line.description, line.rate_cents]) : line.key
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(line)
  }
  return [...groups.values()].map((group) => {
    const first = group[0]
    const description = (first.kind === 'expense' ? 'Expense — ' : '') + first.description
    const dates = [...new Set(group.map((x) => x.day))].sort().join(', ')
    if (first.kind !== 'time') return { description, detail: dates, amount: first.amount / 100 }
    const seconds = group.reduce((n, line) => n + line.seconds, 0)
    const total = group.reduce((n, line) => n + line.amount, 0)
    const hours = Number((seconds / 3600).toFixed(4))
    // Preserve the sum of individually rounded time entries, including short timer runs.
    if (Math.round(hours * first.rate_cents) === total)
      return { description, detail: dates, quantity: hours, rate: first.rate_cents / 100, unit: 'hr' }
    return {
      description,
      detail:
        dates + ' · ' + hours + ' hr at $' + (first.rate_cents / 100).toFixed(2) + '/hr, rounded per entry',
      amount: total / 100,
    }
  })
}

export function billing(db, action, input = {}, { paymentKey } = {}) {
  init(db)
  if (action === 'billing.receipt') return expense(db, action, input)
  if (!Number.isSafeInteger(input.projectId)) fail('Select a billing project.')
  const project = db.prepare('SELECT * FROM office_billing_projects WHERE id=?').get(input.projectId)
  if (!project) fail('Project unavailable.', 404)
  if (['billing.expense.save', 'billing.expense.delete'].includes(action)) return expense(db, action, input)
  if (action === 'billing.entries') return { entries: entries(db, project.id) }
  if (action !== 'billing.draft') fail('Unknown billing action.', 404)
  const selected = input.selected
  if (!Array.isArray(selected) || !selected.length || selected.length > 500)
    fail('Select between 1 and 500 billable items.')
  db.exec('BEGIN IMMEDIATE')
  try {
    const available = new Map(
      entries(db, project.id)
        .filter((line) => line.ready)
        .map((line) => [line.key, line]),
    )
    const lines = selected.map((item) => {
      const row = available.get(item.key)
      if (!row || item.amount !== row.amount || item.day !== row.day || item.description !== row.description)
        fail('Work has changed or is already invoiced. Refresh the project.', 409)
      available.delete(item.key)
      return row
    })
    const document = draft(db, project, input, lines, paymentKey)
    for (const line of lines)
      db.prepare('UPDATE ' + sources[line.kind] + ' SET document_id=? WHERE id=?').run(document.id, line.id)
    db.exec('COMMIT')
    return { documentId: document.id, number: document.data.number }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
