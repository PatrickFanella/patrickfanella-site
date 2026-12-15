const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
  )

const defaults = {
  ach: true,
  wire: false,
  includeWire: false,
  check: true,
  online: false,
  stripe: false,
  notice: true,
  includeBank: false,
}

function value(form, name) {
  return form.elements.namedItem(name)?.value.trim() || ''
}

/** Ask for a fresh second factor before a sensitive action. Values never enter page text. */
export async function requestVerification({
  title = 'Confirm this action',
  message = 'Enter your password and a fresh authenticator code.',
} = {}) {
  const dialog = document.createElement('dialog')
  dialog.className = 'verification'
  dialog.innerHTML = `<form method="dialog" class="panel"><h2>${escape(title)}</h2><p>${escape(message)}</p><label>Password<input name="password" type="password" autocomplete="current-password" required /></label><label>Authenticator code<input name="code" autocomplete="one-time-code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required /></label><p class="row"><button value="confirm">Confirm</button><button class="secondary" value="cancel" formnovalidate>Cancel</button></p></form>`
  document.body.append(dialog)
  dialog.showModal()
  const form = dialog.querySelector('form')
  form.querySelector('input').focus()
  return await new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      const confirmation = dialog.returnValue === 'confirm'
      const password = confirmation ? form.elements.password.value : ''
      const code = confirmation ? form.elements.code.value.trim() : ''
      dialog.remove()
      resolve(confirmation && password && /^\d{6}$/.test(code) ? { password, code } : null)
    })
  })
}

function paymentSettings(settings = {}) {
  const option = (name, title) =>
    `<label><input type="checkbox" name="defaults.${name}" ${(settings.defaults?.[name] ?? defaults[name]) ? 'checked' : ''} /> ${title}</label>`
  return `<form class="panel payments-form"><h1>Payment settings</h1>
    <p class="muted">Bank details are encrypted in the office database. They remain masked here until you confirm with both factors.</p>
    <fieldset><legend>Account</legend><div class="grid">
      <label>Account holder<input name="holder" autocomplete="organization" value="${escape(settings.holder)}" /></label>
      <label>Bank name<input name="bank" autocomplete="off" value="${escape(settings.bank)}" /></label>
      <label>Account type<select name="accountType"><option value="checking" ${settings.accountType === 'savings' ? '' : 'selected'}>Checking</option><option value="savings" ${settings.accountType === 'savings' ? 'selected' : ''}>Savings</option></select></label>
      <label>ACH routing number<input name="routing" inputmode="numeric" autocomplete="off" placeholder="${settings.routing ? 'Saved ' + escape(settings.routing) + ' — leave blank to retain' : '9 digits'}" /></label>
      <label>ACH account number<input name="account" inputmode="numeric" autocomplete="off" placeholder="${settings.account ? 'Saved ' + escape(settings.account) + ' — leave blank to retain' : 'Enter account number'}" /></label>
    </div><p><button type="button" class="secondary" data-reveal ${settings.configured ? '' : 'disabled'}>Reveal bank details</button></p><pre class="payment-reveal" hidden aria-live="polite"></pre></fieldset>
    <fieldset><legend>Defaults for new invoices</legend><div class="grid">
      ${option('ach', 'Offer ACH bank transfer')}${option('wire', 'Offer domestic wire transfer')}${option('check', 'Offer check payment')}${option('online', 'Offer an external payment link')}${option('stripe', 'Offer Stripe Checkout')}${option('notice', 'Include fraud-prevention notice')}${option('includeBank', 'Include full bank details in invoice PDFs')}${option('includeWire', 'Include wire details in invoice PDFs')}
      <label>Online payment link<input name="link" type="url" placeholder="https://…" value="${escape(settings.link)}" /></label>
    </div><p class="muted">Turning on bank or wire details selects them on every new invoice. Each invoice keeps its settings until you update the draft. Included routing and account numbers are exported in an unencrypted PDF. Do not put bank numbers in the instructions.</p></fieldset>
    <fieldset><legend>Wire transfer details</legend><div class="grid">
      <label>Domestic wire routing number<input name="wireRouting" inputmode="numeric" autocomplete="off" placeholder="${settings.wireRouting ? 'Saved ' + escape(settings.wireRouting) + ' — leave blank to retain' : '9 digits'}" /></label>
      <label>Beneficiary account number<input name="wireAccount" autocomplete="off" placeholder="${settings.wireAccount ? 'Saved ' + escape(settings.wireAccount) + ' — leave blank to retain' : 'Enter account number'}" /></label>
      <label>Beneficiary address<textarea name="beneficiaryAddress" placeholder="Use the bank-approved beneficiary address when required.">${escape(settings.beneficiaryAddress)}</textarea></label>
      <label>SWIFT/BIC for international wires<input name="swiftBic" autocomplete="off" maxlength="11" value="${escape(settings.swiftBic)}" /></label>
      <label>Wire instructions<textarea name="wireInstructions" placeholder="Optional reference or bank-approved wire instructions. Do not include routing or account numbers.">${escape(settings.wireInstructions)}</textarea></label>
    </div><p class="muted">Use a domestic wire routing number only if your bank supplies one. The ACH and wire routing numbers can differ.</p></fieldset>
    <label>General payment instructions<textarea name="instructions" placeholder="Payment reference, remittance address, or other client-facing instructions. Do not include bank numbers.">${escape(settings.instructions)}</textarea></label>
    <p class="row"><button>Save payment settings</button><span role="status"></span></p></form>`
}

function collect(form) {
  return {
    holder: value(form, 'holder'),
    bank: value(form, 'bank'),
    accountType: value(form, 'accountType'),
    routing: value(form, 'routing'),
    account: value(form, 'account'),
    wireRouting: value(form, 'wireRouting'),
    wireAccount: value(form, 'wireAccount'),
    beneficiaryAddress: value(form, 'beneficiaryAddress'),
    swiftBic: value(form, 'swiftBic'),
    wireInstructions: value(form, 'wireInstructions'),
    link: value(form, 'link'),
    instructions: value(form, 'instructions'),
    defaults: Object.fromEntries(
      Object.keys(defaults).map((key) => [key, form.elements.namedItem('defaults.' + key).checked]),
    ),
  }
}

export async function renderPayments(root, api) {
  let state = await api('payments.get')
  const draw = (message = '') => {
    root.innerHTML = state.available
      ? paymentSettings({
          ...state.settings,
          configured: Boolean(state.settings.account || state.settings.wireAccount),
        })
      : '<section class="panel"><h1>Payment settings</h1><p>Payment encryption is not configured for this office yet.</p></section>'
    if (!state.available) return
    const form = root.querySelector('form')
    const stripe = form.elements.namedItem('defaults.stripe')
    const online = form.elements.namedItem('defaults.online')
    stripe.disabled = !state.stripeReady
    if (!state.stripeReady) {
      const setup = document.createElement('a')
      setup.href = '#stripe'
      setup.textContent = 'Connect Stripe first'
      stripe.parentElement.after(setup)
    }
    stripe.onchange = () => {
      if (stripe.checked) online.checked = false
    }
    online.onchange = () => {
      if (online.checked) stripe.checked = false
    }
    const status = form.querySelector('[role=status]')
    status.textContent = message
    form.onsubmit = async (event) => {
      event.preventDefault()
      const confirmation = await requestVerification({
        title: 'Save payment settings',
        message:
          'Confirm with your password and a fresh authenticator code. Wait for a new code if you just signed in.',
      })
      if (!confirmation) return
      clearReveal()
      status.textContent = 'Saving…'
      try {
        state = await api('payments.save', {
          settings: collect(form),
          version: state.version,
          ...confirmation,
        })
        draw('Saved. Bank numbers are masked.')
      } catch (error) {
        status.textContent = error.message
      }
    }
    const revealButton = form.querySelector('[data-reveal]')
    const output = form.querySelector('.payment-reveal')
    let busy = false
    let clearReveal = () => {}
    revealButton.onclick = async () => {
      if (!output.hidden) return clearReveal()
      if (busy) return
      const confirmation = await requestVerification({
        title: 'Reveal bank details',
        message:
          'Confirm with your password and a fresh authenticator code to show the saved numbers for 30 seconds.',
      })
      if (!confirmation) return
      busy = true
      try {
        const revealed = await api('payments.reveal', confirmation)
        if (!form.isConnected || document.hidden) return
        revealButton.textContent = 'Hide bank details'
        const { routing, account, wireRouting, wireAccount } = revealed.settings
        output.textContent = [
          account && 'ACH routing number: ' + routing,
          account && 'ACH account: ' + account,
          wireAccount && 'Wire routing number: ' + wireRouting,
          wireAccount && 'Wire account: ' + wireAccount,
        ]
          .filter(Boolean)
          .join('\n')
        output.hidden = false
        status.textContent = 'Bank numbers will hide after 30 seconds.'
        clearReveal = () => {
          clearTimeout(timer)
          revealButton.textContent = 'Reveal bank details'
          window.removeEventListener('hashchange', clearReveal)
          output.textContent = ''
          output.hidden = true
          status.textContent = 'Bank details are masked again.'
          document.removeEventListener('visibilitychange', onVisibility)
        }
        const onVisibility = () => {
          if (document.visibilityState !== 'visible') clearReveal()
        }
        document.addEventListener('visibilitychange', onVisibility)
        window.addEventListener('hashchange', clearReveal)
        const timer = setTimeout(clearReveal, 30000)
      } catch (error) {
        status.textContent = error.message
      } finally {
        busy = false
      }
    }
  }
  draw()
}
