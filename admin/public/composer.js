import { requestVerification } from './payments.js'

const addressList = (value) =>
  String(value || '')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean)

function node(parent, tag, text = '', className = '') {
  const element = document.createElement(tag)
  element.textContent = text
  element.className = className
  parent.append(element)
  return element
}

function field(parent, label, name, value = '', type = 'text') {
  const wrap = node(parent, 'label', label)
  const input = node(wrap, type === 'textarea' ? 'textarea' : 'input')
  input.name = name
  if (type !== 'textarea') input.type = type
  input.value = value || ''
  return input
}

function eventText(event) {
  const at = event.date ? new Date(event.date).toLocaleString() : ''
  return [event.event, event.email, at].filter(Boolean).join(' · ')
}

function history(box, entries = [], warning = '') {
  box.replaceChildren()
  if (warning) node(box, 'p', warning, 'composer-warning')
  if (!entries.length) return node(box, 'p', 'No email activity recorded for this invoice.', 'muted')
  for (const item of entries) {
    const row = node(box, 'article', '', 'composer-history')
    node(row, 'strong', item.kind === 'test' ? 'Test email' : 'Invoice email')
    node(row, 'span', item.state === 'sent' ? 'Accepted by Brevo' : item.state, 'status')
    node(row, 'p', 'To ' + item.recipient)
    if (item.cc) node(row, 'small', 'CC ' + item.cc)
    if (item.bcc) node(row, 'small', 'BCC ' + item.bcc)
    node(
      row,
      'small',
      [item.subject, item.created_at && new Date(item.created_at).toLocaleString()]
        .filter(Boolean)
        .join(' · '),
    )
    for (const event of item.events || []) node(row, 'small', eventText(event))
  }
}

function button(parent, title, action, primary = false) {
  const control = node(parent, 'button', title, primary ? '' : 'secondary')
  control.type = 'button'
  control.onclick = async () => {
    control.disabled = true
    try {
      await action()
    } finally {
      control.disabled = control.dataset.locked === 'true'
    }
  }
  return control
}

export async function renderEmailComposer(root, api, invoice, back) {
  const paid = invoice.status === 'paid'
  const state = await api(paid ? 'delivery.history' : 'delivery.compose', { documentId: invoice.id })
  root.replaceChildren()
  const header = node(root, 'div', '', 'row')
  node(header, 'h1', (paid ? 'Email history · ' : 'Email invoice · ') + invoice.data.number)
  button(header, 'Back to invoice', back)
  const historyPanel = node(root, 'section', '', 'panel')
  const historyHeading = node(historyPanel, 'div', '', 'row')
  node(historyHeading, 'h2', 'Delivery history')
  node(
    historyPanel,
    'p',
    'Refresh to check delivery, opens and clicks reported by Brevo. Email software can open messages and follow links automatically.',
    'muted',
  )
  const historyBox = node(historyPanel, 'div', '', 'composer-delivery-history')
  async function updateHistory(refresh = false) {
    const result = await api('delivery.history', { documentId: invoice.id, refresh })
    history(historyBox, result.history, result.warning)
  }
  button(historyHeading, 'Refresh status', () => updateHistory(true))
  history(historyBox, state.history, state.warning)
  if (paid) return
  const notice = node(root, 'p', '', 'muted')
  notice.setAttribute('role', 'status')
  node(
    root,
    'p',
    'Bill to on the attached PDF · ' +
      [invoice.data.client.name, invoice.data.client.attention, invoice.data.client.email]
        .filter(Boolean)
        .join(' · ') +
      '. Changing the email recipient leaves the PDF unchanged.',
    'composer-warning',
  )
  const layout = node(root, 'div', '', 'composer-layout')
  const form = node(layout, 'form', '', 'panel composer-form')
  const preview = node(layout, 'section', '', 'panel composer-preview')
  node(preview, 'h2', 'Email preview')
  const subjectPreview = node(preview, 'p', state.subject)
  const frame = node(preview, 'iframe')
  frame.title = 'Invoice email preview'
  frame.setAttribute('sandbox', '')

  const greeting = field(form, 'Recipient name', 'name', state.name)
  const to = field(form, 'To', 'to', state.to, 'email')
  if (state.contacts?.length) {
    const contactLabel = node(form, 'label', 'Saved billing contact')
    const contacts = node(contactLabel, 'select')
    contacts.name = 'savedContact'
    contacts.add(new Option('Choose a saved contact', ''))
    for (const contact of state.contacts) {
      const title = [contact.name, contact.email, contact.role].filter(Boolean).join(' · ')
      contacts.add(new Option(title, contact.email))
      contacts.options[contacts.options.length - 1].dataset.name = contact.name || ''
    }
    contacts.onchange = () => {
      if (!contacts.value) return
      to.value = contacts.value
      greeting.value = contacts.selectedOptions[0].dataset.name || ''
      updateGreeting()
    }
  }
  const cc = field(form, 'CC, comma-separated', 'cc', state.cc || '')
  const bcc = field(form, 'BCC, comma-separated', 'bcc', state.bcc || '')
  const self = node(form, 'label', '')
  const selfBox = node(self, 'input')
  selfBox.type = 'checkbox'
  selfBox.name = 'bccSelf'
  selfBox.checked = Boolean(state.bccSelf)
  self.append(' Send me a BCC at ' + (state.self || 'my configured address'))
  let w9Box
  if (state.w9?.available && state.clientId) {
    const w9 = node(form, 'label', '', 'composer-w9')
    w9Box = node(w9, 'input')
    w9Box.type = 'checkbox'
    w9Box.name = 'includeW9'
    w9.append(' Include a secure W-9 link for the direct recipient')
    const details = [
      state.w9.signedDate && 'signed ' + new Date(state.w9.signedDate + 'T00:00:00').toLocaleDateString(),
      '7-day access',
      'email verification required',
    ]
      .filter(Boolean)
      .join(' · ')
    node(w9, 'small', details + '. Remove CC and BCC or send the W-9 separately from Tax documents.', 'muted')
    if (state.w9.previouslyProvidedTo?.includes(state.to))
      node(w9, 'small', 'The current W-9 was previously shared with ' + state.to + '.', 'muted')
    if (state.w9.accountsPayable && state.w9.accountsPayable.toLowerCase() !== state.to.toLowerCase())
      node(
        w9,
        'small',
        'The saved accounts-payable recipient is ' +
          state.w9.accountsPayable +
          '. Send the W-9 separately if that is who needs it.',
        'composer-warning',
      )
  }
  const remember = node(form, 'label', '')
  const rememberBox = node(remember, 'input')
  rememberBox.type = 'checkbox'
  rememberBox.checked = false
  remember.append(' Save this as the client’s invoice email recipient')
  node(
    form,
    'small',
    'This changes future email recipients only. It does not change the Bill to name or address printed on invoices.',
    'muted',
  )
  if (!state.clientId) {
    remember.hidden = true
    remember.nextElementSibling.hidden = true
  }
  const subject = field(form, 'Subject', 'subject', state.subject)
  const body = field(form, 'Message', 'body', state.body, 'textarea')
  body.rows = 7
  const closing = field(form, 'Closing message', 'closing', state.closing, 'textarea')
  closing.rows = 3
  to.required = body.required = subject.required = true
  subject.maxLength = 240
  body.maxLength = 8000
  closing.maxLength = 2000
  greeting.maxLength = 150
  const pdfWarning = node(form, 'p', '', 'composer-warning')
  pdfWarning.textContent =
    invoice.data.payment?.includeBank || invoice.data.payment?.includeWire
      ? 'The attached PDF contains full bank or wire details. Send only to intended recipients.'
      : 'The attached PDF includes the invoice’s payment instructions and a private payment link when enabled.'
  const actions = node(form, 'div', '', 'row')
  form.onsubmit = (event) => event.preventDefault()
  const verifyLabel = () => {
    const blind = [...addressList(bcc.value), ...(selfBox.checked ? [state.self] : [])]
    return [
      to.value.trim(),
      cc.value.trim() && 'CC ' + cc.value.trim(),
      blind.length && 'BCC ' + blind.join(', '),
    ]
      .filter(Boolean)
      .join(' · ')
  }
  let timer
  let previousGreeting = state.body.split('\n')[0]
  function updateGreeting() {
    const first = greeting.value.trim().split(/\s+/)[0]
    const next = first ? 'Hi ' + first + ',' : 'Hello,'
    if (body.value.split('\n')[0] === previousGreeting)
      body.value = next + body.value.slice(previousGreeting.length)
    previousGreeting = next
    delayed()
  }
  let previewVersion = 0
  async function refreshPreview() {
    clearTimeout(timer)
    const version = ++previewVersion
    const input = values()
    const result = await api('delivery.preview', input)
    if (version !== previewVersion) return
    frame.srcdoc = result.html || ''
  }
  function delayed() {
    clearTimeout(timer)
    previewVersion++
    subjectPreview.textContent = subject.value
    timer = setTimeout(() => refreshPreview().catch(() => {}), 350)
  }
  function values() {
    return {
      documentId: invoice.id,
      to: to.value.trim(),
      name: greeting.value.trim(),
      cc: addressList(cc.value).join(','),
      bcc: addressList(bcc.value).join(','),
      bccSelf: selfBox.checked,
      includeW9: Boolean(w9Box?.checked),
      w9Version: state.w9?.version || null,
      subject: subject.value.trim(),
      body: body.value,
      closing: closing.value,
      version: state.version,
    }
  }
  for (const input of [subject, body, closing]) input.oninput = delayed
  if (w9Box) w9Box.onchange = delayed
  greeting.oninput = updateGreeting
  to.onchange = () => {
    if (
      state.to &&
      to.value.trim().toLowerCase() !== state.to.toLowerCase() &&
      greeting.value === state.name
    ) {
      greeting.value = ''
      updateGreeting()
    }
  }
  button(actions, 'Preview attached PDF', async () => {
    const verification =
      invoice.data.payment?.includeBank || invoice.data.payment?.includeWire
        ? await requestVerification({
            title: 'Preview bank details',
            message:
              'The invoice PDF contains full bank or wire numbers. Confirm with your password and a fresh authenticator code.',
          })
        : {}
    if (!verification) return
    const blob = await api('docs.pdf', { id: invoice.id, ...verification })
    const url = URL.createObjectURL(blob)
    const opened = window.open(url, '_blank')
    if (opened) opened.opener = null
    else {
      notice.replaceChildren('Your browser blocked the PDF preview. ')
      notice.scrollIntoView({ block: 'nearest' })
      const link = node(notice, 'a', 'Open the PDF')
      link.href = url
      link.target = '_blank'
      link.rel = 'noopener'
    }
    setTimeout(() => URL.revokeObjectURL(url), 60000)
  })
  button(actions, 'Send test to myself', async () => {
    if (!subject.reportValidity() || !body.reportValidity()) return
    const draft = values()
    const verification = await requestVerification({
      title: 'Send test email',
      message:
        'Send the actual invoice PDF and email only to ' +
        state.self +
        '? CC and BCC are ignored. Any W-9 selection is omitted from this test. ' +
        pdfWarning.textContent,
    })
    if (!verification) return
    const result = await api('delivery.test', { ...draft, ...verification }).finally(() => updateHistory())
    notice.textContent = 'Brevo accepted the test email for ' + result.recipient + '.'
    notice.scrollIntoView({ block: 'nearest' })
  })
  const sendButton = button(
    actions,
    'Send invoice',
    async () => {
      if (!form.reportValidity()) return
      const draft = values()
      if (draft.includeW9 && (draft.cc || draft.bcc || draft.bccSelf)) {
        notice.textContent = 'Remove CC and BCC or send the W-9 separately from Tax documents.'
        notice.scrollIntoView({ block: 'nearest' })
        return
      }
      const recipients = verifyLabel()
      const verification = await requestVerification({
        title: 'Send invoice email',
        message: `This sends the locked invoice PDF to ${recipients || 'the selected recipients'}. Subject: ${draft.subject}.${draft.includeW9 ? ' The W-9 link works only for the direct To recipient and expires in 7 days.' : ''} ${pdfWarning.textContent}`,
      })
      if (!verification) return
      if (rememberBox.checked) {
        const saved = await api('delivery.remember', {
          documentId: invoice.id,
          to: draft.to,
          name: draft.name,
          version: draft.version,
        })
        draft.version = state.version = saved.version
      }
      try {
        const result = await api('delivery.send', { ...draft, ...verification })
        notice.textContent = 'Brevo accepted the invoice email for ' + result.recipient + '.'
        notice.scrollIntoView({ block: 'nearest' })
        lockSend('sent')
      } finally {
        await updateHistory()
      }
    },
    true,
  )
  function lockSend(status) {
    if (!['sent', 'sending', 'unknown'].includes(status)) return
    sendButton.disabled = true
    sendButton.dataset.locked = 'true'
    sendButton.textContent = status === 'sent' ? 'Invoice already sent' : 'Check delivery history'
    remember.hidden = true
    remember.nextElementSibling.hidden = true
  }
  lockSend(state.deliveryState)
  root.append(historyPanel)
  frame.srcdoc = state.html
}
