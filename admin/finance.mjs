import { invoiceTotals } from '../business/lib.mjs'

const parse = (value, fallback = {}) => {
  try {
    return value ? JSON.parse(value) : fallback
  } catch {
    return fallback
  }
}

const table = (db, name) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)

const month = (value) => {
  const match = /^(\d{4}-\d{2})/.exec(String(value || ''))
  return match ? match[1] : 'Undated'
}

const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0)

function add(bucket, key) {
  if (!bucket.has(key))
    bucket.set(key, {
      key,
      grossCents: 0,
      reversalsCents: 0,
      netCents: 0,
      feesCents: 0,
      feePendingCount: 0,
      legacyCents: 0,
      outstandingCents: 0,
      invoiceCount: 0,
    })
  return bucket.get(key)
}

/**
 * Read-only accounting roll-up. Ledger entries are authoritative when present.
 * Older paid invoices with no ledger history are shown separately as legacy income.
 */
export function finance(db, action, input = {}) {
  if (!String(action).startsWith('finance.'))
    throw Object.assign(Error('Unknown finance action.'), { status: 404 })
  if (action !== 'finance.summary') throw Object.assign(Error('Unknown finance action.'), { status: 404 })
  const from = /^\d{4}-\d{2}$/.test(String(input.from || '')) ? input.from : null
  const to = /^\d{4}-\d{2}$/.test(String(input.to || '')) ? input.to : null
  const include = (value) => (!from || value >= from) && (!to || value <= to)
  const clientRows = table(db, 'office_clients') ? db.prepare('SELECT id,name FROM office_clients').all() : []
  const clientNames = new Map(clientRows.map((row) => [row.id, row.name]))
  const documents = table(db, 'office_documents')
    ? db
        .prepare(
          "SELECT id,status,client_id,data,created_at,updated_at FROM office_documents WHERE type='invoice'",
        )
        .all()
    : []
  const documentInfo = new Map()
  const clients = new Map()
  const months = new Map()
  let outstandingCents = 0
  let invoiceCount = 0
  let legacyCount = 0
  for (const row of documents) {
    const data = parse(row.data)
    let totals
    try {
      totals = invoiceTotals(data)
    } catch {
      continue
    }
    const client = clientNames.get(row.client_id) || data.client?.name || 'Unassigned client'
    documentInfo.set(row.id, { row, data, totals, client })
    if (row.status === 'draft') continue
    invoiceCount++
  }
  // A dispute only becomes a cash reversal when Stripe closes it as lost. A won
  // or still-open dispute must not make the income statement look refunded.
  const ledgerRows = table(db, 'office_payment_ledger')
    ? db
        .prepare(
          `SELECT document_id,kind,source,amount_cents,fee_cents,state,metadata,created_at
           FROM office_payment_ledger
           WHERE state='succeeded' OR (kind='dispute' AND state='lost')`,
        )
        .all()
    : []
  const ledgerDocuments = new Set(ledgerRows.map((row) => row.document_id))
  const collected = new Map()
  for (const row of ledgerRows) {
    const item = documentInfo.get(row.document_id)
    if (!item) continue
    const key = month(row.created_at)
    if (!include(key)) continue
    const amount = number(row.amount_cents)
    if (amount > 0 && ['payment', 'adjustment'].includes(row.kind))
      collected.set(row.document_id, (collected.get(row.document_id) || 0) + amount)
    const client = add(clients, item.client)
    const period = add(months, key)
    for (const bucket of [client, period]) {
      bucket.netCents += amount
      if (amount > 0) bucket.grossCents += amount
      else bucket.reversalsCents += -amount
      if (amount > 0 && ['payment', 'adjustment'].includes(row.kind)) {
        bucket.feesCents += number(row.fee_cents)
        const metadata = parse(row.metadata)
        if (row.source !== 'manual' && !metadata.feeKnown && !number(row.fee_cents)) bucket.feePendingCount++
      }
    }
  }
  for (const item of documentInfo.values()) {
    if (item.row.status === 'draft' || item.row.status === 'paid') continue
    const due = Math.max(0, item.totals.subtotal - item.totals.paid - (collected.get(item.row.id) || 0))
    outstandingCents += due
    add(clients, item.client).outstandingCents += due
  }
  // A historical paid invoice with no ledger lines still belongs in reporting.
  for (const item of documentInfo.values()) {
    if (item.row.status !== 'paid' || ledgerDocuments.has(item.row.id)) continue
    const key = month(item.row.updated_at || item.data.issued || item.row.created_at)
    if (!include(key)) continue
    // Older invoices stored received payments on the document. When there is
    // no amount, a historical paid state represents the full invoice.
    const amount = item.totals.paid > 0 ? item.totals.paid : item.totals.subtotal
    const client = add(clients, item.client)
    const period = add(months, key)
    for (const bucket of [client, period]) {
      bucket.grossCents += amount
      bucket.netCents += amount
      bucket.legacyCents += amount
    }
    legacyCount++
  }
  for (const [client, bucket] of clients) {
    bucket.key = client
    bucket.invoiceCount += documents.filter(
      (row) => documentInfo.get(row.id)?.client === client && row.status !== 'draft',
    ).length
  }
  const sorted = (rows) => rows.sort((a, b) => b.netCents - a.netCents || a.key.localeCompare(b.key))
  const periods = [...months.values()].sort((a, b) => a.key.localeCompare(b.key))
  const incomeByClient = sorted([...clients.values()])
  const totals = [...months.values()].reduce(
    (sum, item) => {
      for (const key of [
        'grossCents',
        'reversalsCents',
        'netCents',
        'feesCents',
        'legacyCents',
        'feePendingCount',
      ])
        sum[key] += item[key]
      return sum
    },
    { grossCents: 0, reversalsCents: 0, netCents: 0, feesCents: 0, legacyCents: 0, feePendingCount: 0 },
  )
  return {
    totals: {
      ...totals,
      afterFeesCents: totals.netCents - totals.feesCents,
      outstandingCents,
      invoiceCount,
      legacyCount,
    },
    periods,
    incomeByClient,
    asOf: new Date().toISOString(),
    scope: { from, to },
  }
}
