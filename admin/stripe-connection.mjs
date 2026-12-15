import Stripe from 'stripe'
import { randomUUID } from 'node:crypto'
import { seal, open } from './payments.mjs'
import { createStripe, stripeEvents } from './stripe.mjs'

const version = 1
function invalid(message) {
  throw Object.assign(new Error(message), { status: 400 })
}

// Each environment has its own SQLite file, signing secret, URL and authenticated encryption context.
export function stripeConnection(
  db,
  key,
  origin,
  makeClient = (apiKey) => new Stripe(apiKey, { timeout: 12000, maxNetworkRetries: 1 }),
  sandbox = false,
) {
  const mode = sandbox ? 'test' : 'live'
  const purpose = sandbox ? 'office-stripe-sandbox' : 'office-stripe-connection'
  const url = origin + (sandbox ? '/pay/test/webhook' : '/pay/webhook')
  db.exec(
    'CREATE TABLE IF NOT EXISTS office_stripe_connection (id INTEGER PRIMARY KEY CHECK(id=1),ciphertext BLOB NOT NULL,nonce BLOB NOT NULL,tag BLOB NOT NULL)',
  )
  db.exec(
    'CREATE TABLE IF NOT EXISTS office_stripe_account (id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL)',
  )
  let row = db.prepare('SELECT * FROM office_stripe_connection').get()
  let saved,
    service,
    busy = false
  const load = (credentials) =>
    createStripe(db, { ...credentials, origin, sandbox, client: makeClient(credentials.apiKey) })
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
    settings() {
      return { ...this.info(), embedded: !!saved?.publishableKey, syncClients: !!saved?.syncClients, sandbox }
    },
    async health() {
      if (!service) invalid('Connect Stripe first.')
      const client = service.client
      const [endpoint, account, balance, methods] = await Promise.allSettled(
        [
          client.webhookEndpoints.retrieve(saved.endpoint),
          client.accounts.retrieve(null),
          client.balance.retrieve(),
          client.paymentMethodConfigurations.list({ limit: 10 }),
        ].map((work) => Promise.resolve(work)),
      )
      const current = account.value,
        config = methods.value?.data.find((x) => x.is_default)
      const usd = (rows) => rows?.find((x) => x.currency === 'usd')?.amount ?? 0
      return {
        webhook:
          endpoint.value?.url === url &&
          endpoint.value?.status === 'enabled' &&
          stripeEvents.every((e) => endpoint.value.enabled_events?.includes(e)),
        name: current?.business_profile?.name || current?.settings?.dashboard?.display_name,
        charges: current?.charges_enabled,
        payouts: current?.payouts_enabled,
        availableCents: balance.value ? usd(balance.value.available) : null,
        pendingCents: balance.value ? usd(balance.value.pending) : null,
        card: config?.card?.available,
        ach: config?.us_bank_account?.available,
        link: config?.link?.available,
        lastWebhook: service.lastWebhook(),
      }
    },
    async disconnect() {
      if (!service || busy) invalid('Stripe is unavailable.')
      if (service.hasPending()) invalid('Resolve open payments and active retainers before disconnecting.')
      busy = true
      try {
        await service.client.webhookEndpoints.del(saved.endpoint)
        db.exec('DELETE FROM office_stripe_connection')
        saved = service = row = undefined
        return this.info()
      } catch {
        invalid('Unable to remove the webhook. Check endpoint permissions before disconnecting.')
      } finally {
        busy = false
      }
    },
    async connect(apiKey, { publishableKey = '', syncClients = false } = {}) {
      if (!this.info().available || busy)
        invalid('Stripe setup is unavailable. Check the office encryption key or retry shortly.')
      if (typeof apiKey !== 'string' || !new RegExp('^rk_' + mode + '_[A-Za-z0-9]{16,256}$').test(apiKey))
        invalid('Use a restricted ' + mode + ' key for this environment.')
      if (
        publishableKey &&
        (typeof publishableKey !== 'string' ||
          !new RegExp('^pk_' + mode + '_[A-Za-z0-9]{16,256}$').test(publishableKey))
      )
        invalid('Use a matching publishable key or leave it blank for hosted Checkout.')
      if (
        service?.hasPending() &&
        (publishableKey !== saved.publishableKey || !!syncClients !== !!saved.syncClients)
      )
        invalid('Resolve active payments before changing checkout settings.')
      busy = true
      try {
        const client = makeClient(apiKey)
        await client.checkout.sessions.list({ limit: 1 })
        const pinned = db.prepare('SELECT account FROM office_stripe_account').get()
        const identity = await client.accounts?.retrieve(null).catch(() => null)
        if (pinned && identity?.id !== pinned.account) invalid('Account mismatch.')
        if (syncClients) await client.customers.list({ limit: 1 })
        let credentials
        if (saved) {
          const endpoint = await client.webhookEndpoints.retrieve(saved.endpoint)
          if (endpoint.url !== url || endpoint.livemode === sandbox || endpoint.status !== 'enabled')
            invalid('Check the existing endpoint.')
          if (endpoint.enabled_events && stripeEvents.some((e) => !endpoint.enabled_events.includes(e)))
            await client.webhookEndpoints.update(saved.endpoint, { enabled_events: stripeEvents })
          credentials = { ...saved, apiKey }
        } else {
          const endpoint = await client.webhookEndpoints.create(
            {
              url,
              enabled_events: stripeEvents,
              api_version: Stripe.API_VERSION,
              description: 'Patrick Fanella ' + mode + ' checkout',
            },
            { idempotencyKey: randomUUID() },
          )
          if (endpoint.livemode !== !sandbox || !endpoint.secret || endpoint.url !== url)
            invalid('Invalid endpoint.')
          credentials = { apiKey, webhookSecret: endpoint.secret, endpoint: endpoint.id }
        }
        Object.assign(credentials, { publishableKey, syncClients: syncClients === true })
        const next = load(credentials)
        const { ciphertext, nonce, tag } = seal(key, version, credentials, purpose)
        db.prepare('INSERT OR REPLACE INTO office_stripe_connection VALUES(1,?,?,?)').run(
          ciphertext,
          nonce,
          tag,
        )
        if (identity?.id)
          db.prepare('INSERT OR IGNORE INTO office_stripe_account VALUES(1,?)').run(identity.id)
        saved = credentials
        service = next
        return this.info()
      } catch {
        invalid(
          'Could not connect. Check the key, environment, Checkout Sessions, customer and webhook access on the same account.',
        )
      } finally {
        busy = false
      }
    },
  }
}
