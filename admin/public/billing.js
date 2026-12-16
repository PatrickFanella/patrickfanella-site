const money = (cents) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100)
const today = () => new Intl.DateTimeFormat('sv-SE').format(new Date())
function append(parent, tag, text = '', className = '') {
  const el = document.createElement(tag)
  el.textContent = text
  el.className = className
  parent.append(el)
  return el
}
function field(parent, title, name, type = 'text', value = '', required = true) {
  const label = append(parent, 'label', title)
  const input = append(label, typeof type === 'object' ? 'select' : 'input')
  if (typeof type === 'object')
    for (const [key, caption] of Object.entries(type)) input.add(new Option(caption, key))
  else input.type = type
  input.name = name
  input.required = required
  if (type === 'number') {
    input.step = '0.01'
    input.min = '0.01'
  }
  if (type === 'checkbox') {
    input.checked = !!value
    input.required = false
  } else if (type !== 'file') input.value = value ?? ''
  return input
}
function button(parent, title, fn, primary = false) {
  const b = append(parent, 'button', title, primary ? '' : 'secondary')
  b.type = 'button'
  b.onclick = async () => {
    b.disabled = true
    try {
      await fn()
    } finally {
      b.disabled = false
    }
  }
  return b
}
function submit(form, title, fn) {
  const b = append(form, 'button', title)
  b.type = 'submit'
  form.onsubmit = async (event) => {
    event.preventDefault()
    if (b.disabled) return
    b.disabled = true
    try {
      await fn(Object.fromEntries(new FormData(form)))
    } finally {
      b.disabled = false
    }
  }
}
function editor(parent, title, expanded = false) {
  const box = append(parent, 'details', '', 'panel')
  box.open = expanded
  append(box, 'summary', title)
  return append(box, 'form')
}
function fileData(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result.split(',')[1])
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}
const approvals = {
  pending: 'Awaiting approval',
  approved: 'Approved for billing',
  internal: 'Internal cost',
  declined: 'Declined',
}
function expenseEditor(parent, expense, save) {
  const form = editor(parent, expense ? 'Edit expense' : 'Add expense')
  const row = append(form, 'div', '', 'row')
  field(row, 'Expense date', 'day', 'date', expense?.day || today())
  field(row, 'Amount ($)', 'amount', 'number', expense ? expense.amount_cents / 100 : '')
  field(form, 'Expense description', 'description', 'text', expense?.description)
  const approval = field(form, 'Approval', 'approval', approvals, expense?.approval || 'pending')
  const who = field(form, 'Approved by', 'approvedBy', 'text', expense?.approved_by, false)
  approval.onchange = () => {
    who.required = approval.value === 'approved'
  }
  approval.onchange()
  const file = field(
    form,
    expense?.extension ? 'Replace receipt' : 'Attach receipt (PDF, PNG or JPEG, up to 8 MB)',
    'receipt',
    'file',
    '',
    false,
  )
  file.accept = 'application/pdf,image/jpeg,image/png'
  file.onchange = () =>
    file.setCustomValidity(file.files[0]?.size > 8388608 ? 'Choose a receipt up to 8 MB.' : '')
  submit(form, 'Save expense', async (v) =>
    save('billing.expense.save', {
      ...v,
      id: expense?.id,
      amountCents: Math.round(Number(v.amount) * 100),
      receipt: v.receipt.size ? await fileData(v.receipt) : null,
    }),
  )
}
async function downloadReceipt(api, e) {
  const blob = await api('billing.receipt', { id: e.id })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = 'expense-' + e.id + '.' + e.extension
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 5000)
}

const kinds = {
  mixed: 'Flat fee + hourly',
  hourly: 'Hourly',
  fixed: 'Fixed price',
  retainer: 'Retainer',
  milestone: 'Milestones',
}
const feeKinds = { fixed: 'Flat fee', retainer: 'Retainer', milestone: 'Milestone' }
const price = (cents) => (cents ? cents / 100 : '')
const duration = (seconds) =>
  [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
function projectEditor(parent, project, person, save) {
  const form = editor(parent, project ? 'Project settings' : 'New billing project', !project)
  field(form, 'Project name', 'name', 'text', project?.name ?? person.profile?.project)
  const kind = field(form, 'Billing arrangement', 'billingKind', kinds, project?.billing_kind || 'mixed')
  const amounts = append(form, 'div', '', 'row')
  const inputs = {
    hourly: field(
      amounts,
      'Project hourly rate ($)',
      'hourlyRate',
      'number',
      price(project?.hourly_rate_cents),
      false,
    ),
    fixed: field(
      amounts,
      'Flat fee ($)',
      'fixedFee',
      'number',
      project ? price(project.fixed_cents) : person.profile?.fixedFee,
      false,
    ),
    retainer: field(
      amounts,
      'Retainer per period ($)',
      'retainer',
      'number',
      price(project?.retainer_cents),
      false,
    ),
    milestone: field(
      amounts,
      'Default milestone ($)',
      'milestone',
      'number',
      price(project?.milestone_cents),
      false,
    ),
  }
  kind.onchange = () => {
    for (const [key, input] of Object.entries(inputs)) {
      input.disabled = !(key === kind.value || (kind.value === 'mixed' && ['hourly', 'fixed'].includes(key)))
      input.parentElement.hidden = input.disabled
    }
  }
  kind.onchange()
  field(form, 'Private project notes', 'notes', 'text', project?.notes, false)
  append(
    form,
    'p',
    'Rates apply to new entries. Add each fee or retainer installment when it is ready to bill. This does not charge the client.',
    'muted',
  )
  submit(form, project ? 'Save project settings' : 'Create project', (v) =>
    save('time.project.save', { ...v, id: project?.id }),
  )
}
function workEditor(parent, project, defaultRate, entry, save, timer = false) {
  const form = timer ? append(parent, 'form') : editor(parent, entry ? 'Edit time' : 'Log hours manually')
  field(form, 'Work description', 'description', 'text', entry?.description)
  const billable = field(
    form,
    'Billable time ',
    'billable',
    'checkbox',
    entry ? entry.billable : ['hourly', 'mixed'].includes(project.billing_kind),
  )
  const row = append(form, 'div', '', 'row')
  if (!timer) {
    field(row, 'Work date', 'day', 'date', entry?.day || today())
    const hours = field(row, 'Hours', 'hours', 'number', entry ? entry.seconds / 3600 : '')
    hours.step = 'any'
    hours.min = '0.00027777'
  }
  const rate = field(row, 'Hourly rate ($)', 'rate', 'number', price(entry?.rate_cents ?? defaultRate))
  billable.onchange = () => {
    rate.disabled = !billable.checked
    rate.parentElement.hidden = rate.disabled
  }
  billable.onchange()
  submit(form, timer ? 'Start timer' : entry ? 'Save time' : 'Log time', (v) =>
    save(timer ? 'time.entry.start' : entry ? 'time.entry.update' : 'time.entry.save', {
      id: entry?.id,
      description: v.description,
      billable: billable.checked,
      rate: v.rate,
      seconds: timer ? undefined : Math.round(Number(v.hours) * 3600),
      startedAt: v.day ? v.day + 'T12:00:00.000Z' : undefined,
    }),
  )
}
function chargeEditor(parent, project, entry, save) {
  const form = editor(parent, entry ? 'Edit fee' : 'Add fee or milestone')
  const type = field(
    form,
    'Charge type',
    'chargeKind',
    feeKinds,
    entry?.charge_kind || (project.billing_kind in feeKinds ? project.billing_kind : 'fixed'),
  )
  field(form, 'Charge description', 'description', 'text', entry?.description || project.name)
  const row = append(form, 'div', '', 'row')
  field(row, 'Charge date', 'occurredOn', 'date', entry?.day || today())
  const amount = field(row, 'Charge amount ($)', 'amount', 'number', price(entry?.amount_cents))
  type.onchange = () => {
    amount.value = price(project[type.value + '_cents'])
  }
  if (!entry) type.onchange()
  submit(form, 'Save charge', (v) => save('time.charge.save', { ...v, id: entry?.id, billable: true }))
}
function clock(parent, item, save) {
  append(parent, 'h2', item.description)
  const output = append(parent, 'output', '', 'billing-clock')
  const tick = () => {
    const seconds =
      item.state === 'running'
        ? Math.max(0, Math.floor((Date.now() - Date.parse(item.running_since)) / 1000))
        : 0
    output.textContent = duration(item.seconds + seconds)
    if (output.isConnected && item.state === 'running') setTimeout(tick, 1000)
  }
  tick()
  const actions = append(parent, 'div', '', 'row')
  for (const command of [item.state === 'running' ? 'pause' : 'resume', 'stop']) {
    button(
      actions,
      command[0].toUpperCase() + command.slice(1),
      () => save('time.entry.' + command, { id: item.id }),
      command === 'stop',
    )
  }
}

export async function renderBilling(root, api, navigate, clientId, projectId) {
  const state = await api('time.list')
  root.replaceChildren()
  append(root, 'h1', 'Time & billing')
  if (!state.clients.length) {
    const box = append(root, 'section', '', 'panel')
    append(box, 'p', 'Add a client before you start tracking work.')
    button(box, 'Clients & terms', () => navigate('clients'))
    return
  }
  const active = state.entries.find((x) => x.state !== 'stopped')
  clientId = clientId || active?.client_id || state.clients[0].id
  const person = state.clients.find((c) => c.id === clientId)
  const projects = state.projects.filter((p) => p.client_id === clientId)
  projectId = projectId || projects.find((p) => p.id === active?.project_id)?.id || projects[0]?.id
  const project = projects.find((p) => p.id === projectId)
  const refresh = (cid = clientId, pid = projectId) => renderBilling(root, api, navigate, cid, pid)
  const save = async (action, input) => {
    const result = await api(action, { clientId, projectId, ...input })
    await refresh(clientId, action === 'time.project.save' ? result.project?.id : projectId)
  }
  const picker = append(root, 'section', '', 'panel')
  const row = append(picker, 'div', '', 'billing-picker')
  const client = field(
    row,
    'Billing client',
    'clientId',
    Object.fromEntries(state.clients.map((c) => [c.id, c.name])),
    clientId,
  )
  client.onchange = () => refresh(Number(client.value), null)
  if (project) {
    const choose = field(
      row,
      'Billing project',
      'projectId',
      Object.fromEntries(projects.map((p) => [p.id, p.name])),
      projectId,
    )
    choose.onchange = () => refresh(clientId, Number(choose.value))
  }
  const clientRate =
    state.rates.find((r) => r.client_id === clientId)?.hourly_rate_cents ||
    Math.round((person.profile?.hourlyRate || 0) * 100)
  const rates = append(picker, 'form', '', 'row')
  field(rates, 'Default client hourly rate ($)', 'hourlyRate', 'number', price(clientRate))
  submit(rates, 'Save rate', (v) => save('time.client-rate.save', v))
  if (active && active.project_id !== projectId)
    button(picker, 'Return to active timer · ' + active.description, () =>
      refresh(active.client_id, active.project_id),
    )
  const editors = append(root, 'div', '', 'grid')
  if (project) projectEditor(editors, project, person, save)
  projectEditor(editors, null, person, save)
  if (project) editors.lastChild.open = false
  if (!project) return
  const { entries } = await api('billing.entries', { projectId })
  if (!picker.isConnected) return
  const rate = project.hourly_rate_cents || clientRate
  const ready = entries.filter((x) => x.ready)
  const metrics = append(picker, 'div', '', 'risk-metrics')
  const total = (list, key) => list.reduce((sum, line) => sum + line[key], 0)
  const stopped = entries.filter((x) => x.state === 'stopped')
  for (const [label, value] of [
    ['Unbilled', money(total(ready, 'amount'))],
    [
      'Billable hours',
      (
        total(
          stopped.filter((x) => x.billable),
          'seconds',
        ) / 3600
      ).toFixed(2),
    ],
    [
      'Non-billable hours',
      (
        total(
          stopped.filter((x) => !x.billable),
          'seconds',
        ) / 3600
      ).toFixed(2),
    ],
    [
      'Expenses',
      money(
        total(
          entries.filter((x) => x.kind === 'expense'),
          'amount',
        ),
      ),
    ],
  ]) {
    const el = append(metrics, 'div')
    append(el, 'strong', value)
    append(el, 'span', label)
  }
  const grid = append(root, 'div', '', 'grid')
  const timer = append(grid, 'section', '', 'panel')
  append(timer, 'span', kinds[project.billing_kind], 'status')
  if (active?.project_id === projectId) clock(timer, active, save)
  else if (!active) workEditor(timer, project, rate, null, save, true)
  else append(timer, 'p', 'Stop the active timer before starting another.')
  const tools = append(grid, 'div')
  workEditor(tools, project, rate, null, save)
  chargeEditor(tools, project, null, save)
  expenseEditor(tools, null, save)
  const log = append(root, 'section', '', 'panel billing-log')
  append(log, 'h2', 'Work & expenses')
  const filters = append(log, 'div', '', 'row')
  const filter = field(
    filters,
    'Show',
    'filter',
    {
      all: 'All entries',
      ready: 'Unbilled',
      billed: 'Invoiced',
      time: 'Time',
      expense: 'Expenses',
      charge: 'Fees',
    },
    'all',
  )
  const start = field(filters, 'From', 'from', 'date', '', false)
  const end = field(filters, 'Through', 'to', 'date', '', false)
  const list = append(log, 'div')
  const footer = append(log, 'div', '', 'row')
  const issued = field(footer, 'Invoice date', 'issued', 'date', today())
  const chosen = new Set()
  const amount = append(footer, 'output', '', 'billing-total')
  const generate = button(
    footer,
    'Create invoice draft',
    async () => {
      const selected = ready
        .filter((x) => chosen.has(x.key))
        .map(({ key, day, description, amount }) => ({ key, day, description, amount }))
      const result = await api('billing.draft', { projectId, issued: issued.value, selected })
      navigate('documents', { documentId: result.documentId })
    },
    true,
  )
  function update() {
    generate.disabled = !chosen.size
    amount.textContent = money(
      total(
        ready.filter((x) => chosen.has(x.key)),
        'amount',
      ),
    )
  }
  function show() {
    list.replaceChildren()
    chosen.clear()
    const items = entries.filter(
      (item) =>
        (!start.value || item.day >= start.value) &&
        (!end.value || item.day <= end.value) &&
        (filter.value === 'all' ||
          filter.value === item.kind ||
          (filter.value === 'ready' && item.ready) ||
          (filter.value === 'billed' && item.document_id)),
    )
    if (!items.length) append(list, 'p', 'No entries in this view.', 'muted')
    for (const item of items) {
      const article = append(list, 'article')
      const info = append(article, 'div')
      if (item.ready) {
        const check = field(info, item.description + ' ', item.key, 'checkbox', true)
        chosen.add(item.key)
        check.onchange = () => {
          if (check.checked) chosen.add(item.key)
          else chosen.delete(item.key)
          update()
        }
      } else append(info, 'strong', item.description)
      const status =
        item.kind === 'expense'
          ? approvals[item.approval]
          : item.kind === 'charge'
            ? feeKinds[item.charge_kind]
            : duration(item.seconds) +
              ' · ' +
              (item.billable ? money(item.rate_cents) + '/hr' : 'Non-billable')
      append(info, 'small', item.day + ' · ' + status)
      if (item.amount) append(article, 'strong', money(item.amount))
      if (item.extension) button(article, 'Receipt', () => downloadReceipt(api, item))
      if (item.document_id)
        button(article, 'Open invoice', () => navigate('documents', { documentId: item.document_id }))
      else if (!item.state || item.state === 'stopped') {
        button(article, 'Delete', () => {
          if (confirm('Delete this entry and any attached receipt?'))
            return save(
              { time: 'time.entry', charge: 'time.charge', expense: 'billing.expense' }[item.kind] +
                '.delete',
              { id: item.id },
            )
        })
        if (item.kind === 'time') workEditor(article, project, rate, item, save)
        if (item.kind === 'charge') chargeEditor(article, project, item, save)
        if (item.kind === 'expense') expenseEditor(article, item, save)
      }
    }
    update()
  }
  filter.onchange = start.onchange = end.onchange = show
  show()
}
