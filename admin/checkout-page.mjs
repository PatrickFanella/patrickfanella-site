import { html, money } from '../business/lib.mjs'

// A PDF reader or email scanner may follow a GET. Only a deliberate form submission opens Checkout.
export function checkoutPage(res, invoice, received = false, { embedded = false, sandbox = false } = {}) {
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://checkout.stripe.com; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'self' https://js.stripe.com https://*.js.stripe.com; connect-src 'self' https://api.stripe.com https://*.stripe.com https://*.link.com; frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com https://checkout.stripe.com https://link.com https://*.link.com; img-src 'self' data: https://*.stripe.com",
  )
  res.writeHead(invoice || received ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' })
  const heading = received
    ? 'Checkout submitted'
    : invoice
      ? 'Invoice ' + invoice.number
      : 'Checkout unavailable'
  res.end(
    String(
      html`<!doctype html>
        <html lang="en">
          <meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><meta
            name="theme-color"
            content="#10131e"
          />
          <link rel="stylesheet" href="/admin/payment.css" />
          ${
            embedded && invoice
              ? html`<script defer src="https://js.stripe.com/endive/stripe.js"></script>
                  <script defer src="/admin/embedded.js"></script>`
              : ''
          }
          <title>${heading} · Patrick Fanella</title>
          <main class="payment-page">
            <div class="payment-shell">
              <header class="payment-brand">
                <img src="/admin/brand-icon.png" width="48" height="48" alt="Patrick Fanella" />
                <div>
                  <p class="eyebrow">PATRICK FANELLA</p>
                  <p class="brand-subtitle">Independent software engineering</p>
                </div>
              </header>
              ${sandbox ? html`<p class="mode-notice">TEST MODE · No real payments</p>` : ''}
              <section class="payment-card" aria-labelledby="payment-heading">
                <p class="eyebrow">Secure payment</p>
                <h1 id="payment-heading">${heading}</h1>
                ${
                  received
                    ? html`<div class="success-mark" aria-hidden="true">✓</div>
                        <p class="lead">Thank you. Stripe will confirm the payment separately.</p>
                        <p>
                          Bank payments can take several business days. Please don’t pay again while your
                          payment is processing.
                        </p>`
                    : invoice
                      ? html`<p class="invoice-label">Amount due</p>
                          <p class="amount">${money(invoice.balanceCents)} <small>USD</small></p>
                          <p class="lead">
                            Check the invoice number and balance against your PDF. For larger invoices, a US
                            bank account is usually the lowest-cost option. Card payment is also available.
                          </p>
                          <form method="post"><button>Continue to Stripe →</button></form>
                          <p role="status"></p>
                          <div id="checkout"></div>
                          <p class="help">
                            If you already paid by another method, contact Patrick before continuing.
                          </p>`
                      : html`<p class="lead">
                          This link is invalid, the invoice is paid, or a payment is already processing.
                          Please contact Patrick if you need help.
                        </p>`
                }
              </section>
              <p class="payment-footer">Payments are securely processed by Stripe.</p>
            </div>
          </main>
        </html>`,
    ),
  )
}
