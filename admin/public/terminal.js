import { requestVerification } from './payments.js'

const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  )

function money(cents) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format((cents || 0) / 100)
}

export async function renderTerminal(root, api, invoiceId) {
  let selectedMode = false
  const draw = async (message = '') => {
    const sandbox = selectedMode
    root.replaceChildren()
    let data = { readers: [] },
      documents
    try {
      documents = await api('docs.list', { sandbox })
    } catch {
      root.innerHTML = `<section class="panel"><div class="row"><div><h1>In-person payments</h1><p>Reconnect the office before viewing invoices.</p></div><label><input type="checkbox" data-sandbox ${sandbox ? 'checked' : ''}> Sandbox</label></div><p><a href="#stripe">Open Stripe setup</a></p></section>`
      root.querySelector('[data-sandbox]').onchange = (event) => {
        selectedMode = event.target.checked
        invoiceId = undefined
        draw()
      }
      return
    }
    let readerError = ''
    try {
      const settings = await api('stripe.settings', { sandbox })
      if (!settings.connected) throw new Error()
      data = await api('terminal.readers', { sandbox })
    } catch {
      readerError = sandbox
        ? 'Sandbox reader access is unavailable. Connect a test-mode Stripe account to collect in person.'
        : 'Reader access is unavailable. You can still share an online payment link below.'
    }
    const invoices = documents.documents.filter(
      (document) => document.type === 'invoice' && document.status === 'sent',
    )
    root.innerHTML = `<section class="panel"><div class="row"><div><h1>In-person payments</h1><p>Collect an outstanding invoice at an online Stripe Terminal reader. The reader collects card details. This office never sees them.</p></div><label><input type="checkbox" data-sandbox ${sandbox ? 'checked' : ''}> Sandbox</label></div><p role="status">${escape(message || readerError)}</p><label>Invoice<select data-invoice><option value="">Choose a sent invoice</option>${invoices.map((document) => `<option value="${document.id}" ${Number(invoiceId) === document.id ? 'selected' : ''}>${escape(document.number || document.data?.number || 'Invoice ' + document.id)} · ${escape(document.client_name || document.clientName || document.data?.client?.name || '')} · ${money(document.outstanding)}</option>`).join('')}</select></label><label>Reader<select data-reader><option value="">Choose an online reader</option>${data.readers.map((reader) => `<option value="${escape(reader.id)}" ${reader.status === 'online' ? '' : 'disabled'}>${escape(reader.label)} · ${escape(reader.status)}</option>`).join('')}</select></label><p class="row"><button data-collect ${data.readers.some((reader) => reader.status === 'online') ? '' : 'disabled'}>Collect balance</button><button class="secondary" data-refresh>Refresh readers</button></p><p class="muted">${sandbox ? 'Sandbox only uses a test-mode Stripe account and reader.' : 'A connected live Stripe account is required. Collections require a fresh authenticator code.'}</p><div data-payment></div></section>`
    root.querySelector('[data-sandbox]').onchange = (event) => {
      selectedMode = event.target.checked
      invoiceId = undefined
      draw()
    }
    root.querySelector('[data-refresh]').onclick = () => draw('Reader list refreshed.')
    const invoice = root.querySelector('[data-invoice]')
    const payment = root.querySelector('[data-payment]')
    async function status() {
      const id = Number(invoice.value)
      payment.replaceChildren()
      invoiceId = id
      if (!id || readerError) return
      const result = await api('terminal.status', { documentId: id, sandbox })
      if (Number(invoice.value) !== id) return
      if (result.payment)
        payment.innerHTML = `<p><strong>Reader payment</strong> · ${escape(result.payment.state)} · ${money(result.payment.amount_cents)}</p>${['starting', 'collecting', 'processing'].includes(result.payment.state) ? '<button class="secondary" data-cancel>Cancel reader action</button>' : ''}`
      const cancel = payment.querySelector('[data-cancel]')
      if (cancel)
        cancel.onclick = async () => {
          const confirmation = await requestVerification({ title: 'Cancel Terminal collection' })
          if (confirmation) {
            await api('terminal.cancel', { id: result.payment.id, sandbox, ...confirmation })
            await draw('Reader collection cancelled.')
          }
        }
    }
    invoice.onchange = status
    root.querySelector('[data-collect]').onclick = async () => {
      const documentId = Number(invoice.value),
        readerId = root.querySelector('[data-reader]').value
      const confirmation = await requestVerification({
        title: 'Start Terminal collection',
        message:
          (sandbox ? 'Sandbox' : 'Live') +
          ' · ' +
          invoice.selectedOptions[0].text +
          ' · ' +
          root.querySelector('[data-reader]').selectedOptions[0].text,
      })
      if (!confirmation) return
      try {
        await api('terminal.collect', { documentId, readerId, sandbox, ...confirmation })
        await draw('Reader is ready. Ask the client to tap, insert, or swipe their card.')
      } catch {
        await status()
      }
    }
    const link = document.createElement('button')
    link.type = 'button'
    link.className = 'secondary'
    link.textContent = 'Show payment QR code'
    link.onclick = async () => {
      const confirmation = await requestVerification({ title: 'Show invoice payment link' })
      if (!confirmation) return
      const result = await api('terminal.link', {
        documentId: Number(invoice.value),
        sandbox,
        ...confirmation,
      })
      const dialog = document.createElement('dialog')
      dialog.innerHTML = `<form method="dialog" class="panel"><h2>Invoice payment link</h2><img src="${escape(result.qr)}" width="300" height="300" alt="Scan to pay this invoice"><p><button value="close">Close</button><button type="button" class="secondary" data-copy>Copy link</button></p></form>`
      document.body.append(dialog)
      dialog.querySelector('[data-copy]').onclick = async () => {
        await navigator.clipboard.writeText(result.link)
        dialog.querySelector('[data-copy]').textContent = 'Copied'
      }
      dialog.addEventListener('close', () => dialog.remove())
      dialog.showModal()
    }
    root.querySelector('[data-collect]').after(link)
    if (sandbox) {
      const simulate = document.createElement('button')
      simulate.type = 'button'
      simulate.className = 'secondary'
      simulate.textContent = 'Present sandbox test card'
      simulate.onclick = async () => {
        const confirmation = await requestVerification({ title: 'Present Terminal sandbox test card' })
        if (confirmation)
          await api('terminal.presentTestCard', {
            readerId: root.querySelector('[data-reader]').value,
            sandbox,
            ...confirmation,
          })
      }
      link.after(simulate)
    }
    await status()
  }
  await draw()
}
