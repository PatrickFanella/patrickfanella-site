const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
  )
const projectFields = [
  'slug',
  'title',
  'tagline',
  'summary',
  'description',
  'problem',
  'role',
  'periodLabel',
  'deliveryStatus',
  'repoUrl',
  'liveUrl',
  'thumbnailUrl',
  'thumbnailAlt',
  'brandBackground',
]

function form(project = {}) {
  return `<form class="panel project-form"><h2>${project.id ? 'Edit project' : 'Add project'}</h2><div class="grid">${projectFields.map((field) => `<label>${escape(field.replace(/([A-Z])/g, ' $1').replace(/^./, (letter) => letter.toUpperCase()))}<input name="${field}" value="${escape(project[field])}" ${['slug', 'title', 'summary'].includes(field) ? 'required' : ''}></label>`).join('')}<label>Upload thumbnail<input type="file" accept="image/jpeg,image/png,image/webp,image/avif" data-upload></label><label>Year<input type="number" name="year" value="${escape(project.year || new Date().getFullYear())}"></label><label><input type="checkbox" name="featured" ${project.featured ? 'checked' : ''}> Feature on home</label><label><input type="checkbox" name="visible" ${project.visible !== false ? 'checked' : ''}> Visible after publish</label>${['stack', 'highlights', 'architecture', 'lessons'].map((field) => `<label>${field}<textarea name="${field}" placeholder="One item per line">${escape((project[field] || []).join('\n'))}</textarea></label>`).join('')}</div><p class="row"><button>Save project</button>${project.id ? '<button class="secondary" type="button" data-remove>Remove</button>' : ''}<button class="secondary" type="button" data-cancel>Cancel</button></p></form>`
}

export async function renderProjects(root, api) {
  let items = []
  const refresh = async () => {
    const response = await api('projects.list')
    items = response.projects
    draw()
  }
  const draw = () => {
    root.innerHTML = `<div class="row"><h1>Projects</h1><button data-add>Add project</button><button class="secondary" data-publish>Publish visible projects</button></div><p>Save changes as drafts. Publishing rebuilds the public site with all visible projects.</p><p role="status" data-status></p><div data-editor></div><div class="panel"><ol>${items.map((project) => `<li class="row"><span><strong>${escape(project.title)}</strong> <code>/${escape(project.slug)}</code> ${project.deleted ? 'Removed' : project.featured ? 'Featured' : ''} ${project.visible ? '' : 'Hidden'}</span><span><button class="secondary" data-edit="${project.id}">${project.deleted ? 'Restore' : 'Edit'}</button><button class="secondary" data-up="${project.id}">Up</button><button class="secondary" data-down="${project.id}">Down</button></span></li>`).join('')}</ol></div>`
    root.querySelector('[data-add]').onclick = () => edit({})
    root.querySelector('[data-publish]').onclick = async (event) => {
      const button = event.currentTarget
      if (!confirm('Publish all saved project changes to the public site?')) return
      button.disabled = true
      status('Building and checking project pages…')
      try {
        const response = await api('projects.publish')
        status(`Published ${response.projects} projects in release ${response.releaseId}.`)
      } catch (error) {
        status(error.message)
      } finally {
        button.disabled = false
      }
    }
    root
      .querySelectorAll('[data-edit]')
      .forEach(
        (button) => (button.onclick = () => edit(items.find((item) => item.id === Number(button.dataset.edit)))),
      )
    root.querySelectorAll('[data-up],[data-down]').forEach(
      (button) =>
        (button.onclick = async () => {
          const index = items.findIndex((item) => item.id === Number(button.dataset.up || button.dataset.down))
          const other = index + (button.dataset.up ? -1 : 1)
          if (other < 0 || other >= items.length) return
          ;[items[index], items[other]] = [items[other], items[index]]
          await api('projects.reorder', { ids: items.map((item) => item.id) })
          await refresh()
        }),
    )
  }
  const status = (message) => {
    const node = root.querySelector('[data-status]')
    if (node) node.textContent = message
  }
  const edit = (project) => {
    const host = root.querySelector('[data-editor]')
    if (project.deleted) {
      host.innerHTML = `<div class="panel"><p>${escape(project.title)} is removed from future releases.</p><button data-restore>Restore project</button></div>`
      host.querySelector('[data-restore]').onclick = async () => {
        await api('projects.restore', { id: project.id })
        await refresh()
      }
      host.scrollIntoView()
      return
    }
    host.innerHTML = form(project) + '<article class="panel" data-preview aria-live="polite"></article>'
    const node = host.querySelector('form')
    host.scrollIntoView({ block: 'start' })
    let localImage
    const upload = node.querySelector('[data-upload]')
    upload.onchange = async () => {
      const file = upload.files[0]
      if (!file) return
      if (file.size > 12 * 1024 * 1024) return status('Choose an image under 12 MB.')
      const submit = node.querySelector('button')
      submit.disabled = true
      try {
        const data = await new Promise((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(reader.result)
          reader.onerror = reject
          reader.readAsDataURL(file)
        })
        const result = await api('projects.upload', { file: { name: file.name, data: data.split(',')[1] } })
        node.thumbnailUrl.value = result.file.url
        localImage = data
        preview()
      } finally {
        submit.disabled = false
      }
    }
    const preview = () => {
      const title = node.elements.title.value || 'Untitled project'
      const summary = node.summary.value || 'Project summary will appear here.'
      const image = localImage || (node.thumbnailUrl.value.startsWith('/assets/') ? node.thumbnailUrl.value : '')
      host.querySelector('[data-preview]').innerHTML =
        `<h2>${escape(title)}</h2>${image ? `<img src="${escape(image)}" alt="${escape(node.thumbnailAlt.value)}">` : ''}<p>${escape(summary)}</p><p><code>/projects/${escape(node.slug.value || 'project')}/</code></p>`
    }
    if (project.thumbnailUrl?.startsWith('/admin-media/')) {
      api('projects.image', { path: project.thumbnailUrl }).then((blob) => {
        if (!node.isConnected || localImage || node.thumbnailUrl.value !== project.thumbnailUrl) return
        const reader = new FileReader()
        reader.onload = () => {
          localImage = reader.result
          preview()
        }
        reader.readAsDataURL(blob)
      })
    }
    node.thumbnailUrl.oninput = () => {
      localImage = undefined
    }
    node.addEventListener('input', preview)
    preview()
    node.onsubmit = async (event) => {
      event.preventDefault()
      const values = Object.fromEntries(new FormData(node))
      ;['stack', 'highlights', 'architecture', 'lessons'].forEach(
        (field) =>
          (values[field] = String(values[field])
            .split('\n')
            .map((item) => item.trim())
            .filter(Boolean)),
      )
      values.featured = node.featured.checked
      values.visible = node.visible.checked
      try {
        await api(project.id ? 'projects.update' : 'projects.create', {
          ...values,
          ...(project.id && { id: project.id }),
        })
        await refresh()
      } catch (error) {
        status(error.message)
      }
    }
    node.querySelector('[data-cancel]').onclick = () => {
      host.innerHTML = ''
    }
    const remove = node.querySelector('[data-remove]')
    if (remove)
      remove.onclick = async () => {
        if (!confirm(`Remove ${project.title}?`)) return
        await api('projects.remove', { id: project.id })
        await refresh()
      }
  }
  await refresh()
}
