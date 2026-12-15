// Keep the session secret in memory, never in a URL or browser storage.
const form = document.querySelector('form')
form.onsubmit = async (event) => {
  event.preventDefault()
  const button = form.querySelector('button')
  const status = document.querySelector('[role=status]')
  button.disabled = true
  status.textContent = 'Opening secure checkout…'
  try {
    if (!window.Stripe) throw new Error()
    const response = await fetch(location.pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      redirect: 'error',
    })
    if (!response.ok) throw new Error()
    const { clientSecret, publishableKey } = await response.json()
    const checkout = await window.Stripe(publishableKey).createEmbeddedCheckoutPage({ clientSecret })
    checkout.mount('#checkout')
    form.hidden = true
    status.textContent = ''
  } catch {
    status.textContent =
      'Checkout could not open. If you submitted a payment already, contact Patrick before retrying.'
    button.disabled = false
  }
}
