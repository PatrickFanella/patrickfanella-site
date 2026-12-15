// @ts-check
// The project catalog over the checked-in content files; only the two asset scripts that rewrite those
// files open them elsewhere. Plain JavaScript
// with JSON import attributes, so Astro, Vitest, Playwright and plain node scripts all import the same
// join without a build step. It throws when the files disagree, which fails the build, the unit tests
// and scripts/check-project-paths.mjs.
import portfolio from './portfolio.json' with { type: 'json' }
import checkedInSelection from './selected-projects.json' with { type: 'json' }
import studies from './project-case-studies.json' with { type: 'json' }
import sources from './selected-project-sources.json' with { type: 'json' }
import assets from './project-assets-provenance.json' with { type: 'json' }
import { assembleCatalog, featuredSlugs, highlightedSlugs } from './project-catalog.mjs'
import { readFileSync } from 'node:fs'

// The public source uses the reviewed, checked-in selection. Release builds set
// PROJECT_SNAPSHOT to an immutable admin snapshot, leaving normal validation and
// local development unchanged.
const releaseSnapshot = process.env.PROJECT_SNAPSHOT
const selection = releaseSnapshot ? JSON.parse(readFileSync(releaseSnapshot, 'utf8')) : checkedInSelection
const releaseBuild = Boolean(releaseSnapshot)

const visible = new Set(selection.projects.map((/** @type {{slug:string}} */ p)=>p.slug))
const managed = new Set(checkedInSelection.projects.map(p=>p.slug))
export const catalog = assembleCatalog({
  portfolio: portfolio.projects.filter(p=>!releaseBuild || !managed.has(p.slug) || visible.has(p.slug)),
  selected: selection.projects,
  studies: studies.studies.filter(s=>!releaseBuild || visible.has(s.slug)),
  sources: sources.sources.filter(source => !releaseBuild || checkedInSelection.projects.some(original =>
    source.repo.endsWith('/' + original.slug) && selection.projects.some((/** @type {{slug:string}} */ p) => JSON.stringify(p) === JSON.stringify(original)))),
  assets: assets.files,
  featured: selection.featured ?? featuredSlugs,
  highlighted: selection.highlighted ?? highlightedSlugs,
  reviewedAt: { selection: checkedInSelection.reviewedAt, studies: studies.reviewedAt },
  releaseBuild,
})
