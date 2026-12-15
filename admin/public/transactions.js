import { requestVerification } from './payments.js'

const money = (cents) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100)
const append = (parent, tag, text = '', className = '') => {
  const node = document.createElement(tag)
  node.textContent = text
  node.className = className
  parent.append(node)
  return node
}
const button = (parent, text, click, primary = false) => {
  const item = append(parent, 'button', text, primary ? '' : 'secondary')
  item.type = 'button'
  item.onclick = async () => {
    item.disabled = true
    try {
      await click()
    } finally {
      item.disabled = false
    }
  }
  return item
}

function download(name, value) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([value], { type: 'text/csv' }))
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
function receipt(entry) {
  const popup = window.open('', '_blank')
  if (!popup) return
  const doc = popup.document
  doc.title = entry.title
  const style = doc.createElement('style')
  style.textContent =
    'body{font:16px system-ui;margin:2rem;color:#10131e}h1{margin-bottom:.2rem}dl{display:grid;grid-template-columns:max-content 1fr;gap:.5rem 1rem}dt{font-weight:700}@media print{button{display:none}}'
  doc.head.append(style)
  const heading = doc.createElement('h1')
  heading.textContent = 'Patrick Fanella'
  doc.body.append(heading)
  const title = doc.createElement('h2')
  title.textContent = entry.title
  doc.body.append(title)
  const intro = doc.createElement('p')
  intro.textContent = 'Received from ' + entry.invoice.clientName
  doc.body.append(intro)
  const list = doc.createElement('dl')
  for (const [label, value] of [
    ['Amount', entry.amount],
    ['Method', entry.transaction.method],
    ['Reference', entry.transaction.reference],
    ['Date', entry.transaction.createdAt],
  ]) {
    const term = doc.createElement('dt')
    term.textContent = label
    const detail = doc.createElement('dd')
    detail.textContent = value
    list.append(term, detail)
  }
  doc.body.append(list)
  const print = doc.createElement('button')
  print.type = 'button'
  print.textContent = 'Print'
  print.onclick = () => popup.print()
  doc.body.append(print)
}

export async function renderTransactions(root, api) {
  root.replaceChildren()
  const heading = append(root, 'h1', 'Transactions')
  const panel = append(root, 'section', '', 'panel')
  const controls = append(panel, 'p', '', 'row')
  const search = document.createElement('input')
  search.placeholder = 'Search invoice or client'
  search.type = 'search'
  controls.append(search)
  const sandbox = document.createElement('input')
  sandbox.type = 'checkbox'
  sandbox.id = 'sandbox-transactions'
  const sandboxLabel = document.createElement('label')
  sandboxLabel.htmlFor = sandbox.id
  sandboxLabel.append(sandbox, ' Sandbox')
  controls.append(sandboxLabel)
  button(controls, 'Export CSV', async () =>
    download(
      'patrick-fanella-transactions.csv',
      (await api('ledger.csv', { query: search.value, sandbox: sandbox.checked })).csv,
    ),
  )
  const list = append(root, 'section')
  let revision = 0
  async function draw() {
    const request = ++revision
    const sandboxMode = sandbox.checked
    const query = search.value
    list.replaceChildren()
    append(list, 'p', 'Loading transactions…', 'muted')
    const { invoices } = await api('ledger.list', { query, sandbox: sandboxMode })
    // Do not let a slow sandbox request repopulate a live-mode view (or vice
    // versa). Each rendered row keeps the mode that created it.
    if (request !== revision || sandboxMode !== sandbox.checked || query !== search.value) return
    list.replaceChildren()
    if (!invoices.length) append(list, 'p', 'No sent invoice payments yet.')
    for (const entry of invoices) {
      const card = append(list, 'article', '', 'panel')
      append(card, 'h2', `${entry.invoice.number} · ${entry.invoice.clientName}`)
      append(card, 'p', `${money(entry.invoice.remainingCents)} outstanding · ${entry.invoice.status}`)
      const table = append(card, 'div')
      for (const row of entry.transactions) {
        const item = append(
          table,
          'p',
          `${row.kind} · ${row.method} · ${money(row.amountCents)} · ${row.state}`,
          'row',
        )
        append(
          item,
          'small',
          row.createdAt.slice(0, 10) +
            ' · ' +
            row.reference +
            (row.kind === 'payment' && row.source !== 'manual'
              ? row.metadata.feeKnown || row.feeCents
                ? ' · Fee ' + money(row.feeCents) + ' · Net ' + money(row.netCents)
                : ' · Fee pending'
              : ''),
        )
        if (row.kind === 'payment' && row.state === 'succeeded')
          button(item, 'Receipt', async () =>
            receipt(
              await api('ledger.receipt', {
                documentId: entry.invoice.id,
                transactionId: row.id,
                sandbox: sandboxMode,
              }),
            ),
          )
        if (['stripe', 'terminal'].includes(row.source) && row.kind === 'payment')
          button(item, 'Sync', async () => {
            await api('ledger.sync', {
              paymentIntent: row.metadata.paymentIntent || row.reference,
              sandbox: sandboxMode,
            })
            await draw()
          })
        if (
          ['stripe', 'terminal'].includes(row.source) &&
          row.kind === 'payment' &&
          row.state === 'succeeded'
        )
          button(item, 'Refund', async () => {
            const amount = window.prompt(`Refund amount, up to ${money(row.amountCents)}`)
            const amountCents = Math.round(Number(amount) * 100)
            if (!Number.isSafeInteger(amountCents) || amountCents < 1 || amountCents > row.amountCents) return
            const confirmation = await requestVerification({
              title: 'Issue Stripe refund',
              message: `${sandboxMode ? 'Sandbox' : 'Live'} refund of ${money(amountCents)} on invoice ${entry.invoice.number} for ${entry.invoice.clientName}.`,
            })
            if (!confirmation) return
            await api('ledger.refund', {
              documentId: entry.invoice.id,
              transactionId: row.id,
              amountCents,
              sandbox: sandboxMode,
              ...confirmation,
            })
            await draw()
          })
        if (row.kind === 'dispute' && !['won', 'lost', 'warning_closed'].includes(row.state))
          append(item, 'strong', 'Action required: disputed payment', 'status')
      }
      if (entry.invoice.status === 'sent') {
        const form = append(card, 'form', '', 'row')
        form.innerHTML =
          '<input name="amount" inputmode="decimal" placeholder="Amount" required><select name="method"><option value="cash">Cash</option><option value="check">Check</option><option value="ach">Direct ACH</option><option value="wire">Wire</option></select><input name="reference" placeholder="Reference" required><button>Record manual payment</button>'
        form.onsubmit = async (event) => {
          event.preventDefault()
          const fields = new FormData(form)
          const amount = Math.round(Number(fields.get('amount')) * 100)
          await api('ledger.manual', {
            documentId: entry.invoice.id,
            amountCents: amount,
            method: fields.get('method'),
            reference: fields.get('reference'),
            sandbox: sandboxMode,
          })
          await draw()
        }
      }
    }
  }
  search.oninput = () => draw().catch(() => {})
  sandbox.onchange = () => draw().catch(() => {})
  await draw()
}
