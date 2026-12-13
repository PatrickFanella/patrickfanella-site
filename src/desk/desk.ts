// The desk page: wires the search form, the inspector and the index benchmark to pane-modes.ts,
// which decides what is running and what the status says, and creates the workers it asks for. The
// markup is in src/pages/desk/index.astro and stays readable without script, which hides the
// controls; this module writes each view to the page. ContentPage boots the theme and the ink.
import { SEARCH_SQL } from './pg-protocol'
import { tidyPlan } from './benchmark'
import { startInspector } from './inspector/inspector'
import { startModes, type Session, type View } from './pane-modes'
import { startTelemetry } from './telemetry'
import type { ClprResult } from './clpr-protocol'

const fmt = (n: number) => n.toLocaleString('en-US')

type Part = string | [cls: string, text: string]

/** Append one line to the pre, with the parts that carry a class wrapped in spans. */
function line(pre: HTMLElement, ...parts: Part[]) {
  for (const p of parts) {
    if (typeof p === 'string') { pre.append(p); continue }
    const s = document.createElement('span'); s.className = p[0]; s.textContent = p[1]; pre.append(s)
  }
  pre.append('\n')
}

/** Split text on a pattern whose capture groups name classes, in order. */
function mark(text: string, re: RegExp, classes: string[]): Part[] {
  const out: Part[] = []
  let at = 0
  for (const m of text.matchAll(re)) {
    if (m.index > at) out.push(text.slice(at, m.index))
    const g = m.slice(1).findIndex((x) => x !== undefined)
    out.push([classes[g], m[0]])
    at = m.index + m[0].length
  }
  if (at < text.length) out.push(text.slice(at))
  return out
}

const SQL_RE = /('[^']*')|(--.*$)|\b(EXPLAIN|ANALYZE|COSTS|BUFFERS|OFF|SELECT|FROM|WHERE|AND|ORDER BY|DESC|LIMIT)\b|(\$1|\b\d+\b|\bfalse\b)/g
const PLAN_RE = /(idx_clips_search_vector)|(Seq Scan)|(\d+(?:\.\d+)?(?:\.\.\d+(?:\.\d+)?)?)/g

/** The benchmark's psql session: the query, its plan and rows, and a comment saying where they came from. */
function renderSession(pre: HTMLElement, { shown: s, query, status }: Session) {
  pre.replaceChildren()
  const sql = `EXPLAIN (ANALYZE, COSTS OFF, BUFFERS OFF)\n${SEARCH_SQL};  -- $1 = ${query}`.split('\n')
  sql.forEach((l, i) => line(pre, ...(i === 0 ? [['ps1', 'clpr=#'] as Part, ' '] : []), ...mark(l, SQL_RE, ['s', 'c', 'k', 'n'])))
  line(pre)
  // benchmark.ts words Execution Time, a measured one with its batch note; this only adds the spans.
  for (const l of tidyPlan(s.run, s.step)) {
    const exec = /^( Execution Time: )(.+? ms)(.*)$/.exec(l)
    if (exec) line(pre, exec[1], ['hl', exec[2]], ...(exec[3] ? [['c', exec[3]] as Part] : []))
    else line(pre, ...mark(l, PLAN_RE, ['g', 'w', 'n']))
  }
  line(pre)
  line(pre, ['c', ` ${'title'.padEnd(33)} ${'creator'.padEnd(12)} votes`])
  for (const r of s.rows) line(pre, ` ${r.title.padEnd(33)} ${r.creator.padEnd(12)} `, ['n', String(r.votes).padStart(5)])
  line(pre, '(', ['hl', `${fmt(s.total)} ${s.total === 1 ? 'row' : 'rows'}`], ' of ', ['hl', fmt(s.of)], ' generated clips)')
  line(pre, ['c', `-- ${status}`])
}

function startDesk(root: HTMLElement) {
  const $ = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!
  const form = $<HTMLFormElement>('[data-desk-search]'), input = $<HTMLInputElement>('[data-desk-search] input')
  const run = $<HTMLButtonElement>('[data-desk-run]'), benchmark = $<HTMLButtonElement>('[data-desk-benchmark]')
  const stopSearch = $<HTMLButtonElement>('[data-desk-stop="search"]'), stopBenchmark = $<HTMLButtonElement>('[data-desk-stop="benchmark"]')
  const searchStatus = $('[data-clpr-status]'), benchStatus = $('[data-bench-status]')
  const pre = $('.psql-out'), bench = $('.bench'), inspectorRoot = $('[data-inspector]')
  const bars = bench.querySelectorAll<HTMLElement>('.bbar i')
  const inspector = startInspector(inspectorRoot, rows => modes.resize(rows))

  // Two of these are live regions, so text is written only when it changes.
  const text = (element: HTMLElement, value: string) => { if (element.textContent !== value) element.textContent = value }
  // A focused button that disables or hides itself would drop keyboard focus to the body, so the
  // status line beside it, which says what happened, takes it first.
  const enable = (button: HTMLButtonElement, status: HTMLElement, on: boolean) => {
    if (!on && document.activeElement === button) status.focus()
    button.disabled = !on
  }
  const show = (button: HTMLButtonElement, status: HTMLElement, on: boolean) => {
    if (!on && document.activeElement === button) status.focus()
    button.hidden = !on
  }

  let session: Session | undefined, live: ClprResult | null = null
  const render = (view: View) => {
    root.dataset.pg = view.mode === 'benchmark' ? view.phase : 'idle'
    root.dataset.clpr = view.mode === 'clpr' ? view.phase : 'idle'
    text(searchStatus, view.about === 'search' ? view.status : '')
    text(benchStatus, view.about === 'benchmark' ? view.status : '')
    enable(run, searchStatus, view.canRun)
    enable(benchmark, benchStatus, view.canBenchmark)
    show(stopSearch, searchStatus, view.mode === 'clpr' && view.canStop)
    show(stopBenchmark, benchStatus, view.mode === 'benchmark' && view.canStop)

    const b = view.bench, q = (selector: string) => bench.querySelector<HTMLElement>(selector)!
    text(q('[data-pg-cap]'), b.cap); text(q('[data-pg-note]'), b.note)
    text(q('[data-pg-seq-note]'), b.seqNote); text(q('[data-pg-idx-note]'), b.idxNote)
    text(q('[data-pg-seq]'), b.seq); text(q('[data-pg-idx]'), b.idx)
    if (b.batches) { q('[data-pg-seq]').dataset.batches = b.batches[0]; q('[data-pg-idx]').dataset.batches = b.batches[1] }
    const top = Math.max(...b.bars)
    b.bars.forEach((time, i) => { bars[i].style.width = `${Math.max(1.5, time / top * 100)}%` })

    if (view.session !== session) {
      if (view.session.shown !== session?.shown) renderSession(pre, view.session)
      // Progress replaces only the last line of the session.
      else { pre.lastChild?.remove(); pre.lastChild?.remove(); line(pre, ['c', `-- ${view.session.status}`]) }
      session = view.session
    }
    if (view.live !== live) {
      live = view.live
      if (live) inspector.render(live)
      else inspector.clear()
    }
  }

  // No worker, Wasm or database data is requested until the visitor presses a button.
  const modes = startModes({
    gate: { allowed: inspectorRoot.dataset.liveAllowed === 'true', reason: inspectorRoot.dataset.liveReason! },
    pgWorker: () => new Worker(new URL('./pg.worker.ts', import.meta.url), { type: 'module', name: 'postgres' }),
    clprWorker: () => new Worker(new URL('./clpr.worker.ts', import.meta.url), { type: 'module', name: 'clpr-search' }),
    render,
    onPgEvent: startTelemetry(),
  })
  form.addEventListener('submit', event => { event.preventDefault(); modes.run(input.value) })
  benchmark.addEventListener('click', () => modes.startBenchmark())
  for (const stop of [stopSearch, stopBenchmark]) stop.addEventListener('click', () => modes.stop())
  // Leaving the page frees the worker, except when the page enters the back-forward cache.
  addEventListener('pagehide', event => { if (!event.persisted) modes.close() })
}

startDesk(document.querySelector<HTMLElement>('[data-desk]')!)
