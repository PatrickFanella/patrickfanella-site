// Project administration stays in the private admin database.  The public site
// is deliberately built from a release snapshot, so a draft never alters a
// checked-in portfolio file or the public pages.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import sharp from 'sharp'
import { randomUUID } from 'node:crypto'
import { featuredSlugs, highlightedSlugs } from '../src/content/project-catalog.mjs'
import { join, isAbsolute, resolve } from 'node:path'
import { activateRelease, buildRelease } from './release.mjs'

const dataDirectory = () => {
  const directory = process.env.ADMIN_DATA
  if (!directory || !isAbsolute(directory)) throw new Error('ADMIN_DATA must be an absolute path')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return resolve(directory)
}

const now = () => new Date().toISOString()
const fail = (message, status = 422) => Object.assign(new Error(message), { status })
const projectFields = [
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
const jsonFields = ['stack', 'highlights', 'architecture', 'lessons']
let publishing = false
const text = (value) => (typeof value === 'string' ? value.trim() : '')
const list = (value) =>
  Array.isArray(value)
    ? value
        .filter((item) => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
    : []

function initialize(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS admin_projects (
    id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, project_json TEXT NOT NULL,
    position INTEGER NOT NULL, featured INTEGER NOT NULL DEFAULT 0, visible INTEGER NOT NULL DEFAULT 1,
    deleted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );`)
  db.exec('CREATE TABLE IF NOT EXISTS admin_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  if (!db.prepare("SELECT value FROM admin_meta WHERE key = 'projects-seeded'").get()) {
    const source = JSON.parse(
      readFileSync(new URL('../src/content/selected-projects.json', import.meta.url), 'utf8'),
    )
    const at = now()
    const insert = db.prepare(
      'INSERT INTO admin_projects (slug, project_json, position, featured, visible, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    )
    const featured = new Set(featuredSlugs)
    const order = [...featuredSlugs, ...highlightedSlugs, ...source.projects.map((p) => p.slug)]
    source.projects.sort((a, b) => order.indexOf(a.slug) - order.indexOf(b.slug))
    db.exec('BEGIN')
    try {
      source.projects.forEach((project, position) =>
        insert.run(project.slug, JSON.stringify(project), position, featured.has(project.slug) ? 1 : 0, at, at),
      )
      db.prepare("INSERT INTO admin_meta (key, value) VALUES ('projects-seeded', ?)").run(at)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}

function rows(db) {
  initialize(db)
  return db
    .prepare(
      'SELECT id, project_json, position, featured, visible, deleted, created_at, updated_at FROM admin_projects ORDER BY deleted, position, id',
    )
    .all()
    .map((row) => ({
      ...JSON.parse(row.project_json),
      id: row.id,
      position: row.position,
      featured: Boolean(row.featured),
      visible: Boolean(row.visible),
      deleted: Boolean(row.deleted),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
}

function normalize(input, existing = {}) {
  const slug = text(input.slug ?? existing.slug)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
  if (!slug) throw fail('A project slug is required')
  if (!text(input.title ?? existing.title)) throw fail('A project title is required')
  const project = { ...existing, slug, year: Number(input.year ?? existing.year ?? new Date().getFullYear()) }
  for (const field of projectFields) project[field] = text(input[field] ?? existing[field])
  for (const field of jsonFields) project[field] = list(input[field] ?? existing[field])
  // Media can be sent as objects by the editor. It remains a bounded, public-safe
  // subset and is kept separate from arbitrary uploaded file metadata.
  const rawMedia = Array.isArray(input.media) ? input.media : Array.isArray(existing.media) ? existing.media : []
  project.media = rawMedia
    .filter((item) => item && typeof item === 'object' && text(item.src))
    .map((item) => ({
      src: safeAsset(item.src),
      alt: text(item.alt),
      caption: text(item.caption),
      ...(text(item.srcSet) && { srcSet: safeAsset(item.srcSet) }),
    }))
  for (const field of ['repoUrl', 'liveUrl']) if (project[field]) project[field] = safeUrl(project[field])
  for (const field of ['thumbnailUrl']) if (project[field]) project[field] = safeAsset(project[field])
  return project
}

function safeUrl(value) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.toString()
  } catch {
    /* report below */
  }
  throw fail('Links must use an http or https URL')
}
function safeAsset(value) {
  const asset = text(value)
  if (asset.startsWith('/') && !asset.startsWith('//') && !asset.includes('..')) return asset
  throw fail('Image paths must begin with a single slash')
}

function result(value, status = 200) {
  return { status, ...value }
}

/**
 * Handle project actions. The caller is responsible for authenticated routing.
 * DatabaseSync accepts the values used here through positional parameters.
 */
export async function projects(db, action, input = {}) {
  initialize(db)
  if (action === 'projects.list') return result({ projects: rows(db) })
  if (action === 'projects.create') {
    const project = normalize(input)
    const at = now()
    const position = rows(db).length
    let inserted
    try {
      inserted = db
        .prepare(
          'INSERT INTO admin_projects (slug, project_json, position, featured, visible, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          project.slug,
          JSON.stringify(project),
          position,
          input.featured ? 1 : 0,
          input.visible === false ? 0 : 1,
          at,
          at,
        )
    } catch (error) {
      if (/unique/i.test(error.message)) throw fail('That project slug is already in use', 409)
      throw error
    }
    return result(
      {
        project: {
          ...project,
          id: Number(inserted.lastInsertRowid),
          position,
          featured: Boolean(input.featured),
          visible: input.visible !== false,
          createdAt: at,
          updatedAt: at,
        },
      },
      201,
    )
  }
  if (action === 'projects.publish') return publish(db)
  if (action === 'projects.image') {
    if (!/^\/admin-media\/[0-9a-f-]{36}\.webp$/.test(input.path)) throw fail('Invalid image path.')
    const bytes = readFileSync(join(dataDirectory(), 'uploads', input.path.slice(13)))
    return new Response(bytes, { headers: { 'Content-Type': 'image/webp' } })
  }
  if (action === 'projects.upload') {
    const file = input.file
    if (typeof file?.data !== 'string') throw fail('Choose an image.')
    const bytes = Buffer.from(file.data, 'base64')
    if (!bytes.length || bytes.length > 12 * 1024 * 1024) throw fail('Choose an image under 12 MB.')
    const folder = join(dataDirectory(), 'uploads')
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const name = randomUUID() + '.webp'
    const image = sharp(bytes, { limitInputPixels: 32000000 })
    try {
      const metadata = await image.metadata()
      if (!['png', 'jpeg', 'webp', 'heif'].includes(metadata.format)) throw fail('Invalid image')
      await image
        .rotate()
        .resize({ width: 2000, withoutEnlargement: true })
        .webp({ quality: 90 })
        .toFile(join(folder, name))
    } catch {
      throw fail('Use a PNG, JPEG, WebP or AVIF image under 32 megapixels.')
    }
    return { file: { name, url: '/admin-media/' + name } }
  }
  if (action === 'projects.reorder') {
    const ids = Array.isArray(input.ids) ? input.ids.map(Number) : []
    const current = rows(db)
    if (
      ids.length !== current.length ||
      new Set(ids).size !== ids.length ||
      ids.some((item) => !current.some((project) => project.id === item))
    )
      throw fail('The project order must include every project once')
    const setPosition = db.prepare('UPDATE admin_projects SET position = ?, updated_at = ? WHERE id = ?')
    const at = now()
    db.exec('BEGIN')
    try {
      ids.forEach((projectId, position) => setPosition.run(position, at, projectId))
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return result({ projects: rows(db) })
  }
  const id = Number(input.id)
  if (!Number.isInteger(id) || id < 1) throw fail('A project id is required', 400)
  const row = db.prepare('SELECT * FROM admin_projects WHERE id = ?').get(id)
  if (!row) throw fail('Project not found', 404)
  if (action === 'projects.update') {
    const project = normalize(input, JSON.parse(row.project_json))
    const at = now()
    if (db.prepare('SELECT id FROM admin_projects WHERE slug=? AND id!=?').get(project.slug, id))
      throw fail('That project slug is already in use', 409)
    db.prepare(
      'UPDATE admin_projects SET slug = ?, project_json = ?, featured = ?, visible = ?, updated_at = ? WHERE id = ?',
    ).run(
      project.slug,
      JSON.stringify(project),
      input.featured === undefined ? row.featured : Number(Boolean(input.featured)),
      input.visible === undefined ? row.visible : Number(Boolean(input.visible)),
      at,
      id,
    )
    return result({ project: rows(db).find((project) => project.id === id) })
  }
  if (action === 'projects.remove') {
    db.prepare('UPDATE admin_projects SET deleted = 1, updated_at = ? WHERE id = ?').run(now(), id)
    return result({ removed: id })
  }
  if (action === 'projects.restore') {
    db.prepare('UPDATE admin_projects SET deleted = 0, updated_at = ? WHERE id = ?').run(now(), id)
    return result({ project: rows(db).find((project) => project.id === id) })
  }
  throw fail(`Unknown project action: ${action}`, 400)
}

/** Make an atomic, immutable release snapshot for the deployment service. */
export async function publish(db) {
  if (publishing) throw fail('A project release is already being built. Try again in a moment.', 409)
  publishing = true
  try {
    const directory = dataDirectory()
    const all = rows(db)
    const visible = all.filter((project) => project.visible && !project.deleted)
    if (!visible.length) throw fail('Publish requires at least one visible project')
    const featured = visible.filter((project) => project.featured)
    if (featured.length !== 4) throw fail('Choose four visible featured projects before publishing')
    if (featured.some((p) => !p.tagline)) throw fail('Add a tagline to each featured project before publishing.')
    const releaseId = now().replace(/[:.]/g, '-')
    const releases = join(directory, 'releases')
    const stage = join(releases, `.${releaseId}.tmp`)
    const destination = join(releases, releaseId)
    mkdirSync(releases, { recursive: true, mode: 0o700 })
    rmSync(stage, { recursive: true, force: true })
    mkdirSync(stage, { mode: 0o700 })
    const release = {
      version: 1,
      publishedAt: now(),
      projects: visible.map(
        ({
          id: _id,
          position: _position,
          featured: _featured,
          visible: _visible,
          deleted: _deleted,
          createdAt: _createdAt,
          updatedAt: _updatedAt,
          ...project
        }) => project,
      ),
      featured: featured.map((project) => project.slug),
      highlighted: visible
        .filter((project) => !project.featured)
        .slice(0, 4)
        .map((project) => project.slug),
    }
    writeFileSync(join(stage, 'projects.json'), `${JSON.stringify(release, null, 2)}\n`, { mode: 0o600 })
    try {
      await buildRelease(stage, releaseId)
    } catch (error) {
      rmSync(stage, { recursive: true, force: true })
      console.error('Project build failed', error.code)
      throw fail(
        'The project build failed. The live release is unchanged. Check project images, links and required fields.',
      )
    }
    renameSync(stage, destination)
    await activateRelease(destination, releaseId)
    return result({ releaseId, publishedAt: release.publishedAt, projects: visible.length, path: destination })
  } finally {
    publishing = false
  }
}
