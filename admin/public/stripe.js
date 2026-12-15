import { requestVerification } from './payments.js'

export async function renderStripe(root, api) {
  const { connected, available } = await api('stripe.info')
  root.innerHTML = `<section class="panel"><h1>Stripe Checkout</h1>
 <p role="status">${connected ? 'Connected · Live payments' : available ? 'Not connected' : 'Unavailable · Check the office encryption key'}</p>
 <p>Clients can pay by US bank account or card. Your bank details stay off the checkout page. Stripe confirms payment separately, so bank payments can show as processing for several days.</p>
 <ol><li>Enable cards and ACH Direct Debit in <a target="_blank" rel="noreferrer" href="https://dashboard.stripe.com/settings/payment_methods">Stripe payment settings</a>. Use standard ACH settlement for the capped processing fee.</li>
 <li>Create a <a target="_blank" rel="noreferrer" href="https://dashboard.stripe.com/apikeys">restricted live key</a> with write access to Checkout Sessions and Webhook Endpoints. Keep other permissions off.</li>
 <li>${connected ? 'Replace the key only with one from this same Stripe account.' : 'Connect below to register a live webhook for this site.'} The office encrypts the key and never displays it again.</li>
 <li>Select Stripe in <a href="#payments">Payments</a> or on an individual invoice. Mark the invoice sent before downloading the PDF with its payment link and QR code.</li></ol>
 <form method="post" autocomplete="off"><label>Restricted live key<input type="password" name="apiKey" autocomplete="new-password" required maxlength="264" placeholder="rk_live_…" /></label>
 <button ${available ? '' : 'disabled'}>${connected ? 'Replace key' : 'Connect Stripe'}</button></form></section>`
  const form = root.querySelector('form')
  form.onsubmit = async (e) => {
    e.preventDefault()
    const confirmation = await requestVerification({
      title: connected ? 'Replace Stripe key' : 'Connect live Stripe account',
    })
    if (!confirmation || !form.isConnected) return
    const apiKey = form.elements.apiKey.value.trim()
    form.reset()
    form.querySelector('button').disabled = true
    try {
      await api('stripe.connect', { apiKey, ...confirmation })
      await renderStripe(root, api)
    } catch {
      form.querySelector('button').disabled = false
    }
  }
}
