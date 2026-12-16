import { requestVerification } from './payments.js'
import { renderEmailComposer } from './composer.js'

const names = {
  invoice: 'Invoice',
  proposal: 'Proposal',
  agreement: 'Services agreement',
  sow: 'Statement of work',
  nda: 'Mutual NDA',
}
const client = { name: 'text', email: 'email', attention: 'text', address: 'lines' }
const signer = { name: 'text', title: 'text', email: 'email' }
const legal = { effective: 'date', client: { ...client, entity: 'text', signer } }
const profile = {
  entity: 'text',
  signerName: 'text',
  signerTitle: 'text',
  signerEmail: 'email',
  billingContact: 'text',
  billingEmail: 'email',
  invoiceRecipientName: 'text',
  invoiceRecipientEmail: 'email',
  agreement: 'date',
  project: 'text',
  purchaseOrder: 'text',
  paymentTermsDays: 'number',
  fixedFee: 'number',
  hourlyRate: 'number',
}
const captions = {
  attention: 'Contact name',
  entity: 'Legal description',
  agreement: 'Agreement date',
  issued: 'Invoice date',
  due: 'Custom due date',
  paymentTermsDays: 'Payment terms (days)',
  applyLateFee: 'Include a late fee',
  lateFeePercentPerMonth: 'Monthly late fee (%)',
  fixedFee: 'Fixed fee ($)',
  hourlyRate: 'Hourly rate ($)',
  amount: 'Flat amount ($)',
  rate: 'Rate ($)',
  profile: 'Signer, billing and project defaults',
  billingContact: 'Bill to name',
  billingEmail: 'Bill to email',
  invoiceRecipientName: 'Invoice email recipient name',
  invoiceRecipientEmail: 'Invoice email recipient address',
}
const today = () => new Intl.DateTimeFormat('sv-SE').format(new Date())

// Copy only printable fields. Private notes never enter a draft or preview.
function forClient(type, person) {
  const p = person.profile || {}
  const client = {
    name: person.name,
    attention: person.attention,
    email: person.email,
    address: person.address,
  }
  if (type === 'invoice') {
    client.email = p.billingEmail || person.email
    client.attention = p.billingContact || (p.billingEmail ? '' : person.attention)
    return {
      client,
      agreement: p.agreement,
      reference: p.project,
      purchaseOrder: p.purchaseOrder,
      paymentTermsDays: p.paymentTermsDays,
      items: [{ description: p.project, amount: p.fixedFee, rate: p.hourlyRate }],
    }
  }
  if (type === 'proposal')
    return {
      client,
      project: p.project,
      options: [{ name: p.project, price: p.fixedFee, rate: p.hourlyRate }],
    }
  if (p.signerName || p.signerTitle || p.signerEmail)
    client.signer = { name: p.signerName, title: p.signerTitle, email: p.signerEmail || person.email }
  if (type === 'sow')
    return {
      client,
      agreement: p.agreement,
      project: p.project,
      paymentTermsDays: p.paymentTermsDays,
      fees: { kind: p.hourlyRate != null ? 'hourly' : 'fixed', price: p.fixedFee, rate: p.hourlyRate },
    }
  client.entity = p.entity
  return type === 'agreement'
    ? { client, effective: p.agreement, paymentTermsDays: p.paymentTermsDays }
    : { client }
}
const schemas = {
  invoice: {
    number: 'text',
    issued: 'date',
    paymentTermsDays: 'number',
    due: 'date',
    agreement: 'date',
    client,
    reference: 'text',
    purchaseOrder: 'text',
    period: { from: 'date', to: 'date' },
    items: [
      {
        description: 'text',
        detail: 'text',
        amount: 'number',
        quantity: 'number',
        unit: 'text',
        rate: 'number',
      },
    ],
    applyLateFee: 'checkbox',
    lateFeePercentPerMonth: 'number',
    notes: 'textarea',
  },
  proposal: {
    date: 'date',
    client,
    project: 'text',
    summary: 'lines',
    approach: [{ title: 'text', detail: 'text' }],
    deliverables: 'lines',
    timeline: [{ when: 'text', what: 'text' }],
    options: [{ name: 'text', detail: 'text', price: 'number', rate: 'number', hours: 'range' }],
    excluded: 'lines',
    nextSteps: 'lines',
  },
  agreement: { ...legal, paymentTermsDays: 'number', portfolio: 'checkbox' },
  nda: { ...legal, purpose: 'textarea' },
  sow: {
    number: 'text',
    date: 'date',
    agreement: 'date',
    paymentTermsDays: 'number',
    client: { ...client, signer },
    project: 'text',
    background: 'lines',
    deliverables: [{ name: 'text', detail: 'text', acceptance: 'text' }],
    excluded: 'lines',
    assumptions: 'lines',
    start: 'date',
    milestones: [{ name: 'text', date: 'date' }],
    fees: {
      kind: 'choice',
      price: 'number',
      schedule: [{ label: 'text', percent: 'number' }],
      rate: 'number',
      estimate: 'range',
      limit: 'text',
    },
    otherTerms: 'lines',
  },
}
const label = (key) => key.replace(/([A-Z])/g, ' $1').replace(/^./, (s) => s.toUpperCase())
function append(parent, tag, text = '', className = '') {
  const node = document.createElement(tag)
  node.textContent = text
  node.className = className
  parent.append(node)
  return node
}
function button(parent, text, click, primary = false) {
  const b = append(parent, 'button', text, primary ? '' : 'secondary')
  b.type = 'button'
  b.onclick = async () => {
    b.disabled = true
    try {
      await click()
    } finally {
      b.disabled = false
    }
  }
  return b
}
function select(parent, title, options, value) {
  const input = append(append(parent, 'label', title), 'select')
  for (const [id, name] of Object.entries(options)) input.add(new Option(name, id))
  input.value = value
  return input
}

// Each field returns a reader so lists can grow and shrink without encoding nested keys in HTML.
function fields(parent, schema, values = {}, prefix = '') {
  const readers = {}
  for (const [key, kind] of Object.entries(schema)) {
    const path = prefix + key,
      value = values?.[key],
      title = captions[key] || label(key)
    if (Array.isArray(kind)) {
      const box = append(parent, 'fieldset')
      append(box, 'legend', title)
      if (key === 'items')
        append(box, 'small', 'Use a flat amount or enter quantity and rate. The default unit is hours.')
      const list = append(box, 'div')
      const rows = new Map()
      const add = (data = {}) => {
        const row = append(list, 'div', '', 'grid')
        rows.set(row, fields(row, kind[0], data, path + '.'))
        button(row, 'Remove row', () => {
          rows.delete(row)
          row.remove()
          box.dispatchEvent(new Event('input', { bubbles: true }))
        })
      }
      for (const entry of value?.length ? value : [{}]) add(entry)
      button(box, 'Add row', () => add())
      readers[key] = () => [...rows.values()].map((read) => read()).filter((item) => Object.keys(item).length)
    } else if (typeof kind === 'object') {
      const box = append(parent, 'fieldset')
      append(box, 'legend', title)
      if (key === 'profile')
        append(
          box,
          'small',
          'Bill to appears on the invoice. The email recipient receives the PDF and can be a different person. Leave Bill to blank to print the main contact.',
        )
      readers[key] = fields(box, kind, value, path + '.')
    } else if (kind === 'choice') {
      const input = select(parent, 'Billing', { fixed: 'Fixed price', hourly: 'Hourly' }, value || 'fixed')
      readers[key] = () => input.value
    } else {
      const caption = append(
        parent,
        'label',
        title + (kind === 'lines' ? ' (one per line)' : kind === 'range' ? ' (minimum, maximum)' : ''),
      )
      const input = append(caption, ['lines', 'textarea'].includes(kind) ? 'textarea' : 'input')
      input.name = path
      if (input.tagName === 'INPUT') input.type = kind === 'range' ? 'text' : kind
      if (kind === 'number') input.step = key === 'paymentTermsDays' ? '1' : 'any'
      if (['fixedFee', 'hourlyRate', 'paymentTermsDays'].includes(key)) input.min = '0'
      if (key === 'applyLateFee')
        append(caption, 'small', 'Only select this if the client agreed to late fees.')
      if (path === 'profile.paymentTermsDays') input.placeholder = 'Use standard terms'
      if (key === 'number') input.placeholder = 'Assigned on save'
      if (path === 'profile.entity') input.placeholder = 'e.g. a Delaware corporation'
      if (kind === 'checkbox') input.checked = !!value
      else input.value = Array.isArray(value) ? value.join(kind === 'lines' ? '\n' : ', ') : (value ?? '')
      readers[key] = () => {
        if (kind === 'checkbox') return input.checked
        const raw = input.value.trim()
        if (!raw) return undefined
        if (kind === 'lines')
          return raw
            .split('\n')
            .map((x) => x.trim())
            .filter(Boolean)
        if (kind === 'number') return Number(raw)
        if (kind === 'range') return raw.split(',').map(Number)
        return raw
      }
    }
  }
  return () =>
    Object.fromEntries(
      Object.entries(readers)
        .map(([k, read]) => [k, read()])
        .filter(([, v]) => v !== undefined && !(typeof v === 'object' && !Object.keys(v).length)),
    )
}

// Keep the selected version on existing invoices. A changed destination must be reviewed.
function paymentFields(parent, state, stored, locked, isNew) {
  const box = append(parent, 'fieldset')
  const { version, settings, configured } = state
  let read
  function draw(current) {
    box.replaceChildren()
    append(box, 'legend', 'How to pay')
    if (!current) {
      append(box, 'small', 'This invoice uses the standard payment instructions.')
      if (!locked) button(box, 'Choose payment options', () => change())
      read = () => undefined
      return
    }
    const previous = current.version !== version
    const canPrint = current.version > 0 && (previous || settings.account)
    const canWirePrint = current.version > 0 && (previous || (settings.wireRouting && settings.wireAccount))
    const canLink = current.version > 0 && (previous || settings.link)
    const stripeReady = state.stripeReady === true
    if (previous) {
      append(
        box,
        'p',
        'This invoice uses an earlier version of your payment settings. Check the preview before sharing it.',
      )
      if (!locked && configured) button(box, 'Use current settings', () => change())
    }
    const options = {}
    for (const [name, title] of Object.entries({
      ach: 'Accept ACH transfer',
      includeBank: 'Print full bank details in the PDF',
      wire: 'Accept domestic wire transfer',
      includeWire: 'Print full wire details in the PDF',
      check: 'Accept checks',
      online: 'Include online payment link',
      stripe: 'Accept Stripe Checkout',
      notice: 'Include fraud prevention notice',
    })) {
      const label = append(box, 'label')
      const input = append(label, 'input')
      input.type = 'checkbox'
      input.name = 'payment.' + name
      input.checked = !!current[name]
      label.append(' ' + title)
      options[name] = input
    }
    const warning = append(
      box,
      'small',
      'The preview masks bank and wire numbers. Downloading an unencrypted PDF with either requires your password and a new authenticator code.',
    )
    if (!locked && (!canPrint || !canWirePrint || !canLink))
      append(
        box,
        'small',
        'You can add bank or wire details and a payment link in Payments. Save this draft first.',
      )
    if (!stripeReady)
      append(box, 'small', 'Connect Stripe in the Stripe tab before accepting Stripe Checkout.')
    if (stripeReady)
      append(box, 'small', 'Stripe links and QR codes appear on the PDF after you mark the invoice sent.')
    function sync(event) {
      if (!options.ach.checked) options.includeBank.checked = false
      if (!options.wire.checked) options.includeWire.checked = false
      options.includeBank.disabled = locked || !options.ach.checked || !canPrint
      options.includeWire.disabled = locked || !options.wire.checked || !canWirePrint
      options.online.disabled = locked || !canLink
      options.stripe.disabled = locked || !stripeReady
      if (event?.target === options.online && options.online.checked) options.stripe.checked = false
      if (options.stripe.checked) options.online.checked = false
      warning.hidden = !options.includeBank.checked && !options.includeWire.checked
      options.ach.setCustomValidity(
        options.ach.checked ||
          options.wire.checked ||
          options.check.checked ||
          options.online.checked ||
          options.stripe.checked
          ? ''
          : 'Choose a payment method.',
      )
    }
    box.oninput = sync
    sync()
    read = () => ({
      version: current.version,
      ...Object.fromEntries(Object.entries(options).map(([key, input]) => [key, input.checked])),
    })
  }
  function change() {
    draw({ ...settings.defaults, version, includeWire: false, includeBank: false })
    box.dispatchEvent(new Event('input', { bubbles: true }))
  }
  draw(stored || (isNew ? { ...settings.defaults, version } : null))
  return () => read()
}

export async function renderDocuments(root, api, section, lead, navigate) {
  root.replaceChildren()
  if (section === 'clients') return clients(root, api, lead, navigate)
  const { documents, clients: people } = await api('docs.list')
  const paymentState = await api('payments.get')
  const { terms } = await api('docs.terms.get')
  const refresh = () => renderDocuments(root, api, 'documents', undefined, navigate)
  const header = append(root, 'div', '', 'row')
  append(header, 'h1', 'Documents')
  for (const [type, name] of Object.entries(names))
    button(header, 'New ' + name.toLowerCase(), () => edit({ type }), type === 'invoice')
  const list = append(root, 'div', '', 'panel')
  const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
  const money = (cents) => usd.format(cents / 100)
  if (!documents.length) append(list, 'p', 'Choose a document above to start your first draft.')
  else {
    const open = documents.filter((doc) => doc.outstanding > 0)
    const overdue = open.filter((doc) => doc.due < today())
    const total = (rows) => money(rows.reduce((sum, row) => sum + row.outstanding, 0))
    append(list, 'strong', total(open) + ' outstanding · ' + total(overdue) + ' overdue')
    const filters = append(list, 'div', '', 'row')
    const search = append(append(filters, 'label', 'Find a document'), 'input')
    search.type = 'search'
    search.placeholder = 'Client, project or number'
    const filter = select(
      filters,
      'Status',
      { '': 'All documents', draft: 'Draft', sent: 'Sent', overdue: 'Overdue', paid: 'Paid' },
      '',
    )
    const results = append(list, 'div')
    function display() {
      results.replaceChildren()
      for (const doc of documents) {
        const title = [
          names[doc.type],
          doc.data.number,
          doc.data.project || doc.data.reference,
          doc.data.client?.name,
        ]
          .filter(Boolean)
          .join(' · ')
        if (!title.toLowerCase().includes(search.value.trim().toLowerCase())) continue
        const late = overdue.includes(doc)
        if (filter.value === 'overdue' ? !late : filter.value && doc.status !== filter.value) continue
        const row = append(results, 'div', '', 'row')
        append(row, 'strong', title)
        append(row, 'span', late ? 'Overdue' : doc.status, 'status')
        if (doc.stripeStatus) append(row, 'span', 'Stripe · ' + doc.stripeStatus, 'status')
        if (doc.due)
          append(
            row,
            'span',
            doc.status === 'paid' ? money(doc.subtotal) : money(doc.outstanding) + ' due ' + doc.due,
          )
        button(row, 'Open', () => edit(doc))
        if (doc.outstanding > 0) button(row, 'Collect', () => navigate('terminal', { id: doc.id }))
      }
      if (!results.childElementCount) append(results, 'p', 'No matching documents.')
    }
    search.oninput = filter.onchange = display
    display()
  }
  if (lead?.documentId) {
    const document = documents.find((entry) => entry.id === lead.documentId)
    if (document) edit(document)
  } else if (lead?.clientId) {
    const person = people.find((p) => p.id === lead.clientId)
    if (person) edit({ type: lead.type, client_id: person.id, data: forClient(lead.type, person) })
  } else if (lead) edit({ type: 'proposal', data: { client: lead } })

  function edit({ type, id, status = 'draft', data = {}, client_id }) {
    root.replaceChildren()
    const locked = status !== 'draft'
    const top = append(root, 'div', '', 'row')
    append(top, 'h1', names[type])
    button(top, 'All documents', refresh)
    if (!locked && ['invoice', 'sow'].includes(type))
      append(top, 'small', 'Leave the number blank to assign the next one when you save.')
    const split = append(root, 'div', '', 'editor')
    const form = append(split, 'form', '', 'panel')
    form.onsubmit = (e) => e.preventDefault()
    const picker = select(
      form,
      'Saved client',
      { '': 'Custom client', ...Object.fromEntries(people.map((c) => [c.id, c.name])) },
      client_id || '',
    )
    const body = append(form, 'div')
    const dateKey = type === 'invoice' ? 'issued' : ['proposal', 'sow'].includes(type) ? 'date' : 'effective'
    let read
    function populate(values) {
      body.replaceChildren()
      if (!id && !values[dateKey]) values[dateKey] = today()
      read = fields(body, schemas[type], values)
      const controls = form.elements
      const defaults = values.terms || terms
      if (controls.paymentTermsDays)
        controls.paymentTermsDays.placeholder = 'Standard · ' + defaults.paymentTermsDays
      if (type !== 'invoice') return
      const readFields = read
      const readPayment = paymentFields(body, paymentState, values.payment, locked, !id)
      read = () => ({ ...readFields(), payment: readPayment() })
      controls.lateFeePercentPerMonth.placeholder = 'Standard · ' + defaults.lateFeePercentPerMonth
      const hint = append(controls.due.parentElement, 'small')
      function update() {
        const days = Number(controls.paymentTermsDays.value || defaults.paymentTermsDays)
        for (const amount of body.querySelectorAll('[name="items.amount"]')) {
          const row = amount.closest('.grid')
          const mixed =
            amount.value &&
            (row.querySelector('[name="items.rate"]').value ||
              row.querySelector('[name="items.quantity"]').value)
          amount.setCustomValidity(mixed ? 'Choose a flat amount or quantity and rate.' : '')
        }
        const date = new Date(controls.issued.value)
        date.setUTCDate(date.getUTCDate() + days)
        hint.textContent = controls.due.value
          ? 'Overrides payment terms.'
          : Number.isFinite(date.getTime())
            ? 'Due ' + date.toISOString().slice(0, 10) + ' · Net ' + days
            : ''
        controls.lateFeePercentPerMonth.parentElement.hidden = !controls.applyLateFee.checked
        controls.lateFeePercentPerMonth.disabled = !controls.applyLateFee.checked
      }
      body.oninput = update
      update()
    }
    populate(data)
    const side = append(split, 'div', '', 'preview')
    const actions = append(side, 'div', '', 'row')
    const note = append(side, 'p', '', 'muted')
    const frame = append(side, 'iframe')
    frame.title = 'Document preview'
    frame.setAttribute('sandbox', 'allow-same-origin')
    const payload = () => ({
      type,
      id,
      clientId: picker.value,
      data: locked ? data : read(),
    })
    let timer,
      version = 0
    function preview() {
      clearTimeout(timer)
      const current = ++version
      timer = setTimeout(async () => {
        const result = await api('docs.preview', payload())
        if (version !== current || !form.isConnected) return
        note.textContent = result.error || 'Preview · Download the PDF for final pagination.'
        frame.srcdoc = result.html || ''
      }, 300)
    }
    let selected = picker.value
    let changed = false
    body.addEventListener('input', () => {
      changed = true
    })
    picker.onchange = () => {
      const person = people.find((c) => c.id === Number(picker.value))
      const current = read()
      if (
        (selected || id || changed || current.client) &&
        !confirm(
          'Replace the client and project details with the selected defaults? Only the document number and issue date will carry over.',
        )
      ) {
        picker.value = selected
        return
      }
      changed = false
      selected = picker.value
      populate({
        number: current.number,
        ...(dateKey === 'effective' ? {} : { [dateKey]: current[dateKey] }),
        ...(person ? forClient(type, person) : {}),
      })
      form.dispatchEvent(new Event('input', { bubbles: true }))
    }
    form.oninput = preview
    const save = async (status) => {
      if (!form.reportValidity()) return
      const result = await api('docs.save', { ...payload(), status })
      edit(result.document)
    }
    if (!locked) {
      button(actions, 'Save draft', () => save('draft'), true)
      button(
        actions,
        'Mark sent',
        () =>
          confirm('Lock this document as sent. You can email its PDF or copy its payment link afterward.') &&
          save('sent'),
      )
      if (id)
        button(actions, 'Delete draft', async () => {
          if (confirm('Delete this draft?')) {
            await api('docs.delete', { id })
            await refresh()
          }
        })
    } else {
      for (const field of form.elements) field.disabled = true
      if (type === 'invoice' && status === 'sent') {
        button(actions, 'Collect or show QR', () => navigate('terminal', { id }))
        button(actions, 'Record payment', () => navigate('transactions'))
        button(actions, 'Copy payment link', async () => {
          const { link } = await api('delivery.link', { documentId: id })
          if (!link) {
            note.textContent =
              'This invoice has no online payment link. Reopen it to enable Stripe Checkout or add an external link.'
            return
          }
          if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(link)
          else {
            const temporary = document.createElement('textarea')
            temporary.value = link
            temporary.style.position = 'fixed'
            temporary.style.opacity = '0'
            document.body.append(temporary)
            temporary.select()
            document.execCommand('copy')
            temporary.remove()
          }
          note.textContent = 'Payment link copied.'
        })
        button(actions, 'Reopen as draft', async () => {
          const confirmation = await requestVerification({
            title: 'Reopen invoice as draft',
            message:
              'This keeps its invoice number, invalidates any unused payment link, and clears prior delivery status. It is unavailable once payment activity exists.',
          })
          if (!confirmation) return
          const result = await api('delivery.reopen', { documentId: id, ...confirmation })
          edit(result.document)
        })
        button(
          actions,
          'Mark paid',
          async () => {
            if (
              !confirm(
                'Record the entire remaining balance as received outside Stripe? Use Transactions for partial payments.',
              )
            )
              return
            await api('docs.paid', { id })
            await refresh()
          },
          true,
        )
      }
    }
    if (locked && type === 'invoice' && ['sent', 'paid'].includes(status))
      button(actions, status === 'paid' ? 'Email history' : 'Email invoice', () =>
        renderEmailComposer(root, api, { id, status, data }, () =>
          edit({ type, id, status, data, client_id }),
        ),
      )
    if (id) {
      button(actions, 'Duplicate', async () => edit((await api('docs.duplicate', { id })).document))
      button(actions, 'Download PDF', async () => {
        const verification =
          data.payment?.includeBank || data.payment?.includeWire
            ? await requestVerification({
                title: 'Export bank details',
                message:
                  'This PDF will contain full bank or wire numbers. Confirm with your password and a fresh authenticator code.',
              })
            : {}
        if (!verification) return
        const link = document.createElement('a')
        link.href = URL.createObjectURL(await api('docs.pdf', { id, ...verification }))
        link.download = type + '-' + (data.number || id) + '.pdf'
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 60000)
      })
      if (type === 'invoice')
        button(actions, 'Download redacted PDF', async () => {
          const link = document.createElement('a')
          link.href = URL.createObjectURL(await api('docs.redacted', { id }))
          link.download = type + '-' + (data.number || id) + '-redacted.pdf'
          link.click()
          setTimeout(() => URL.revokeObjectURL(link.href), 60000)
          note.textContent =
            'Redacted copy downloaded. Review project descriptions and other free text before sharing it.'
        })
      form.addEventListener('input', () => {
        for (const b of actions.children)
          if (['Download PDF', 'Download redacted PDF', 'Duplicate'].includes(b.textContent))
            b.disabled = true
      })
    }
    preview()
  }
}

async function clients(root, api, lead, navigate) {
  const { clients: people } = await api('docs.clients')
  const { terms } = await api('docs.terms.get')
  const refresh = () => renderDocuments(root, api, 'clients', undefined, navigate)
  const heading = append(root, 'div', '', 'row')
  append(heading, 'h1', 'Clients')
  button(heading, 'Add client', () => edit(), true)
  const layout = append(root, 'div', '', 'client-layout')
  const left = append(layout, 'div', '', 'panel')
  const search = append(append(left, 'label', 'Find a client'), 'input')
  search.type = 'search'
  search.placeholder = 'Company, contact, email or project'
  const list = append(left, 'div')
  const editor = append(layout, 'form', '', 'panel')
  editor.hidden = true
  editor.onsubmit = (event) => event.preventDefault()
  function edit(person = {}) {
    editor.hidden = false
    editor.replaceChildren()
    append(editor, 'h2', person.id ? 'Edit client' : 'New client')
    const read = fields(editor, { ...client, profile, notes: 'textarea' }, person)
    editor.elements.namedItem('name').required = true
    append(editor, 'small', 'Notes stay private and never appear on client documents.')
    const actions = append(editor, 'div', '', 'row')
    button(
      actions,
      'Save client',
      async () => {
        if (!editor.reportValidity()) return
        await api('docs.client.save', { id: person.id, profile: {}, ...read() })
        await refresh()
      },
      true,
    )
    button(actions, 'Cancel', () => {
      editor.hidden = true
    })
    if (person.id)
      button(actions, 'Remove client', async () => {
        if (
          confirm(
            'Remove ' + person.name + ' from the client list? Existing documents keep their saved details.',
          )
        ) {
          await api('docs.client.delete', { id: person.id })
          await refresh()
        }
      })
    editor.elements.namedItem('name').focus()
  }
  function display() {
    list.replaceChildren()
    const query = search.value.trim().toLowerCase()
    for (const person of people) {
      const p = person.profile
      if (
        ![
          person.name,
          person.email,
          person.attention,
          p.project,
          p.billingContact,
          p.billingEmail,
          p.invoiceRecipientName,
          p.invoiceRecipientEmail,
          p.signerName,
          p.signerEmail,
        ].some((v) => v?.toLowerCase().includes(query))
      )
        continue
      const card = append(list, 'article', '', 'inquiry')
      append(card, 'h3', person.name)
      append(card, 'div', [person.attention, person.email].filter(Boolean).join(' · '), 'muted')
      if (p.project) append(card, 'div', p.project)
      const actions = append(card, 'div', '', 'row')
      button(actions, 'Edit', () => edit(person))
      button(
        actions,
        'New invoice',
        () => navigate('documents', { clientId: person.id, type: 'invoice' }),
        true,
      )
      button(actions, 'New proposal', () => navigate('documents', { clientId: person.id, type: 'proposal' }))
    }
    if (!list.childElementCount)
      append(
        list,
        'p',
        people.length ? 'No matching clients.' : 'Add your first client to reuse their details on documents.',
      )
  }
  search.oninput = display
  display()
  if (lead) edit(people.find((p) => p.email?.toLowerCase() === lead.email.toLowerCase()) || lead)
  const right = append(root, 'details', '', 'panel')
  append(right, 'summary', 'Standard terms')
  append(
    right,
    'p',
    'Use Payments for bank details. These standard terms are stored as plain text and copied into sent documents.',
    'muted',
  )
  const read = fields(
    right,
    Object.fromEntries(
      Object.entries(terms).map(([k, v]) => [
        k,
        Array.isArray(v) ? 'lines' : typeof v === 'number' ? 'number' : 'text',
      ]),
    ),
    terms,
  )
  button(
    right,
    'Save terms',
    async () => {
      await api('docs.terms.save', { terms: read() })
      await refresh()
    },
    true,
  )
}
