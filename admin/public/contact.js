const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  )

export async function renderContact(root, api, navigate) {
  let filter = 'new'
  let search = ''
  let offset = 0
  async function render() {
    const data = await api('contact.list', { status: filter || undefined, query: search, offset })
    root.innerHTML = `<section class="panel"><div class="row"><div><h2>Inquiries</h2><p class="muted">New inquiries stay here until you mark them replied or archive them.</p></div><div class="row"><label>Status <select data-filter><option value="new">New (${data.statuses.new || 0})</option><option value="replied">Replied (${data.statuses.replied || 0})</option><option value="archived">Archived (${data.statuses.archived || 0})</option><option value="">All</option></select></label><label>Search <input data-search value="${escape(search)}" placeholder="Name, company, or words" /></label></div></div><div class="inquiries">${data.inquiries.length ? data.inquiries.map((inquiry) => `<article class="inquiry" data-id="${inquiry.id}"><div class="row"><h3>${escape(inquiry.name)}</h3><span class="status">${escape(inquiry.status)}</span></div><p><a href="mailto:${encodeURIComponent(inquiry.email)}">${escape(inquiry.email)}</a>${inquiry.company ? ` · ${escape(inquiry.company)}` : ''}</p><p class="message">${escape(inquiry.message)}</p><p class="muted">${new Date(inquiry.created_at).toLocaleString()}</p><form class="row" data-update><input type="hidden" name="id" value="${inquiry.id}" /><label>Status <select name="status"><option value="new" ${inquiry.status === 'new' ? 'selected' : ''}>New</option><option value="replied" ${inquiry.status === 'replied' ? 'selected' : ''}>Replied</option><option value="archived" ${inquiry.status === 'archived' ? 'selected' : ''}>Archived</option></select></label><label>Reply note <input name="replyNote" value="${escape(inquiry.reply_note)}" /></label><button>Save</button><button type="button" class="secondary" data-proposal>Start a proposal</button><button type="button" class="secondary" data-client>Save as client</button></form></article>`).join('') : '<p>No inquiries found.</p>'}</div></section>`
    for (const [label, target] of [
      ['Newer', offset - 50],
      ['Older', data.nextOffset],
    ]) {
      if (target == null || target < 0) continue
      const button = document.createElement('button')
      button.textContent = label
      button.onclick = () => {
        offset = target
        render()
      }
      root.append(button)
    }
    root.querySelector('[data-filter]').value = filter
    root.querySelector('[data-filter]').addEventListener('change', (event) => {
      offset = 0
      filter = event.target.value
      render()
    })
    root.querySelector('[data-search]').addEventListener('change', (event) => {
      offset = 0
      search = event.target.value
      render()
    })
    root.querySelectorAll('[data-update]').forEach((form) =>
      form.addEventListener('submit', async (event) => {
        event.preventDefault()
        const values = Object.fromEntries(new FormData(form))
        await api('contact.update', values)
        await render()
      }),
    )
    root.querySelectorAll('[data-proposal], [data-client]').forEach((button) =>
      button.addEventListener('click', () => {
        const id = Number(button.closest('[data-id]').dataset.id)
        const { name, company, email } = data.inquiries.find((entry) => entry.id === id)
        navigate(button.hasAttribute('data-client') ? 'clients' : 'documents', {
          name: company || name,
          attention: company ? name : '',
          email,
        })
      }),
    )
  }
  await render()
}
