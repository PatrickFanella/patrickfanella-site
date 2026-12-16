import { requestVerification } from './payments.js'

const money = (cents) =>
  cents == null
    ? 'Unavailable'
    : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100)
const flag = (value) => (value == null ? 'Unknown' : value ? 'Enabled' : 'Disabled')
function node(parent, tag, text, style = '') {
  const el = document.createElement(tag)
  el.className = style
  el.textContent = text
  parent.append(el)
  return el
}

export async function renderStripe(root, api) {
  const live = await api('stripe.settings')
  let selectedMode = !live.connected
  async function draw(message = '') {
    const sandbox = selectedMode
    root.replaceChildren()
    const call = (action, input = {}) => api('stripe.' + action, { ...input, sandbox })
    const state = await call('settings')
    const mode = sandbox ? 'sandbox' : 'live'
    const base = 'https://dashboard.stripe.com/' + (sandbox ? 'test/' : '')
    root.innerHTML = `<section class="panel"><div class="row"><h1>Stripe</h1>
    <label>Environment<select id="environment"><option value="test">Sandbox</option><option value="live">Live</option></select></label>
    <span class="status">${state.connected ? 'Connected' : 'Not connected'} · ${mode}</span></div>
    <p>${sandbox ? 'Test payments use a separate database and sample invoices. No real money moves.' : 'This environment accepts real payments. Select Stripe on an invoice and mark it sent before exporting its payment link.'}</p>
    <p role="status"></p><div id="operations" class="row"></div><div id="health"></div>
    <details><summary>Branding for Stripe emails and receipts</summary>
    <p>Checkout uses the site’s colors and wordmark. For Stripe’s own emails and receipts, download the files below and upload them in <a target="_blank" rel="noreferrer" href="https://dashboard.stripe.com/account/branding">Stripe Branding</a>.</p>
    <div class="row"><a download href="/admin/brand-icon.png">PF icon</a><a download href="/admin/brand-navy.png">Navy logo</a><a download href="/admin/brand-light.png">Light logo</a></div>
    <p>Use navy <code>#10131E</code> for the background and blue <code>#7EA4FF</code> for buttons. Preview both email and receipt layouts before saving.</p></details>
    <details ${state.connected ? '' : 'open'}><summary>${state.connected ? 'Manage keys and checkout' : 'Connect ' + mode + ' account'}</summary>
    <ol><li>Use the matching environment in the <a href="${base}apikeys" rel="noreferrer" target="_blank">Stripe Dashboard</a>. Enable cards, US bank accounts and Link. Stripe Link lets a payer save details with Stripe and authenticate on a return visit.</li>
    <li>Create a restricted key with write access to Checkout Sessions and Webhook Endpoints. Connecting registers signed notifications for this environment.</li>
    <li>Enable additional permissions only for the features you use. Keep the restricted key private. Changing settings requires re-entering it.</li></ol>
    <details><summary>Additional Stripe permissions</summary>
    <p>For reconciliation, grant read access to PaymentIntents, Charges, Disputes, Refunds and Balance Transactions. Refunds require write access. For account diagnostics, grant read access to Account, Balance and Payment Method Configurations where available.</p>
    <p>Reader collection needs Terminal Readers and PaymentIntents write access. Client sync needs Customers write access. Monthly retainers need Customers, Products, Prices and Subscriptions write access. Review <a target="_blank" rel="noreferrer" href="${base}radar">Radar</a> and payout settings in Stripe.</p></details>
    <form method="post" autocomplete="off"><div class="grid">
    <label>Restricted ${mode} key<input name="apiKey" required type="password" autocomplete="new-password" placeholder="rk_${sandbox ? 'test' : 'live'}_…" /></label>
    <label>Publishable key for embedded checkout<input name="publishableKey" autocomplete="off" placeholder="pk_${sandbox ? 'test' : 'live'}_…" /><small>Leave blank to use Stripe-hosted Checkout. ${state.embedded ? 'Re-enter this key to keep embedded checkout.' : ''}</small></label></div>
    <label><input type="checkbox" name="syncClients" ${state.syncClients ? 'checked' : ''}> Sync linked client names and billing emails with Stripe when checkout starts</label>
    <button ${state.available ? '' : 'disabled'}>${state.connected ? 'Update connection' : 'Connect ' + mode + ' account'}</button></form></details>
    </section><div id="stripe-more"></div>`
    const select = root.querySelector('select')
    select.value = sandbox ? 'test' : 'live'
    select.onchange = () => {
      selectedMode = select.value === 'test'
      draw()
    }
    const status = root.querySelector('[role=status]')
    status.textContent = message
    const form = root.querySelector('form')
    form.onsubmit = async (e) => {
      e.preventDefault()
      const verification = await requestVerification({ title: 'Connect ' + mode + ' Stripe account' })
      if (!verification || !form.isConnected) return
      const { apiKey, publishableKey, syncClients } = form.elements
      const args = {
        apiKey: apiKey.value.trim(),
        publishableKey: publishableKey.value.trim(),
        syncClients: syncClients.checked,
        ...verification,
      }
      form.reset()
      await call('connect', args)
      await draw('Connected. Check account status before sharing a payment link.')
    }
    if (!state.available) status.textContent = 'Check the office payment encryption key before connecting.'
    if (!state.connected) return
    function action(parent, title, run) {
      const button = node(parent, 'button', title, 'secondary')
      button.type = 'button'
      button.onclick = async () => {
        button.disabled = true
        try {
          await run()
        } catch (error) {
          status.textContent = error.message
        } finally {
          button.disabled = false
        }
      }
    }
    const controls = root.querySelector('#operations'),
      health = root.querySelector('#health')
    action(controls, 'Check account', async () => {
      const info = await call('health')
      health.replaceChildren()
      const summary = node(health, 'div', '', 'grid')
      for (const [label, text] of Object.entries({
        Account: info.name || 'Unavailable',
        'Available USD': money(info.availableCents),
        'Pending USD': money(info.pendingCents),
        Webhook: info.webhook ? 'Enabled' : 'Check access or events',
        'Last signed event': info.lastWebhook ? new Date(info.lastWebhook).toLocaleString() : 'None yet',
        Charges: flag(info.charges),
        Payouts: flag(info.payouts),
        Cards: flag(info.card),
        'Bank debits': flag(info.ach),
        Link: flag(info.link),
      })) {
        const item = node(summary, 'div', '', 'metric')
        node(item, 'small', label)
        node(item, 'strong', text)
      }
      node(
        health,
        'p',
        'Unknown values can indicate missing read permissions. Check payment eligibility and Radar rules in Stripe.',
      )
    })
    action(controls, 'Reconcile payments', async () => {
      const result = await call('reconcile')
      status.textContent = result.busy
        ? 'Reconciliation already running.'
        : result.checked + ' checked · ' + result.failed + ' need review'
    })
    if (sandbox)
      action(controls, 'Create $25 test invoice', async () => {
        const { url, id } = await call('demo')
        status.textContent = 'Test invoice ' + id + ' created. '
        const a = node(status, 'a', 'Open test checkout')
        a.href = url
        a.target = '_blank'
        a.rel = 'noreferrer'
      })
    action(controls, 'Disconnect', async () => {
      const verification = await requestVerification({
        title: 'Disconnect ' + mode + ' Stripe?',
        message:
          'This removes the office webhook and encrypted credentials. Outstanding links will stop working. Revoke the key in Stripe separately.',
      })
      if (verification) {
        await call('disconnect', verification)
        await draw('Disconnected.')
      }
    })
    const [overview, { clients }] = await Promise.all([call('overview'), api('docs.list', { sandbox })])
    if (!select.isConnected) return
    const more = root.querySelector('#stripe-more')
    if (overview.notices.length) {
      const notices = node(more, 'section', '', 'panel')
      node(notices, 'h2', 'Payment activity')
      for (const item of overview.notices)
        node(
          notices,
          'p',
          new Date(item.created_at).toLocaleDateString() + ' · ' + item.kind + ' · ' + item.reference,
        )
    }
    const retainers = node(more, 'section', '', 'panel')
    node(retainers, 'h2', 'Clients & monthly retainers')
    node(
      retainers,
      'p',
      'Only send a subscription link for a separately agreed monthly service. The client must confirm recurring payments at Stripe. Stripe Billing handles renewals and may charge additional fees. Do not invoice the same work twice.',
    )
    const client = node(node(retainers, 'label', 'Client'), 'select', '')
    for (const c of clients) client.add(new Option(c.name, c.id))
    if (!clients.length)
      node(
        retainers,
        'p',
        sandbox ? 'Create a test invoice first to add a sample client.' : 'Save a client to begin.',
      )
    else {
      const line = node(retainers, 'div', '', 'row')
      const name = node(node(line, 'label', 'Service'), 'input', '')
      const amount = node(node(line, 'label', 'Monthly USD'), 'input', '')
      amount.type = 'number'
      amount.min = '0.50'
      amount.step = '0.01'
      const result = node(retainers, 'p', '')
      action(line, 'Sync client', async () => {
        const verify = await requestVerification({ title: 'Send client name and billing email to Stripe?' })
        if (verify)
          result.textContent =
            'Stripe customer ' + (await call('customer', { clientId: client.value, ...verify })).id
      })
      action(line, 'Create consent link', async () => {
        if (!name.value.trim() || !amount.value || !amount.reportValidity()) {
          result.textContent = 'Enter a service and monthly amount.'
          return
        }
        const verify = await requestVerification({
          title: 'Create ' + mode + ' monthly retainer?',
          message:
            client.selectedOptions[0].text +
            ' · ' +
            money(Math.round(Number(amount.value) * 100)) +
            ' monthly. No email is sent.',
        })
        if (!verify) return
        const { url } = await call('retainer', {
          clientId: client.value,
          name: name.value.trim(),
          amount: amount.value,
          ...verify,
        })
        await draw()
        const box = node(
          root.querySelector('#stripe-more'),
          'label',
          'Copy this private consent link before leaving',
        )
        const field = node(box, 'input', '')
        field.readOnly = true
        field.value = url
        field.select()
      })
    }
    for (const item of overview.retainers) {
      const row = node(retainers, 'div', '', 'row')
      node(row, 'span', [item.client, item.name, money(item.amount), item.state].join(' · '))
      if (!['ending', 'expired', 'failed', 'canceled', 'incomplete_expired'].includes(item.state))
        action(row, item.subscription ? 'End after current period' : 'Expire link', async () => {
          const verify = await requestVerification({
            title: 'Stop this retainer?',
            message: item.name + ' · ' + money(item.amount) + ' monthly',
          })
          if (verify) {
            await call('stop', { id: item.id, ...verify })
            await draw('Retainer updated.')
          }
        })
    }
  }
  await draw()
}
