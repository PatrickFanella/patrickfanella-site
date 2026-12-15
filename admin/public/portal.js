import { requestVerification } from './payments.js'
const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  )

export async function renderPortal(root, api) {
  const { clients } = await api('portal.list')
  root.innerHTML = `<section class="panel"><h1>Client portal</h1><p class="muted">Create a private, revocable link to a client’s sent and paid invoices. Full bank and wire details are never available through the portal.</p><label>Client <select><option value="">Choose a client</option>${clients.map((c) => `<option value="${c.id}">${escape(c.name)}</option>`).join('')}</select></label><div class="portal-detail"></div></section>`
  const select = root.querySelector('select')
  const detail = root.querySelector('.portal-detail')
  async function show() {
    if (!select.value) return (detail.innerHTML = '')
    detail.replaceChildren()
    const clientId = Number(select.value)
    const data = await api('portal.get', { clientId })
    if (Number(select.value) !== clientId) return
    const p = data.portal
    detail.innerHTML = `<h2>${escape(data.client.name)}</h2><p>${p.enabled ? `Active private link: <a href="${escape(p.url)}" target="_blank" rel="noreferrer">Open portal</a>` : 'No active portal link.'}</p><form data-create><label>Expires in days<input name="expiresDays" value="30" inputmode="numeric" required /></label><button>${p.enabled ? 'Replace portal link' : 'Create portal link'}</button></form>${p.enabled ? `<p><button class="secondary" data-revoke>Revoke this portal link</button></p><form data-reminders><label><input type="checkbox" name="enabled" ${p.reminders ? 'checked' : ''}/> Send overdue payment reminders</label><label>Days between reminders<input name="reminderDays" value="${p.reminderDays}" inputmode="numeric" required /></label><button type="button" data-preview>Preview reminder</button><button type="submit" disabled>Save reminder setting</button><output></output></form>` : ''}<h3>Available invoices</h3>${data.invoices.length ? `<ul>${data.invoices.map((i) => `<li>${escape(i.number)} · ${escape(i.status)} · ${(i.remainingCents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })}</li>`).join('')}</ul>` : '<p>None.</p>'}`

    detail.querySelector('[data-create]')?.addEventListener('submit', async (event) => {
      event.preventDefault()
      const expiresDays = new FormData(event.currentTarget).get('expiresDays')
      const verify = await requestVerification({ title: 'Create private link for ' + data.client.name + '?' })
      if (!verify) return
      await api('portal.create', { ...verify, clientId, expiresDays })
      show()
    })
    detail.querySelector('[data-revoke]')?.addEventListener('click', async () => {
      const verify = await requestVerification({ title: 'Revoke portal for ' + data.client.name + '?' })
      if (!verify) return
      await api('portal.revoke', { ...verify, clientId })
      show()
    })
    const reminders = detail.querySelector('[data-reminders]')
    reminders?.querySelector('[data-preview]').addEventListener('click', async () => {
      const preview = await api('portal.reminders.preview', { clientId })
      reminders.querySelector('output').textContent = preview.preview.text
      reminders.querySelector('button[type=submit]').disabled = false
    })
    reminders?.addEventListener('submit', async (event) => {
      event.preventDefault()
      const values = new FormData(event.currentTarget)
      const verify = await requestVerification({
        title: 'Update reminders for ' + data.client.name + '?',
        message: values.get('enabled')
          ? 'Send overdue reminders to ' +
            data.client.email +
            ' every ' +
            values.get('reminderDays') +
            ' days.'
          : 'Stop overdue reminders.',
      })
      if (!verify) return
      await api('portal.reminders.save', {
        ...verify,
        clientId,
        enabled: values.get('enabled') === 'on',
        reminderDays: Number(values.get('reminderDays')),
        previewed: true,
      })
      show()
    })
  }
  select.addEventListener('change', show)
}
