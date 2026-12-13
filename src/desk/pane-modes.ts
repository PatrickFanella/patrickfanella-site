// What the desk is running, and everything that follows from it: the recorded run, Clpr's search
// running in this tab, or the index benchmark; what that mode's worker is doing; the status copy; and
// what each worker message means. No DOM: the page passes in its two worker factories and a render
// function, so pane-modes.test.ts drives it with fixture workers.
//
// One worker runs at a time, each behind a worker-client.mjs client, which owns the request ids, the
// pending searches, the 30 s notice and what happens to a late reply. Leaving a mode closes its
// client, which terminates the worker and rejects its pending searches.
import { QUERY, type PgEvent, type PgRequest, type Row, type Run } from './pg-protocol'
import type { ClprEvent, ClprRequest, ClprResult } from './clpr-protocol'
import { RECORDED_ON, recordedIdx, recordedSeq } from './recorded'
import { compare, measured, scanName, tick } from './benchmark'
import { connect, type WorkerLike } from './worker-client.mjs'


/** A measured run also carries the clock's step, so its times are shown at the clock's resolution. */
export interface Shown { run: Run; rows: Row[]; total: number; of: number; step?: number }
/** The benchmark's psql text: a query, its plan and rows, and the comment on its last line. A change
 *  of status alone keeps the same `shown`. */
export interface Session { shown: Shown; query: string; status: string }
/** The benchmark's two timings. `bars` are the two times the bars are scaled by; `batches` are the
 *  batch means of a measured comparison. */
export interface Bench {
  cap: string; seqNote: string; idxNote: string; seq: string; idx: string
  bars: [seq: number, idx: number]; batches?: [seq: string, idx: string]; note: string
}

export interface View {
  mode: 'recorded' | 'benchmark' | 'clpr'
  /** What the mode's worker is doing. 'slow' is a worker still starting after 30 s. */
  phase: 'idle' | 'starting' | 'slow' | 'live' | 'failed'
  /** Which control the status answers, so the page can show it beside that control. */
  about: 'search' | 'benchmark'
  status: string
  /** Whether the search button may run a search, the benchmark button may start, and Stop is offered. */
  canRun: boolean; canBenchmark: boolean; canStop: boolean
  session: Session
  bench: Bench
  /** The Clpr response the inspector shows, or null for its recorded run. */
  live: ClprResult | null
}

const fmt = (n: number) => n.toLocaleString('en-US')
const ms = (n: number) => n.toFixed(2)
const recordedStatus = `recorded run, ${RECORDED_ON}`
const IDLE_NOTE = 'Recorded earlier. Run the benchmark to measure it in this tab.'

/** The recorded times, which the page also renders before script runs. */
export const recordedBench = (note = IDLE_NOTE): Bench => ({
  cap: `Recorded ${RECORDED_ON}`, note,
  seqNote: `seq scan, ${fmt(recordedSeq.rows)} rows`, idxNote: `index scan, ${fmt(recordedIdx.rows)} rows`,
  seq: ms(recordedSeq.run.exec), idx: ms(recordedIdx.run.exec), bars: [recordedSeq.run.exec, recordedIdx.run.exec],
})

export function startModes({ gate, pgWorker, clprWorker, render, onPgEvent = () => {} }: {
  /** Whether the recorded run allows running Clpr here, and why not. */
  gate: { allowed: boolean; reason: string }
  /** Nothing is requested until the visitor starts a mode. */
  pgWorker(): WorkerLike<PgRequest, PgEvent>
  clprWorker(): WorkerLike<ClprRequest, ClprEvent>
  /** Called with the whole view after every change. */
  render(view: View): void
  /** Every event of the current benchmark worker, for its startup timeline. */
  onPgEvent?(event: PgEvent): void
}) {
  const idleStatus = gate.allowed ? '' : gate.reason
  let mode: View['mode'] = 'recorded', phase: View['phase'] = 'idle', about: View['about'] = 'search'
  let status = idleStatus, runBusy = false, runToken = 0
  let session!: Session, bench!: Bench, live: ClprResult | null = null
  let pg: ReturnType<typeof connect<PgRequest, PgEvent, undefined>> | null = null
  let clpr: ReturnType<typeof connect<ClprRequest, ClprEvent, void>> | null = null
  let lastWords = 'world record', startupWords = 'world record'
  let version = '', rows = 0, step = 1, seq: Run | null = null

  const paint = () => render({
    mode, phase, about, status, session, bench, live,
    canRun: gate.allowed && !runBusy,
    canBenchmark: !(mode === 'benchmark' && (phase === 'starting' || phase === 'slow')),
    canStop: phase !== 'idle' && phase !== 'failed',
  })
  const showRecorded = (note: string, comment: string) => {
    bench = recordedBench(note)
    session = { shown: { run: recordedIdx.run, rows: recordedIdx.found, total: recordedIdx.total, of: recordedIdx.rows }, query: QUERY, status: comment }
  }
  /** Back to the recorded run. The mode's client is closed, so whatever its worker sends later is stale. */
  const leave = () => {
    pg?.close('The benchmark stopped.'); clpr?.close('The search stopped.'); pg = clpr = null
    mode = 'recorded'; phase = 'idle'; live = null; runBusy = false; runToken++
    showRecorded(IDLE_NOTE, recordedStatus)
  }

  // The benchmark. Progress goes on the last line of the recorded session until the measured run replaces it.
  const progress = (text: string) => {
    session = { ...session, status: `${recordedStatus}. ${text}` }
    status = text; about = 'benchmark'
  }
  const markSlow = () => {
    if (phase !== 'starting') return
    phase = 'slow'
    bench = { ...bench, note: 'PostgreSQL is still loading in this tab. Until it answers, these are the recorded times.' }
    progress('PostgreSQL is still loading in this tab.')
  }
  const pgFail = (why: string) => {
    phase = 'failed'; pg?.close('PostgreSQL is unavailable in this tab.'); pg = null
    onPgEvent({ ev: 'error', message: why })
    console.info('PostgreSQL is off:', why)
    showRecorded('PostgreSQL could not start in this tab, so these are the recorded times.', `${recordedStatus}. PostgreSQL could not start in this tab.`)
    status = 'PostgreSQL could not start in this tab. Run the benchmark to try again.'; about = 'benchmark'
  }
  const onPg = (m: PgEvent) => {
    onPgEvent(m)
    if (phase !== 'starting' && phase !== 'slow') return
    switch (m.ev) {
      case 'ready': pg?.started(); version = m.version; step = m.step; progress(`PostgreSQL ${version} started in ${fmt(Math.round(m.ms))} ms. Adding clips.`); break
      case 'seed': rows = m.rows; progress(`Added ${fmt(rows)} generated clips in ${fmt(Math.round(m.ms))} ms. Timing the search without the index.`); break
      case 'index': progress(`Built the index in ${fmt(Math.round(m.ms))} ms. Timing the search again.`); break
      case 'bench': {
        if (m.kind === 'seq') { seq = m.run; progress(`Without the index: ${measured(m.run.exec, step, m.run.runs).text} ms. Building the index.`); break }
        if (!seq) break
        phase = 'live'
        const shown = compare(seq, m.run, step, rows)
        bench = {
          cap: 'Measured in this tab, median of 3 batches',
          seqNote: `${scanName(seq.plan)}, ${fmt(rows)} rows`, idxNote: `${scanName(m.run.plan)}, ${fmt(rows)} rows`,
          seq: shown.seq, idx: shown.idx, bars: [seq.exec, m.run.exec],
          // Each figure is the middle of three batch means; keep all three, so a test can check the median.
          batches: [(seq.batches ?? []).join(' '), (m.run.batches ?? []).join(' ')],
          note: `${shown.ratio} This tab's clock ticks every ${tick(step)} ms, so each batch repeats the search for 50 ms and averages it.`,
        }
        session = { shown: { run: m.run, rows: m.rows, total: m.total, of: rows, step }, query: QUERY, status: `measured in this tab by PostgreSQL ${version}: the plan of the median batch's last run, on a clock that ticks every ${tick(step)} ms` }
        status = `Done. Measured on ${fmt(rows)} generated clips in this tab.`; about = 'benchmark'
      }
    }
  }

  // Clpr's search, running in this tab.
  const clprFail = (message: string) => {
    leave(); mode = 'clpr'; phase = 'failed'
    status = 'Clpr could not start in this tab. The recorded search is still below; Run search tries again.'
    console.info('Clpr is off:', message)
  }
  const clprSearch = (words: string, size?: number): Promise<void> => {
    if (phase !== 'live' || !clpr) return Promise.reject(new Error(mode === 'clpr' && phase === 'starting'
      ? 'Clpr is still starting. Try again in a moment.'
      : 'Run a search first.'))
    lastWords = words
    status = `Searching for “${words}”.`
    paint()
    return clpr.request({ ev: 'search', words, rows: size })
  }
  /** The search button waits for its own search, whatever else is searching. */
  const buttonSearch = (words: string, failed: (error: unknown) => void = () => { /* The search status reports the failure. */ }) => {
    // A search from a Clpr that was stopped since must not free the button of the one starting now.
    const token = ++runToken
    runBusy = true
    void clprSearch(words).catch(failed).finally(() => { if (token === runToken) runBusy = false; paint() })
  }
  const onClpr = (event: ClprEvent) => {
    if (event.ev === 'progress') { status = event.message; return }
    if (event.ev === 'ready') {
      clpr?.started(); phase = 'live'
      status = `Clpr is running in this tab: ${event.migrations} migrations applied, ${event.rows} sample clips.`
      // Show the first search at once. Stopping during it is an ordinary cancellation; any other failure ends the mode.
      buttonSearch(startupWords, error => { if (mode === 'clpr' && phase === 'live') clprFail(String(error)) })
    }
  }
  /** Only the latest search is shown; an earlier one still answers whoever asked. */
  const clprResult = (event: ClprResult, shown: boolean) => {
    try {
      // The inspector renders here, so a response it cannot render fails this search.
      if (shown) { live = event; paint() }
      if (event.response.status !== 200) throw new Error(`Clpr returned HTTP ${event.response.status}; the Response tab shows what it sent.`)
      const body: unknown = JSON.parse(event.response.body)
      if (typeof body !== 'object' || body === null || !('counts' in body) || !('results' in body)) throw new Error('Clpr returned an unexpected response')
      const { counts, results } = body
      if (typeof counts !== 'object' || counts === null || !('clips' in counts) || typeof counts.clips !== 'number'
        || typeof results !== 'object' || results === null || !('clips' in results) || !Array.isArray(results.clips)) throw new Error('Clpr returned unexpected clip results')
      if (shown) status = `${counts.clips} of ${fmt(event.rows)} clips matched, in ${event.ms.toFixed(1)} ms.`
    } catch (error) {
      if (shown) status = 'The search failed. The Response tab shows what Clpr returned.'
      throw error
    }
  }

  const stats = setInterval(() => { if (phase === 'live') pg?.send({ ev: 'stats' }) }, 1000)
  showRecorded(IDLE_NOTE, recordedStatus)
  paint()

  const modes = {
    startBenchmark() {
      leave(); mode = 'benchmark'; phase = 'starting'; about = 'benchmark'
      showRecorded('PostgreSQL is starting in this tab. Until it answers, these are the recorded times.', `${recordedStatus}. Starting PostgreSQL in this tab.`)
      status = 'Starting PostgreSQL in this tab.'
      try {
        pg = connect(pgWorker(), { event: onPg, result: () => undefined, failed: pgFail, slow: markSlow, after: paint })
      } catch (error) { pgFail(String(error)) }
      paint()
    },
    /** Start Clpr in this tab and show a first search for `words`. The gate holds whatever the button says. */
    startLive(words = 'world record') {
      startupWords = words; about = 'search'
      if (!gate.allowed) { status = idleStatus; paint(); return }
      leave(); mode = 'clpr'; phase = 'starting'; runBusy = true
      status = 'Downloading Clpr and starting PostgreSQL in this tab.'
      try {
        clpr = connect(clprWorker(), {
          event: onClpr, result: clprResult, failed: clprFail, after: paint,
          // The worker runs its requests on one connection, so a failed request ends the mode.
          refused: clprFail,
          slow: () => { status = 'Clpr is still loading. Stop cancels the download.' },
        })
      } catch (error) { clprFail(String(error)) }
      paint()
    },
    /** The search button: start Clpr with these words, or search them once it is running. */
    run(input: string) {
      const words = input.trim()
      if (!words) { about = 'search'; status = 'Type a word to search for.'; paint(); return }
      if (mode === 'clpr' && phase === 'starting') return
      if (mode === 'clpr' && phase === 'live') buttonSearch(words)
      else modes.startLive(words)
    },
    stop() {
      const benchmark = mode === 'benchmark'
      leave()
      status = benchmark ? 'Benchmark stopped. These are the recorded times again.' : 'Stopped. The recorded search is shown again.'
      about = benchmark ? 'benchmark' : 'search'
      paint()
    },
    /** Run the last search again on this many clips. */
    resize: (size: number) => clprSearch(lastWords, size),
    /** The page is going away: free the worker without touching the view. */
    close() {
      clearInterval(stats); pg?.close('The desk was closed.'); clpr?.close('The search stopped.'); pg = clpr = null
    },
  }
  return modes
}
