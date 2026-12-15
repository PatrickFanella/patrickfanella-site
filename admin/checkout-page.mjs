import { html, money } from '../business/lib.mjs'

// A PDF reader or email scanner may follow a GET. Only a deliberate form submission opens Checkout.
export function checkoutPage(res, invoice, received = false, { embedded = false, sandbox = false } = {}) {
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://checkout.stripe.com; style-src 'unsafe-inline'; script-src 'self' https://js.stripe.com https://*.js.stripe.com; connect-src 'self' https://api.stripe.com https://*.stripe.com https://*.link.com; frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com https://checkout.stripe.com https://link.com https://*.link.com; img-src 'self' data: https://*.stripe.com",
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
          <meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />
          ${
            embedded && invoice
              ? html`<script defer src="https://js.stripe.com/endive/stripe.js"></script>
                  <script defer src="/admin/embedded.js"></script>`
              : ''
          }
          <title>${heading} · Patrick Fanella</title>
          <style>
            body {
              margin: 0;
              background: #10131e;
              color: #f4f0e8;
              font: 18px/1.5 system-ui;
              display: grid;
              place-items: center;
              min-height: 100svh;
            }
            main {
              width: min(85%, 28rem);
              padding-block: 2rem;
            }
            h1 {
              font-size: 1.5rem;
              overflow-wrap: anywhere;
            }
            strong {
              color: #ff9150;
              letter-spacing: 0.1em;
            }
            b {
              display: block;
              font-size: 2.4rem;
            }
            button {
              font: inherit;
              font-weight: 700;
              border: 0;
              background: #7ea4ff;
              color: #10131e;
              padding: 0.85rem 1rem;
              cursor: pointer;
              width: 100%;
            }
            p {
              color: #c2c5d0;
            }
          </style>
          <main>
            <strong>PATRICK FANELLA</strong>
            ${sandbox ? html`<p><strong>TEST MODE · No real payments</strong></p>` : ''}
            <h1>${heading}</h1>
            ${
              received
                ? html`<p>
                    Stripe will confirm the payment separately. Bank payments can take several business days.
                    Please don’t pay again while your payment is processing.
                  </p>`
                : invoice
                  ? html`<b>${money(invoice.balanceCents)} USD</b>
                      <p>
                        Check the invoice number and balance against your PDF. Continue to Stripe to pay by US
                        bank account or card.
                      </p>
                      <form method="post"><button>Continue to Stripe →</button></form>
                      <p role="status"></p>
                      <div id="checkout"></div>
                      <p>If you already paid by another method, contact Patrick before continuing.</p>`
                  : html`<p>
                      This link is invalid, the invoice is paid, or a payment is already processing. Please
                      contact Patrick if you need help.
                    </p>`
            }
          </main>
        </html>`,
    ),
  )
}
