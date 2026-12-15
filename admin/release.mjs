import { execFile } from 'node:child_process'
import {
  access,
  link,
  readdir,
  cp,
  mkdtemp,
  rm,
  copyFile,
  mkdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

export async function buildRelease(stage, releaseId) {
  const snapshot = join(stage, 'projects.json')
  const output = join(stage, 'dist')
  const { projects } = JSON.parse(await readFile(snapshot, 'utf8'))
  // Build with a minimal environment. Mail and authentication settings are private.
  const { PATH, HOME, ADMIN_REVISION } = process.env
  const local = await mkdtemp(join(process.cwd(), '.office-build-'))
  try {
    await promisify(execFile)(process.execPath, ['node_modules/astro/bin/astro.mjs', 'build', '--outDir', local], {
      timeout: 120000,
      env: { PATH, HOME, PROJECT_SNAPSHOT: snapshot, ASTRO_TELEMETRY_DISABLED: '1' },
    })
    await cp(local, output, { recursive: true })
  } finally {
    await rm(local, { recursive: true, force: true })
  }
  for (const path of [
    'index.html',
    'contact/index.html',
    'projects/index.html',
    'sitemap.xml',
    ...projects.map((project) => 'projects/' + project.slug + '/index.html'),
  ])
    await access(join(output, path))

  // Only copy uploads referenced by this snapshot, never the private uploads directory.
  const media = join(output, 'admin-media')
  await mkdir(media, { recursive: true })
  for (const [, name] of JSON.stringify(projects).matchAll(/"\/admin-media\/([A-Za-z0-9_.-]+)"/g)) {
    if (!/\.(png|jpe?g|webp|avif)$/i.test(name)) throw new Error('Invalid project image')
    await copyFile(join(process.env.ADMIN_DATA, 'uploads', name), join(media, name))
  }
  await writeFile(join(output, 'REVISION'), (ADMIN_REVISION || 'local') + '\n')
  await writeFile(join(output, 'PROJECT_RELEASE'), releaseId + '\n')
}

export async function activateRelease(destination, releaseId) {
  const root = join(process.env.ADMIN_DATA, 'public-site')
  await mkdir(root, { recursive: true })
  // Retain content-addressed bundles for visitors who opened an earlier release.
  const dist = join(destination, 'dist')
  for (const path of await readdir(dist, { recursive: true })) {
    if (!/^(?:_astro\/.+[.-][A-Za-z0-9_-]{8}\.[A-Za-z0-9]+|clpr\/[a-f0-9]{40}\/.+)$/.test(path)) continue
    const target = join(root, 'assets', path)
    await mkdir(join(target, '..'), { recursive: true })
    try {
      await link(join(dist, path), target)
    } catch (error) {
      if (error.code !== 'EEXIST' || !(await readFile(target)).equals(await readFile(join(dist, path))))
        throw error
    }
  }
  await rename(dist, join(root, releaseId))
  const next = join(root, '.next-' + releaseId)
  await symlink(releaseId, next)
  await rename(next, join(root, 'current'))
}
