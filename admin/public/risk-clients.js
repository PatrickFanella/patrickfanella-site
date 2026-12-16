const currency = (cents) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100)

const add = (parent, tag, text = '', className = '') => {
  const element = document.createElement(tag)
  element.textContent = text
  element.className = className
  parent.append(element)
  return element
}

function download(name, object) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([JSON.stringify(object, null, 2)], { type: 'application/json' }))
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

export async function renderRiskClients(root, api) {
  root.replaceChildren()
  add(root, 'h2', 'Client verification')
  add(root, 'p', 'Verified identities, authorized billing contacts, agreement records, and payment history.')
  const list = add(root, 'section')
  const draw = async () => {
    list.replaceChildren()
    const { clients } = await api('risk.client.list')
    if (!clients.length)
      return add(list, 'p', 'Add a client before creating a verification profile.', 'muted')
    for (const entry of clients) {
      const card = add(list, 'article', '', 'panel')
      add(card, 'h2', entry.client.name)
      add(
        card,
        'p',
        `${entry.profile.verified ? 'Verified' : 'Needs verification'} · ${entry.stats.invoices} invoices · ${currency(entry.stats.receivedCents)} received`,
      )
      if (entry.stats.firstPayment)
        add(
          card,
          'p',
          entry.stats.paidCount +
            ' successful payments · First received ' +
            entry.stats.firstPayment.slice(0, 10),
          'muted',
        )
      if (entry.stats.openDisputes || entry.stats.failedPayments)
        add(
          card,
          'p',
          `${entry.stats.openDisputes} open disputes · ${entry.stats.failedPayments} failed payments`,
          'status',
        )
      const form = add(card, 'form')
      form.append(
        Object.assign(document.createElement('input'), {
          type: 'hidden',
          name: 'clientId',
          value: entry.client.id,
        }),
      )
      const verified = document.createElement('label')
      const checkbox = Object.assign(document.createElement('input'), {
        type: 'checkbox',
        name: 'verified',
        checked: entry.profile.verified,
      })
      verified.append(checkbox, ' Identity and billing authority verified')
      form.append(verified)
      const field = (label, name, value = '', placeholder = '') => {
        const wrap = document.createElement('label')
        wrap.append(label)
        const input = document.createElement('input')
        input.name = name
        input.value = value
        input.placeholder = placeholder
        wrap.append(input)
        form.append(wrap)
      }
      field(
        'Agreement reference',
        'agreementReference',
        entry.profile.agreementReference,
        'Signed agreement or storage reference',
      )
      const method = document.createElement('label')
      method.append('Preferred payment method')
      const select = document.createElement('select')
      select.name = 'preferredMethod'
      for (const [value, label] of [
        ['', 'No preference'],
        ['ach', 'ACH'],
        ['wire', 'Wire'],
        ['card', 'Card'],
        ['check', 'Check'],
        ['cash', 'Cash'],
      ]) {
        const option = new Option(label, value, false, value === entry.profile.preferredMethod)
        select.append(option)
      }
      method.append(select)
      form.append(method)
      const contacts = document.createElement('label')
      contacts.append('Authorized billing contacts')
      const contactsInput = document.createElement('textarea')
      contactsInput.name = 'billingContacts'
      contactsInput.rows = 3
      contactsInput.placeholder = 'Name | email | role, one per line'
      contactsInput.value = entry.profile.billingContacts
        .map((c) => [c.name, c.email, c.role].join(' | '))
        .join('\n')
      contacts.append(contactsInput)
      form.append(contacts)
      const records = document.createElement('label')
      records.append('Supporting records')
      const recordsInput = document.createElement('textarea')
      recordsInput.name = 'supportingRecords'
      recordsInput.rows = 3
      recordsInput.placeholder = 'Record label | reference or URL | date, one per line'
      recordsInput.value = entry.profile.supportingRecords
        .map((r) => [r.label, r.reference, r.date].join(' | '))
        .join('\n')
      records.append(recordsInput)
      form.append(records)
      const notes = document.createElement('label')
      notes.append('Internal risk notes')
      const notesInput = document.createElement('textarea')
      notesInput.name = 'riskNotes'
      notesInput.rows = 3
      notesInput.value = entry.profile.riskNotes
      notes.append(notesInput)
      form.append(notes)
      const actions = add(form, 'p', '', 'row')
      const save = add(actions, 'button', 'Save verification')
      save.type = 'submit'
      const evidence = add(actions, 'button', 'Download evidence package', 'secondary')
      evidence.type = 'button'
      evidence.onclick = async () => {
        evidence.disabled = true
        try {
          const result = await api('risk.evidence.export', { clientId: entry.client.id })
          download(result.filename, result.package)
        } finally {
          evidence.disabled = false
        }
      }
      form.onsubmit = async (event) => {
        event.preventDefault()
        save.disabled = true
        try {
          const readRows = (value, fields) =>
            value
              .split('\n')
              .map((line) => line.split('|').map((part) => part.trim()))
              .filter((parts) => parts.some(Boolean))
              .map((parts) => Object.fromEntries(fields.map((key, index) => [key, parts[index] || ''])))
          await api('risk.client.save', {
            clientId: entry.client.id,
            verified: checkbox.checked,
            agreementReference: form.elements.agreementReference.value,
            preferredMethod: form.elements.preferredMethod.value,
            billingContacts: readRows(contactsInput.value, ['name', 'email', 'role']),
            supportingRecords: readRows(recordsInput.value, ['label', 'reference', 'date']),
            riskNotes: notesInput.value,
          })
          await draw()
        } finally {
          save.disabled = false
        }
      }
    }
  }
  await draw()
}
