import Stripe from 'stripe'
import { createHash } from 'node:crypto'
import { seal, open } from './payments.mjs'
import { createStripe, stripeEvents } from './stripe.mjs'

const version = 1,
  purpose = 'office-stripe-connection'
const invalid = (message) => {
  throw Object.assign(new Error(message), { status: 400 })
}

// Store Stripe credentials outside invoice settings. They never enter the settings read/reveal API.
export function stripeConnection(
  db,
  key,
  origin,
  makeClient = (apiKey) => new Stripe(apiKey, { timeout: 12000, maxNetworkRetries: 1 }),
) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS office_stripe_connection (id INTEGER PRIMARY KEY CHECK(id=1), ciphertext BLOB NOT NULL, nonce BLOB NOT NULL, tag BLOB NOT NULL)',
  )
  const row = db.prepare('SELECT * FROM office_stripe_connection').get()
  const load = (credentials) =>
    createStripe(db, { ...credentials, origin, client: makeClient(credentials.apiKey) })
  let saved,
    service,
    busy = false
  if (row && key) {
    try {
      saved = open(key, { ...row, version }, purpose)
      service = load(saved)
    } catch {
      console.error('Stripe configuration unavailable')
    }
  }
  return {
    get service() {
      return service
    },
    info() {
      return { connected: !!service, available: !!key && (!row || !!service) }
    },
    async connect(apiKey) {
      if (!this.info().available || busy)
        invalid('Stripe setup is unavailable. Check the office encryption key or retry shortly.')
      if (typeof apiKey !== 'string' || !/^rk_live_[A-Za-z0-9]{16,256}$/.test(apiKey))
        invalid('Use a live restricted Stripe key. Test and unrestricted keys are disabled here.')
      busy = true
      try {
        const client = makeClient(apiKey)
        await client.checkout.sessions.list({ limit: 1 })
        const url = origin + '/pay/webhook'
        let credentials
        if (saved) {
          const endpoint = await client.webhookEndpoints.retrieve(saved.endpoint)
          if (endpoint.url !== url || !endpoint.livemode || endpoint.status !== 'enabled')
            invalid('The existing webhook must be enabled on the same Stripe account.')
          credentials = { ...saved, apiKey }
        } else {
          const endpoint = await client.webhookEndpoints.create(
            {
              url,
              enabled_events: stripeEvents,
              api_version: Stripe.API_VERSION,
              description: 'Patrick Fanella invoice checkout',
            },
            {
              idempotencyKey: createHash('sha256')
                .update(url + apiKey)
                .digest('hex'),
            },
          )
          if (!endpoint.livemode || !endpoint.secret || endpoint.url !== url)
            invalid('Stripe did not confirm a live webhook.')
          credentials = { apiKey, webhookSecret: endpoint.secret, endpoint: endpoint.id }
        }
        const next = load(credentials)
        const { ciphertext, nonce, tag } = seal(key, version, credentials, purpose)
        db.prepare('INSERT OR REPLACE INTO office_stripe_connection VALUES(1,?,?,?)').run(
          ciphertext,
          nonce,
          tag,
        )
        saved = credentials
        service = next
        return this.info()
      } catch {
        invalid(
          'Could not connect. Check the live key, Checkout Sessions permissions and webhook access on the same account.',
        )
      } finally {
        busy = false
      }
    },
  }
}
