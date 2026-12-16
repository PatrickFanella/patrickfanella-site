const iso = () => new Date().toISOString()
const fail = (message, status = 400) => Object.assign(new Error(message), { status })
const exists = (db, table) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
const id = (value, label = 'record') => {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 1) throw fail(`Choose a ${label}.`)
  return number
}
const text = (value, label, max = 500) => {
  const result = String(value ?? '').trim()
  if (!result || result.length > max) throw fail(`Enter a ${label}.`)
  return result
}
const cents = (value, label = 'amount') => {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0 || number > 999999.99) throw fail(`Enter a valid ${label}.`)
  return Math.round(number * 100)
}
const seconds = (value) => {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 0 || number > 31536000) throw fail('Enter a valid duration.')
  return number
}
function timestamp(value) {
  const d = new Date(value)
  if (typeof value !== 'string' || !Number.isFinite(d.getTime())) throw fail('Choose a valid work date.')
  return d.toISOString()
}
const projectKinds = new Set(['fixed', 'hourly', 'retainer', 'milestone', 'mixed'])
const chargeKinds = new Set(['fixed', 'retainer', 'milestone'])

export function initTime(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS office_client_rates (
      client_id INTEGER PRIMARY KEY REFERENCES office_clients(id) ON DELETE CASCADE,
      hourly_rate_cents INTEGER NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS office_billing_projects (
      id INTEGER PRIMARY KEY, client_id INTEGER NOT NULL REFERENCES office_clients(id) ON DELETE CASCADE,
      name TEXT NOT NULL, billing_kind TEXT NOT NULL CHECK(billing_kind IN ('fixed','hourly','retainer','milestone','mixed')),
      hourly_rate_cents INTEGER, fixed_cents INTEGER, retainer_cents INTEGER, milestone_cents INTEGER,
      notes TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS office_billing_projects_client ON office_billing_projects(client_id,active);
    CREATE TABLE IF NOT EXISTS office_time_entries (
      id INTEGER PRIMARY KEY, client_id INTEGER NOT NULL REFERENCES office_clients(id) ON DELETE RESTRICT,
      project_id INTEGER REFERENCES office_billing_projects(id) ON DELETE SET NULL,
      description TEXT NOT NULL, billable INTEGER NOT NULL DEFAULT 1, rate_cents INTEGER NOT NULL DEFAULT 0,
      seconds INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL CHECK(state IN ('running','paused','stopped')) DEFAULT 'stopped',
      started_at TEXT NOT NULL, stopped_at TEXT, running_since TEXT, document_id INTEGER REFERENCES office_documents(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS office_time_entries_unbilled ON office_time_entries(client_id,document_id,state);
    CREATE TABLE IF NOT EXISTS office_time_pauses (
      id INTEGER PRIMARY KEY, entry_id INTEGER NOT NULL REFERENCES office_time_entries(id) ON DELETE CASCADE,
      started_at TEXT NOT NULL, ended_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS office_time_open_pause ON office_time_pauses(entry_id) WHERE ended_at IS NULL;
    CREATE TABLE IF NOT EXISTS office_billing_charges (
      id INTEGER PRIMARY KEY, client_id INTEGER NOT NULL REFERENCES office_clients(id) ON DELETE RESTRICT,
      project_id INTEGER REFERENCES office_billing_projects(id) ON DELETE SET NULL,
      charge_kind TEXT NOT NULL CHECK(charge_kind IN ('fixed','retainer','milestone','expense')),
      description TEXT NOT NULL, amount_cents INTEGER NOT NULL, occurred_on TEXT NOT NULL,
      billable INTEGER NOT NULL DEFAULT 1, document_id INTEGER REFERENCES office_documents(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS office_billing_charges_unbilled ON office_billing_charges(client_id,document_id);
  `)
}
function client(db, clientId) {
  const row = db.prepare('SELECT id,name FROM office_clients WHERE id=?').get(clientId)
  if (!row) throw fail('Client not found.', 404)
  return row
}
function project(db, projectId) {
  const row = db.prepare('SELECT * FROM office_billing_projects WHERE id=?').get(projectId)
  if (!row) throw fail('Billing project not found.', 404)
  return row
}
function entry(db, entryId) {
  const row = db.prepare('SELECT * FROM office_time_entries WHERE id=?').get(entryId)
  if (!row) throw fail('Time entry not found.', 404)
  return row
}
function rate(db, clientId, projectId, value) {
  if (value != null && value !== '') return cents(value, 'hourly rate')
  if (projectId) {
    const result = project(db, projectId).hourly_rate_cents
    if (Number.isInteger(result)) return result
  }
  return (
    db.prepare('SELECT hourly_rate_cents FROM office_client_rates WHERE client_id=?').get(clientId)
      ?.hourly_rate_cents ?? 0
  )
}
const viewEntry = (row) => ({
  ...row,
  billable: !!row.billable,
  amountCents: Math.round((row.seconds / 3600) * row.rate_cents),
})
const viewProject = (row) => ({ ...row, active: !!row.active })
function mutable(row) {
  if (row.document_id) throw fail('This item is linked to an invoice and cannot be changed.', 409)
}
function currentTimer(db) {
  return db.prepare("SELECT id FROM office_time_entries WHERE state='running' LIMIT 1").get()
}
function list(db, clientId = null) {
  const where = clientId ? 'WHERE e.client_id=?' : ''
  const values = clientId ? [clientId] : []
  const entries = db
    .prepare(
      `SELECT e.*,c.name client_name,p.name project_name FROM office_time_entries e JOIN office_clients c ON c.id=e.client_id LEFT JOIN office_billing_projects p ON p.id=e.project_id ${where} ORDER BY e.updated_at DESC,e.id DESC`,
    )
    .all(...values)
    .map(viewEntry)
  const charges = db
    .prepare(
      `SELECT b.*,c.name client_name,p.name project_name FROM office_billing_charges b JOIN office_clients c ON c.id=b.client_id LEFT JOIN office_billing_projects p ON p.id=b.project_id ${clientId ? 'WHERE b.client_id=?' : ''} ORDER BY b.occurred_on DESC,b.id DESC`,
    )
    .all(...values)
    .map((row) => ({ ...row, billable: !!row.billable }))
  const unbilledEntries = entries.filter((row) => row.billable && !row.document_id && row.state === 'stopped')
  const unbilledCharges = charges.filter((row) => row.billable && !row.document_id)
  return {
    entries,
    charges,
    unbilledEntries,
    unbilledCharges,
    unbilledCents:
      unbilledEntries.reduce((total, row) => total + row.amountCents, 0) +
      unbilledCharges.reduce((total, row) => total + row.amount_cents, 0),
  }
}
function createEntry(db, input, running) {
  const clientId = id(input.clientId, 'client')
  client(db, clientId)
  const projectId = input.projectId ? id(input.projectId, 'billing project') : null
  if (projectId && project(db, projectId).client_id !== clientId)
    throw fail('Choose a project for this client.')
  if (running && currentTimer(db)) throw fail('Stop or pause the current timer first.', 409)
  const stamp = iso()
  const result = db
    .prepare(
      'INSERT INTO office_time_entries(client_id,project_id,description,billable,rate_cents,seconds,state,started_at,stopped_at,running_since,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    )
    .run(
      clientId,
      projectId,
      text(input.description, 'description', 2000),
      input.billable === false ? 0 : 1,
      rate(db, clientId, projectId, input.rate),
      input.seconds == null ? 0 : seconds(input.seconds),
      running ? 'running' : 'stopped',
      running || !input.startedAt ? stamp : timestamp(input.startedAt),
      running ? null : input.stoppedAt ? timestamp(input.stoppedAt) : stamp,
      running ? stamp : null,
      stamp,
      stamp,
    )
  return viewEntry(entry(db, Number(result.lastInsertRowid)))
}
function stop(db, row) {
  const stamp = iso()
  let total = row.seconds
  if (row.state === 'running' && row.running_since)
    total += Math.max(0, Math.round((Date.parse(stamp) - Date.parse(row.running_since)) / 1000))
  if (row.state === 'paused')
    db.prepare('UPDATE office_time_pauses SET ended_at=? WHERE entry_id=? AND ended_at IS NULL').run(
      stamp,
      row.id,
    )
  db.prepare(
    "UPDATE office_time_entries SET seconds=?,state='stopped',stopped_at=?,running_since=NULL,updated_at=? WHERE id=?",
  ).run(total, stamp, stamp, row.id)
  return viewEntry(entry(db, row.id))
}
export async function time(db, action, input = {}) {
  initTime(db)
  if (!exists(db, 'office_clients') || !exists(db, 'office_documents'))
    throw fail('Initialize clients and documents first.', 503)
  if (action === 'time.list' || action === 'time.unbilled') {
    const clientId = input.clientId ? id(input.clientId, 'client') : null
    return {
      clients: db
        .prepare('SELECT id,name,profile FROM office_clients ORDER BY name COLLATE NOCASE')
        .all()
        .map(({ id, name, profile }) => {
          const { project, fixedFee, hourlyRate } = JSON.parse(profile)
          return { id, name, profile: { project, fixedFee, hourlyRate } }
        }),
      projects: db
        .prepare('SELECT * FROM office_billing_projects ORDER BY active DESC,name COLLATE NOCASE')
        .all()
        .map(viewProject),
      rates: db.prepare('SELECT * FROM office_client_rates').all(),
      ...list(db, clientId),
    }
  }
  if (action === 'time.client-rate.save') {
    const clientId = id(input.clientId, 'client')
    client(db, clientId)
    const hourlyRateCents = cents(input.hourlyRate, 'hourly rate')
    db.prepare(
      'INSERT INTO office_client_rates(client_id,hourly_rate_cents,updated_at) VALUES(?,?,?) ON CONFLICT(client_id) DO UPDATE SET hourly_rate_cents=excluded.hourly_rate_cents,updated_at=excluded.updated_at',
    ).run(clientId, hourlyRateCents, iso())
    return { clientId, hourlyRateCents }
  }
  if (action === 'time.project.save') {
    const clientId = id(input.clientId, 'client')
    client(db, clientId)
    const billingKind = text(input.billingKind, 'billing type', 20)
    if (!projectKinds.has(billingKind)) throw fail('Choose a billing type.')
    const values = [
      text(input.name, 'project name'),
      billingKind,
      input.hourlyRate === '' || input.hourlyRate == null ? null : cents(input.hourlyRate, 'hourly rate'),
      input.fixedFee === '' || input.fixedFee == null ? null : cents(input.fixedFee, 'fixed fee'),
      input.retainer === '' || input.retainer == null ? null : cents(input.retainer, 'retainer'),
      input.milestone === '' || input.milestone == null ? null : cents(input.milestone, 'milestone'),
      String(input.notes ?? '')
        .trim()
        .slice(0, 5000),
      input.active === false ? 0 : 1,
    ]
    const stamp = iso()
    if (input.id) {
      const row = project(db, id(input.id, 'billing project'))
      if (row.client_id !== clientId) throw fail('A project cannot change client.')
      db.prepare(
        'UPDATE office_billing_projects SET name=?,billing_kind=?,hourly_rate_cents=?,fixed_cents=?,retainer_cents=?,milestone_cents=?,notes=?,active=?,updated_at=? WHERE id=?',
      ).run(...values, stamp, row.id)
      return { project: viewProject(project(db, row.id)) }
    }
    const result = db
      .prepare(
        'INSERT INTO office_billing_projects(client_id,name,billing_kind,hourly_rate_cents,fixed_cents,retainer_cents,milestone_cents,notes,active,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(clientId, ...values, stamp, stamp)
    return { project: viewProject(project(db, Number(result.lastInsertRowid))) }
  }
  if (action === 'time.entry.start') return { entry: createEntry(db, input, true) }
  if (action === 'time.entry.save') return { entry: createEntry(db, input, false) }
  if (action === 'time.entry.pause') {
    const row = entry(db, id(input.id, 'time entry'))
    mutable(row)
    if (row.state !== 'running') throw fail('Only a running timer can be paused.', 409)
    const stamp = iso()
    const total =
      row.seconds + Math.max(0, Math.round((Date.parse(stamp) - Date.parse(row.running_since)) / 1000))
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(
        "UPDATE office_time_entries SET seconds=?,state='paused',running_since=NULL,updated_at=? WHERE id=? AND state='running'",
      ).run(total, stamp, row.id)
      db.prepare('INSERT INTO office_time_pauses(entry_id,started_at) VALUES(?,?)').run(row.id, stamp)
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
    return { entry: viewEntry(entry(db, row.id)) }
  }
  if (action === 'time.entry.resume') {
    const row = entry(db, id(input.id, 'time entry'))
    mutable(row)
    if (row.state !== 'paused') throw fail('Only a paused timer can resume.', 409)
    if (currentTimer(db)) throw fail('Stop or pause the current timer first.', 409)
    const stamp = iso()
    db.exec('BEGIN IMMEDIATE')
    try {
      if (
        !db
          .prepare(
            "UPDATE office_time_entries SET state='running',running_since=?,updated_at=? WHERE id=? AND state='paused'",
          )
          .run(stamp, stamp, row.id).changes
      )
        throw fail('Timer changed. Reload and try again.', 409)
      db.prepare('UPDATE office_time_pauses SET ended_at=? WHERE entry_id=? AND ended_at IS NULL').run(
        stamp,
        row.id,
      )
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
    return { entry: viewEntry(entry(db, row.id)) }
  }
  if (action === 'time.entry.stop') {
    const row = entry(db, id(input.id, 'time entry'))
    mutable(row)
    return { entry: row.state === 'stopped' ? viewEntry(row) : stop(db, row) }
  }
  if (action === 'time.entry.update') {
    const row = entry(db, id(input.id, 'time entry'))
    mutable(row)
    if (row.state !== 'stopped') throw fail('Stop the timer before editing it.', 409)
    const projectId = input.projectId ? id(input.projectId, 'billing project') : null
    if (projectId && project(db, projectId).client_id !== row.client_id)
      throw fail('Choose a project for this client.')
    db.prepare(
      'UPDATE office_time_entries SET project_id=?,description=?,billable=?,rate_cents=?,seconds=?,started_at=?,updated_at=? WHERE id=?',
    ).run(
      projectId,
      text(input.description, 'description', 2000),
      input.billable === false ? 0 : 1,
      rate(db, row.client_id, projectId, input.rate),
      seconds(input.seconds),
      input.startedAt ? timestamp(input.startedAt) : row.started_at,
      iso(),
      row.id,
    )
    return { entry: viewEntry(entry(db, row.id)) }
  }
  if (action === 'time.entry.delete') {
    const row = entry(db, id(input.id, 'time entry'))
    mutable(row)
    db.prepare('DELETE FROM office_time_entries WHERE id=?').run(row.id)
    return { deleted: true }
  }
  if (action === 'time.charge.save') {
    const clientId = id(input.clientId, 'client')
    client(db, clientId)
    const projectId = input.projectId ? id(input.projectId, 'billing project') : null
    if (projectId && project(db, projectId).client_id !== clientId)
      throw fail('Choose a project for this client.')
    const chargeKind = text(input.chargeKind, 'charge type', 20)
    if (!chargeKinds.has(chargeKind))
      throw fail('Choose a flat fee, retainer or milestone. Use Expenses for reimbursements.')
    const values = [
      projectId,
      chargeKind,
      text(input.description, 'description', 2000),
      cents(input.amount),
      input.occurredOn ? timestamp(input.occurredOn).slice(0, 10) : iso().slice(0, 10),
      input.billable === false ? 0 : 1,
    ]
    if (input.id) {
      const row = db.prepare('SELECT * FROM office_billing_charges WHERE id=?').get(id(input.id, 'charge'))
      if (!row) throw fail('Charge not found.', 404)
      mutable(row)
      if (row.client_id !== clientId) throw fail('A charge cannot change client.')
      db.prepare(
        'UPDATE office_billing_charges SET project_id=?,charge_kind=?,description=?,amount_cents=?,occurred_on=?,billable=?,updated_at=? WHERE id=?',
      ).run(...values, iso(), row.id)
      return { charge: db.prepare('SELECT * FROM office_billing_charges WHERE id=?').get(row.id) }
    }
    const result = db
      .prepare(
        'INSERT INTO office_billing_charges(client_id,project_id,charge_kind,description,amount_cents,occurred_on,billable,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(clientId, ...values, iso(), iso())
    return {
      charge: db
        .prepare('SELECT * FROM office_billing_charges WHERE id=?')
        .get(Number(result.lastInsertRowid)),
    }
  }
  if (action === 'time.charge.delete') {
    const row = db.prepare('SELECT * FROM office_billing_charges WHERE id=?').get(id(input.id, 'charge'))
    if (!row) throw fail('Charge not found.', 404)
    mutable(row)
    db.prepare('DELETE FROM office_billing_charges WHERE id=?').run(row.id)
    return { deleted: true }
  }
  throw fail('Unknown time action.', 404)
}
