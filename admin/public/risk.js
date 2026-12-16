import { renderRiskClients } from './risk-clients.js'
import { requestVerification } from './payments.js'
const dollars = (cents) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100)
function append(parent, tag, text, cls = '') {
  const el = document.createElement(tag)
  el.className = cls
  el.textContent = text
  parent.append(el)
  return el
}
export async function renderRisk(root, api) {
  const state = await api('risk.summary')
  root.innerHTML = `<h1>Fraud &amp; risk</h1>
 <section class="panel"><div class="row"><strong>Live payments</strong><button class="secondary">Refresh</button><a href="https://dashboard.stripe.com/radar/rules" target="_blank" rel="noreferrer">Stripe Radar ↗</a></div>
 <div class="risk-metrics"></div><p class="muted">Activity since monitoring started. Review flags do not stop settlement. Check Stripe before releasing work or issuing a refund.</p></section>
 <section class="panel"><h2>Needs review</h2><div id="review-list"></div>
 <details><summary>Recent activity</summary><div id="activity"></div></details></section>
 <section id="risk-clients"></section>`
  root.querySelector('button').onclick = () => renderRisk(root, api)
  const metrics = root.querySelector('.risk-metrics')
  for (const [label, value] of [
    ['Open reviews', state.open],
    ['Flagged successful payments', dollars(state.amount)],
    ['Open disputes', state.disputes],
    ['Processing', state.processing],
    ['Blocked', state.blocked],
    ['Failed attempts', state.failed],
    ['Queued alerts', state.pending],
  ]) {
    const tile = append(metrics, 'div', '')
    append(tile, 'strong', value)
    append(tile, 'span', label)
  }
  const queue = root.querySelector('#review-list')
  if (!state.open) append(queue, 'p', 'No open reviews.')
  for (const r of state.items) {
    const open = r.review && !r.resolved
    const item = append(open ? queue : root.querySelector('#activity'), 'article', '', 'risk-event')
    append(
      item,
      'strong',
      [r.kind, r.number ? 'Invoice ' + r.number : '', r.amount ? dollars(r.amount) : '']
        .filter(Boolean)
        .join(' · '),
    )
    append(item, 'p', r.detail)
    append(item, 'small', new Date(r.created).toLocaleString() + ' · ' + r.reference, 'muted')
    if (r.resolved)
      append(item, 'p', 'Reviewed ' + new Date(r.resolved).toLocaleString() + ' — ' + r.resolution)
    if (!open) continue
    if (r.pause_until > Date.now())
      append(item, 'p', 'Checkout paused until ' + new Date(r.pause_until).toLocaleTimeString())
    const form = append(item, 'form', '')
    const note = append(append(form, 'label', 'Decision and verification steps'), 'input', '')
    note.required = true
    note.maxLength = 500
    append(form, 'button', 'Resolve review', 'secondary')
    form.onsubmit = async (e) => {
      e.preventDefault()
      const credentials = await requestVerification({
        title: 'Resolve this review',
        message:
          'This clears the local flag and any associated pause. Stripe disputes and refunds are handled separately.',
      })
      if (!credentials) return
      await api('risk.resolve', { id: r.id, note: note.value, ...credentials })
      await renderRisk(root, api)
    }
  }
  await renderRiskClients(root.querySelector('#risk-clients'), api)
}
