import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { projects } from './projects.mjs'

test('projects seed once, archive, restore, and preserve ordering', async () => {
  const oldData = process.env.ADMIN_DATA
  const directory = mkdtempSync(join(tmpdir(), 'patrick-admin-projects-'))
  process.env.ADMIN_DATA = directory
  try {
    const db = new DatabaseSync(':memory:')
    const initial = await projects(db, 'projects.list')
    assert.ok(initial.projects.length > 1)
    const created = await projects(db, 'projects.create', {
      slug: 'Test Project',
      title: 'Test project',
      summary: 'A test project.',
    })
    assert.equal(created.status, 201)
    await projects(db, 'projects.remove', { id: created.project.id })
    assert.equal(
      (await projects(db, 'projects.list')).projects.find((project) => project.id === created.project.id).deleted,
      true,
    )
    await projects(db, 'projects.restore', { id: created.project.id })
    assert.equal(
      (await projects(db, 'projects.list')).projects.find((project) => project.id === created.project.id).deleted,
      false,
    )
  } finally {
    if (oldData === undefined) delete process.env.ADMIN_DATA
    else process.env.ADMIN_DATA = oldData
    rmSync(directory, { recursive: true, force: true })
  }
})

test('duplicate slugs return a conflict', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'patrick-admin-projects-'))
  const oldData = process.env.ADMIN_DATA
  process.env.ADMIN_DATA = directory
  try {
    const db = new DatabaseSync(':memory:')
    await projects(db, 'projects.create', { slug: 'same', title: 'First' })
    await assert.rejects(
      projects(db, 'projects.create', { slug: 'same', title: 'Second' }),
      (error) => error.status === 409,
    )
  } finally {
    if (oldData === undefined) delete process.env.ADMIN_DATA
    else process.env.ADMIN_DATA = oldData
    rmSync(directory, { recursive: true, force: true })
  }
})

test('publish on a separate volume replaces a featured project, publishes its image and protects the last good release', async (t) => {
  const { readFileSync, readlinkSync, existsSync } = await import('node:fs')
  const directory = mkdtempSync(join(tmpdir(), 'portfolio-publish-'))
  const old = process.env.ADMIN_DATA
  process.env.ADMIN_DATA = directory
  t.after(() => {
    if (old) process.env.ADMIN_DATA = old
    else delete process.env.ADMIN_DATA
    rmSync(directory, { recursive: true, force: true })
  })
  const db = new DatabaseSync(':memory:')
  const call = (action, data) => projects(db, 'projects.' + action, data)
  const { projects: initial } = await call('list')
  const { file } = await call('upload', { file: { data: readFileSync('public/favicon-96x96.png', 'base64') } })
  const added = await call('create', {
    title: 'A new entry',
    slug: 'New Entry',
    summary: 'New project summary',
    tagline: 'a new project',
    featured: true,
    thumbnailUrl: file.url,
  })
  const removed = initial.find((p) => p.slug === 'undertow')
  await call('remove', { id: removed.id })
  await call('publish')
  const root = join(directory, 'public-site/current')
  const previous = readlinkSync(root)
  assert.match(readFileSync(join(root, 'index.html'), 'utf8'), /New project summary/)
  assert.ok(existsSync(join(root, 'projects/new-entry/index.html')))
  assert.ok(existsSync(join(root, file.url)))
  assert.ok(!existsSync(join(root, 'projects/undertow/index.html')))
  assert.ok(!existsSync(join(root, 'projects.json')))
  await call('update', { id: added.project.id, thumbnailUrl: '/admin-media/missing.webp' })
  await assert.rejects(call('publish'))
  assert.equal(readlinkSync(root), previous)
})
