import { requestVerification } from './payments.js'

const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
  )
const stamp = (value) => (value ? new Date(value).toLocaleString() : '—')
const date = (value) => (value ? String(value).slice(0, 10) : '—')

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

async function verified(title, message) {
  return await requestVerification({
    title,
    message: message || 'Confirm with your password and a fresh authenticator code.',
  })
}

export async function renderW9(root, api) {
  let [state, clientData] = await Promise.all([api('w9.info'), api('docs.clients')])
  const clients = clientData.clients || []

  async function refresh() {
    state = await api('w9.info')
    await draw()
  }
  async function download(blank) {
    const credentials = await verified(blank ? 'Download blank W-9' : 'Download signed W-9')
    if (!credentials) return
    const file = await api('w9.download', { blank, ...credentials })
    saveBlob(file, blank ? 'irs-form-w9-blank.pdf' : 'patrick-fanella-w9.pdf')
  }

  async function draw() {
    const signed = state.version
      ? `Version ${escape(state.version)} · signed ${escape(date(state.signedDate))}`
      : 'No completed W-9 is stored yet.'
    root.innerHTML = `<h1>Tax documents</h1>
      <section class="panel w9-overview"><h2>Form W-9</h2><p>${signed}</p>
        <p class="muted">Your completed W-9 remains encrypted in the private office. Client emails receive a limited secure download link, never an attachment. The blank IRS form is kept separately.</p>
        <p class="row"><button class="secondary" data-download-signed ${state.version ? '' : 'disabled'}>Download signed W-9</button><button class="secondary" data-download-blank ${state.blank ? '' : 'disabled'}>Download blank form</button></p>
      </section>
      <div class="grid">
        <form class="panel" data-upload><h2>Store or replace a document</h2>
          <label>Document type<select name="blank"><option value="false">Completed, signed W-9</option><option value="true">Blank IRS W-9</option></select></label>
          <label>W-9 PDF<input name="pdf" type="file" accept="application/pdf" required /></label>
          <label>Date signed<input name="signedDate" type="date" /></label>
          <p class="muted">Replacing the completed form ends existing download links. The PDF contents are encrypted before storage.</p>
          <p><button>Store this document</button> <span role="status"></span></p>
        </form>
        <form class="panel" data-send><h2>Provide W-9 securely</h2>
          <label>Client<select name="clientId" required><option value="">Choose a client</option>${clients.map((client) => `<option value="${Number(client.id)}">${escape(client.name)}</option>`).join('')}</select></label>
          <label>Accounts-payable recipient<input name="recipient" type="email" autocomplete="email" placeholder="accounts@example.com" required /><small>This is separate from the name printed on an invoice.</small></label>
          <p class="muted">The recipient gets a private link that expires in seven days and allows three downloads.</p>
          <p><button ${state.version ? '' : 'disabled'}>Send secure link</button> <span role="status"></span></p>
        </form>
      </div>
      <section class="panel"><h2>Client delivery history</h2>
        ${
          state.history?.length
            ? `<div class="w9-history">${state.history
                .map((record) => {
                  const client = clients.find((entry) => Number(entry.id) === Number(record.clientId))
                  const status =
                    record.status || (new Date(record.expires) < new Date() ? 'expired' : 'active')
                  return `<article data-grant="${escape(record.id)}"><div><strong>${escape(client?.name || 'Client')}</strong><span class="status">${escape(status)}</span></div><p>${escape(record.recipient)}</p><small>W-9 version ${escape(record.version)} · recorded ${escape(stamp(record.created))}${record.external ? '' : ' · expires ' + escape(stamp(record.expires))}</small><p class="muted">Downloads ${Number(record.downloads || 0)}${record.lastDownload ? ` · last download ${escape(stamp(record.lastDownload))}` : ''}</p>${status === 'active' ? '<button class="secondary" data-revoke>Revoke access</button>' : ''}</article>`
                })
                .join('')}</div>`
            : '<p>No secure W-9 links have been issued.</p>'
        }
      </section>
      <section class="panel"><h2>Accounts-payable contact</h2><p class="muted">Save a client’s accounts-payable contact separately from invoice recipients and printed invoice fields.</p>
        <form class="row" data-contact><label>Client<select name="clientId" required><option value="">Choose a client</option>${clients.map((client) => `<option value="${Number(client.id)}">${escape(client.name)}</option>`).join('')}</select></label><label>Accounts-payable email<input name="email" type="email" required /></label><button class="secondary">Save contact</button></form>
      </section>
      <section class="panel"><h2>External record</h2><p class="muted">Use this if a client collected your W-9 through its own vendor portal. It records that the form was provided without copying the form or creating a download link.</p>
        <form class="row" data-external><label>Client<select name="clientId" required><option value="">Choose a client</option>${clients.map((client) => `<option value="${Number(client.id)}">${escape(client.name)}</option>`).join('')}</select></label><label>Provided to<input name="recipient" type="email" required /></label><button class="secondary">Record external delivery</button></form>
      </section>`

    root.querySelector('[data-download-signed]').onclick = () => download(false)
    root.querySelector('[data-download-blank]').onclick = () => download(true)
    const upload = root.querySelector('[data-upload]')
    upload.onsubmit = async (event) => {
      event.preventDefault()
      const status = upload.querySelector('[role=status]')
      const file = upload.elements.pdf.files[0]
      const blank = upload.elements.blank.value === 'true'
      if (!file) return (status.textContent = 'Choose a PDF first.')
      if (file.type !== 'application/pdf' || file.size > 10 * 1024 * 1024)
        return (status.textContent = 'Choose a PDF smaller than 10 MB.')
      const confirmation = await verified(
        'Store W-9 document',
        'This encrypts the selected document in the private office. Replacing the signed W-9 revokes existing secure links.',
      )
      if (!confirmation) return
      status.textContent = 'Encrypting and storing…'
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        let binary = ''
        for (let index = 0; index < bytes.length; index += 0x8000)
          binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
        await api('w9.upload', {
          pdf: btoa(binary),
          blank,
          signedDate: upload.elements.signedDate.value || undefined,
          ...confirmation,
        })
        await refresh()
      } catch (error) {
        status.textContent = error.message
      }
    }
    const send = root.querySelector('[data-send]')
    send.elements.clientId.onchange = () => {
      send.elements.recipient.value = state.contacts[send.elements.clientId.value] || ''
    }
    upload.elements.blank.onchange = () => {
      upload.elements.signedDate.disabled = upload.elements.blank.value === 'true'
      upload.elements.signedDate.required = !upload.elements.signedDate.disabled
    }
    upload.elements.blank.onchange()
    send.onsubmit = async (event) => {
      event.preventDefault()
      const status = send.querySelector('[role=status]')
      const input = Object.fromEntries(new FormData(send))
      const clientId = Number(input.clientId)
      if (!clientId) return
      const confirmation = await verified(
        'Send secure W-9 link',
        `A secure W-9 link will be emailed to ${input.recipient}. It expires in seven days.`,
      )
      if (!confirmation) return
      status.textContent = 'Sending…'
      try {
        await api('w9.send', {
          clientId,
          recipient: input.recipient,
          version: state.version,
          ...confirmation,
        })
        await refresh()
      } catch (error) {
        status.textContent = error.message
      }
    }
    root.querySelectorAll('[data-revoke]').forEach(
      (button) =>
        (button.onclick = async () => {
          const id = button.closest('[data-grant]').dataset.grant
          const confirmation = await verified(
            'Revoke W-9 access',
            'This disables the existing secure link immediately.',
          )
          if (!confirmation) return
          await api('w9.revoke', { id, ...confirmation })
          await refresh()
        }),
    )
    const contact = root.querySelector('[data-contact]')
    contact.elements.clientId.onchange = () => {
      contact.elements.email.value = state.contacts[contact.elements.clientId.value] || ''
    }
    contact.onsubmit = async (event) => {
      event.preventDefault()
      const input = Object.fromEntries(new FormData(contact))
      const confirmation = await verified('Save accounts-payable contact')
      if (!confirmation) return
      await api('w9.contact', { clientId: Number(input.clientId), email: input.email, ...confirmation })
      await refresh()
    }
    const external = root.querySelector('[data-external]')
    external.onsubmit = async (event) => {
      event.preventDefault()
      const input = Object.fromEntries(new FormData(external))
      const confirmation = await verified('Record external W-9 delivery')
      if (!confirmation) return
      await api('w9.external', {
        clientId: Number(input.clientId),
        recipient: input.recipient,
        ...confirmation,
      })
      await refresh()
    }
  }
  await draw()
}
