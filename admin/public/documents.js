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
const schemas = {
  invoice: {
    number: 'text',
    issued: 'date',
    agreement: 'date',
    client,
    reference: 'text',
    purchaseOrder: 'text',
    period: { from: 'date', to: 'date' },
    items: [{ description: 'text', detail: 'text', quantity: 'number', rate: 'number' }],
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
  agreement: { ...legal, portfolio: 'checkbox' },
  nda: { ...legal, purpose: 'textarea' },
  sow: {
    number: 'text',
    date: 'date',
    agreement: 'date',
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
      title = label(key)
    if (Array.isArray(kind)) {
      const box = append(parent, 'fieldset')
      append(box, 'legend', title)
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
      if (kind === 'number') input.step = 'any'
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

export async function renderDocuments(root, api, section, lead) {
  root.replaceChildren()
  if (section === 'clients') return clients(root, api)
  const { documents, clients: people } = await api('docs.list')
  const refresh = () => renderDocuments(root, api, 'documents')
  const header = append(root, 'div', '', 'row')
  append(header, 'h1', 'Documents')
  for (const [type, name] of Object.entries(names))
    button(header, 'New ' + name.toLowerCase(), () => edit({ type }), type === 'invoice')
  const list = append(root, 'div', '', 'panel')
  if (!documents.length) append(list, 'p', 'Choose a document above to start your first draft.')
  for (const doc of documents) {
    const row = append(list, 'div', '', 'row')
    append(
      row,
      'strong',
      [names[doc.type], doc.data.number, doc.data.project, doc.data.client?.name].filter(Boolean).join(' · '),
    )
    append(row, 'span', doc.status, 'status')
    button(row, 'Open', () => edit(doc))
  }
  if (lead) edit({ type: 'proposal', data: { client: lead } })

  function edit({ type, id, status = 'draft', data = {}, client_id }) {
    root.replaceChildren()
    const locked = status !== 'draft'
    const top = append(root, 'div', '', 'row')
    append(top, 'h1', names[type])
    button(top, 'All documents', refresh)
    const split = append(root, 'div', '', 'editor')
    const form = append(split, 'form', '', 'panel')
    form.onsubmit = (e) => e.preventDefault()
    const picker = select(
      form,
      'Saved client',
      { '': 'Custom client', ...Object.fromEntries(people.map((c) => [c.id, c.name])) },
      client_id || '',
    )
    const read = fields(form, schemas[type], data)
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
      data: { ...read(), ...(locked && data.terms ? { terms: data.terms } : {}) },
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
    picker.onchange = () => {
      const person = people.find((c) => c.id === Number(picker.value))
      if (!person) return
      for (const key of Object.keys(client))
        form.elements.namedItem('client.' + key).value =
          key === 'address' ? person.address.join('\n') : person[key] || ''
      preview()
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
        () => confirm('Lock this document as sent? You will send the PDF yourself.') && save('sent'),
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
      if (type === 'invoice' && status === 'sent')
        button(
          actions,
          'Mark paid',
          async () => {
            await api('docs.paid', { id })
            await refresh()
          },
          true,
        )
    }
    if (id) {
      button(actions, 'Duplicate', async () => edit((await api('docs.duplicate', { id })).document))
      button(actions, 'Download PDF', async () => {
        const link = document.createElement('a')
        link.href = URL.createObjectURL(await api('docs.pdf', { id }))
        link.download = type + '-' + id + '.pdf'
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 60000)
      })
      form.addEventListener('input', () => {
        for (const b of actions.children)
          if (['Download PDF', 'Duplicate'].includes(b.textContent)) b.disabled = true
      })
    }
    preview()
  }
}

async function clients(root, api) {
  const { clients: people } = await api('docs.clients')
  const { terms } = await api('docs.terms.get')
  const refresh = () => renderDocuments(root, api, 'clients')
  append(root, 'h1', 'Clients & terms')
  const grid = append(root, 'div', '', 'grid')
  const left = append(grid, 'div', '', 'panel')
  const editor = append(left, 'div')
  function edit(person = {}) {
    editor.replaceChildren()
    append(editor, 'h2', person.id ? 'Edit client' : 'New client')
    const read = fields(editor, { ...client, notes: 'textarea' }, person)
    button(
      editor,
      'Save client',
      async () => {
        await api('docs.client.save', { id: person.id, ...read() })
        await refresh()
      },
      true,
    )
    if (person.id) button(editor, 'Cancel', () => edit())
  }
  edit()
  for (const person of people) {
    const row = append(left, 'div', '', 'row')
    append(row, 'strong', person.name)
    button(row, 'Edit', () => edit(person))
    button(row, 'Remove', async () => {
      if (confirm('Remove this saved client?')) {
        await api('docs.client.delete', { id: person.id })
        await refresh()
      }
    })
  }
  const right = append(grid, 'div', '', 'panel')
  append(right, 'h2', 'Standard terms')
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
