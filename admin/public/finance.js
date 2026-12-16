const money = (value) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value / 100)

const add = (parent, tag, text = '', className = '') => {
  const element = document.createElement(tag)
  element.textContent = text
  element.className = className
  parent.append(element)
  return element
}

function metric(parent, label, value, note = '') {
  const tile = add(parent, 'div', '', 'finance-metric')
  add(tile, 'strong', value)
  add(tile, 'span', label)
  if (note) add(tile, 'small', note)
}

function table(parent, rows, labels) {
  const body = add(parent, 'div', '', 'finance-table')
  const header = add(body, 'div', '', 'finance-row finance-heading')
  for (const label of labels) add(header, 'span', label)
  for (const row of rows) {
    const line = add(body, 'div', '', 'finance-row')
    for (const [index, value] of row.entries()) {
      const cell = add(line, 'span', value)
      cell.dataset.label = labels[index]
    }
  }
}

export async function renderFinance(root, api) {
  root.replaceChildren()
  add(root, 'h1', 'Financial dashboard')
  const controls = add(root, 'section', '', 'panel')
  const form = add(controls, 'form', '', 'row')
  form.innerHTML =
    '<label>From month<input name="from" type="month"></label><label>To month<input name="to" type="month"></label><button>Update</button><button type="button" class="secondary">All time</button>'
  const view = add(root, 'div')
  const draw = async (scope = {}) => {
    const result = await api('finance.summary', scope)
    view.replaceChildren()
    const metrics = add(view, 'section', '', 'finance-metrics')
    metric(metrics, 'Net received', money(result.totals.netCents))
    metric(
      metrics,
      'After known fees',
      money(result.totals.afterFeesCents),
      result.totals.feePendingCount ? result.totals.feePendingCount + ' fee(s) pending' : '',
    )
    metric(metrics, 'Outstanding invoices', money(result.totals.outstandingCents))
    metric(metrics, 'Refunds and disputes', money(result.totals.reversalsCents))
    const note = add(view, 'p', '', 'muted')
    note.textContent = `${result.totals.invoiceCount} sent or paid invoices. ${result.totals.legacyCount ? money(result.totals.legacyCents) + ' is historic income without ledger detail. ' : ''}Fees are only counted when the payment provider has supplied them.`
    const monthly = add(view, 'section', '', 'panel')
    add(monthly, 'h2', 'Monthly cash flow')
    table(
      monthly,
      result.periods.map((item) => [
        item.key,
        money(item.grossCents),
        money(item.reversalsCents),
        money(item.feesCents),
        money(item.netCents - item.feesCents),
      ]),
      ['Month', 'Received', 'Reversals', 'Fees', 'After fees'],
    )
    const clients = add(view, 'section', '', 'panel')
    add(clients, 'h2', 'Income by client')
    table(
      clients,
      result.incomeByClient.map((item) => [
        item.key,
        money(item.netCents),
        money(item.feesCents),
        money(item.outstandingCents),
        item.invoiceCount + ' invoice' + (item.invoiceCount === 1 ? '' : 's'),
      ]),
      ['Client', 'Net received', 'Fees', 'Outstanding', 'Invoices'],
    )
  }
  form.onsubmit = async (event) => {
    event.preventDefault()
    const values = new FormData(form)
    await draw({ from: values.get('from'), to: values.get('to') })
  }
  form.querySelector('button[type=button]').onclick = () => {
    form.reset()
    draw()
  }
  await draw()
}
