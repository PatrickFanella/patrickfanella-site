import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { recordedBench, startModes, type View } from './pane-modes'
import type { ClprResult } from './clpr-protocol'
import type { WorkerLike } from './worker-client.mjs'
import type { PgEvent, PgRequest, Run } from './pg-protocol'
import type { ClprEvent, ClprRequest } from './clpr-protocol'

// Fixture workers and fixture events: these exercise the modes, not PostgreSQL or Clpr.
class FixtureWorker<Request, Event> implements WorkerLike<Request, Event> {
  onmessage: ((event: MessageEvent<Event>) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  sent: Request[] = []
  terminated = false
  postMessage(message: Request) { this.sent.push(message) }
  terminate() { this.terminated = true }
  // A terminated worker can still deliver: its callback may already be queued.
  emit(data: Event) { this.onmessage?.({ data } as MessageEvent<Event>) }
  fail(message = 'fixture worker failed') { this.onerror?.({ message, preventDefault() {} } as ErrorEvent) }
}

function desk(gate = { allowed: true, reason: '' }) {
  const pg: FixtureWorker<PgRequest, PgEvent>[] = [], clpr: FixtureWorker<ClprRequest, ClprEvent>[] = []
  const log: PgEvent[] = []
  let view!: View
  const modes = startModes({
    gate,
    pgWorker: () => { const worker = new FixtureWorker<PgRequest, PgEvent>(); pg.push(worker); return worker },
    clprWorker: () => { const worker = new FixtureWorker<ClprRequest, ClprEvent>(); clpr.push(worker); return worker },
    render: next => { view = next },
    onPgEvent: event => log.push(event),
  })
  return { modes, pg, clpr, log, get view() { return view } }
}

const idx: Run = { plan: ['Bitmap Index Scan on idx_clips_search_vector', 'Execution Time: 2.0 ms'], exec: 2, runs: 25, batches: [1, 2, 3] }
const seq: Run = { plan: ['Seq Scan on clips c', 'Execution Time: 10.0 ms'], exec: 10, runs: 5, batches: [9, 10, 11] }
const match = { title: 'fixture match', creator: 'fixture', votes: 1 }
function finishSql(worker: FixtureWorker<PgRequest, PgEvent>) {
  worker.emit({ ev: 'ready', ms: 1200.4, version: '18.6', step: .1 })
  worker.emit({ ev: 'seed', ms: 340, rows: 50008 })
  worker.emit({ ev: 'bench', kind: 'seq', run: seq })
  worker.emit({ ev: 'index', ms: 80 })
  worker.emit({ ev: 'bench', kind: 'idx', run: idx, rows: [match], total: 1 })
}
const clips = (titles: string[]) => JSON.stringify({ counts: { clips: titles.length }, results: { clips: titles.map(title => ({ title })) } })
const result = (id: number, body = clips(['speedrun world record attempt', 'chat reacts to the world record']), status = 200, rows = 8): ClprResult =>
  ({ ev: 'result', id, url: '/api/v1/search?q=world+record', response: { status, headers: {}, body }, ms: 12.34, calls: [], rows })
const ready: ClprEvent = { ev: 'ready', migrations: 155, rows: 8, version: '18.6' }
/** Live Clpr with its startup search answered. */
async function liveClpr(d: ReturnType<typeof desk>) {
  d.modes.run('world record')
  d.clpr[0].emit(ready)
  d.clpr[0].emit(result(1))
  await settled()
}
/** Let promise callbacks run. */
const settled = () => new Promise<void>(resolve => queueMicrotask(resolve)).then(() => Promise.resolve())


beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'info').mockImplementation(() => {}) })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

const RECORDED = 'recorded run, 14 Nov 2026'
const IDLE_NOTE = 'Recorded earlier. Run the benchmark to measure it in this tab.'
const SEARCHING = 'Searching for “world record”.'
const DONE = 'Done. Measured on 50,008 generated clips in this tab.'
const CLPR_FAILED = 'Clpr could not start in this tab. The recorded search is still below; Run search tries again.'
const PG_FAILED = 'PostgreSQL could not start in this tab. Run the benchmark to try again.'
const MATCHED = '2 of 8 clips matched, in 12.3 ms.'

test('the pane opens on the recorded run and starts no worker', () => {
  const d = desk()
  expect(d.pg).toHaveLength(0)
  expect(d.clpr).toHaveLength(0)
  expect(d.view).toMatchObject({
    mode: 'recorded', phase: 'idle', about: 'search', status: '', live: null,
    canRun: true, canBenchmark: true, canStop: false,
  })
  expect(d.view.bench).toEqual({
    cap: 'Recorded 14 Nov 2026', note: IDLE_NOTE, seqNote: 'seq scan, 30,008 rows', idxNote: 'index scan, 50,008 rows',
    seq: '14.55', idx: '3.50', bars: [14.55, 3.495],
  })
  expect(d.view.bench).toEqual(recordedBench())
  expect(d.view.session).toMatchObject({ query: "'world':* & 'record':*", status: RECORDED })
  expect(d.view.session.shown).toMatchObject({ total: 2, of: 50008 })
  expect(d.view.session.shown.rows.map(row => row.title)).toEqual(['speedrun world record attempt', 'chat reacts to the world record'])
  expect(d.view.session.shown.run.exec).toBe(3.495)
})

test('recordedBench takes the note it shows', () => {
  expect(recordedBench('a note')).toEqual({ ...recordedBench(), note: 'a note' })
})

test('a closed gate shows its reason, and run starts no worker', () => {
  const d = desk({ allowed: false, reason: 'Clpr is off here: fixture reason.' })
  expect(d.view).toMatchObject({ mode: 'recorded', phase: 'idle', status: 'Clpr is off here: fixture reason.', canRun: false, canBenchmark: true, canStop: false })
  d.modes.run('world record')
  d.modes.startLive()
  expect(d.clpr).toHaveLength(0)
  expect(d.pg).toHaveLength(0)
  expect(d.view).toMatchObject({ mode: 'recorded', phase: 'idle', about: 'search', status: 'Clpr is off here: fixture reason.', canRun: false })
  // Nothing to search for is still reported first.
  d.modes.run('  ')
  expect(d.view).toMatchObject({ about: 'search', status: 'Type a word to search for.' })
  d.modes.run('world record')
  expect(d.view.status).toBe('Clpr is off here: fixture reason.')
})

test('a closed gate does not stop the benchmark, which keeps canRun off', () => {
  const d = desk({ allowed: false, reason: 'fixture reason' })
  d.modes.startBenchmark()
  expect(d.pg).toHaveLength(1)
  expect(d.view).toMatchObject({ mode: 'benchmark', phase: 'starting', about: 'benchmark', status: 'Starting PostgreSQL in this tab.', canRun: false })
  finishSql(d.pg[0])
  expect(d.view).toMatchObject({ phase: 'live', canRun: false, status: DONE })
})

test('the benchmark reports each step and completes on the measured comparison', () => {
  const d = desk()
  d.modes.startBenchmark()
  expect(d.pg).toHaveLength(1)
  expect(d.view).toMatchObject({
    mode: 'benchmark', phase: 'starting', about: 'benchmark', status: 'Starting PostgreSQL in this tab.',
    canRun: true, canBenchmark: false, canStop: true, live: null,
  })
  expect(d.view.bench.note).toBe('PostgreSQL is starting in this tab. Until it answers, these are the recorded times.')
  expect(d.view.bench.seq).toBe('14.55')
  expect(d.view.session.status).toBe(`${RECORDED}. Starting PostgreSQL in this tab.`)
  const recorded = d.view.session.shown
  const worker = d.pg[0]
  worker.emit({ ev: 'worker' })
  expect(d.view.status).toBe('Starting PostgreSQL in this tab.')
  worker.emit({ ev: 'ready', ms: 1200.4, version: '18.6', step: .1 })
  expect(d.view.status).toBe('PostgreSQL 18.6 started in 1,200 ms. Adding clips.')
  expect(d.view.session.status).toBe(`${RECORDED}. PostgreSQL 18.6 started in 1,200 ms. Adding clips.`)
  worker.emit({ ev: 'seed', ms: 340, rows: 50008 })
  expect(d.view.status).toBe('Added 50,008 generated clips in 340 ms. Timing the search without the index.')
  worker.emit({ ev: 'bench', kind: 'seq', run: seq })
  expect(d.view.status).toBe('Without the index: 10.00 ms. Building the index.')
  worker.emit({ ev: 'index', ms: 80 })
  expect(d.view.status).toBe('Built the index in 80 ms. Timing the search again.')
  // Until the comparison arrives the pane still shows the recorded run, with only its last line changed.
  expect(d.view).toMatchObject({ phase: 'starting', about: 'benchmark', canBenchmark: false })
  expect(d.view.session.shown).toBe(recorded)
  expect(d.view.bench.seq).toBe('14.55')
  worker.emit({ ev: 'bench', kind: 'idx', run: idx, rows: [match], total: 1 })
  expect(d.view).toMatchObject({ mode: 'benchmark', phase: 'live', about: 'benchmark', canRun: true, canBenchmark: true, canStop: true, status: DONE })
  expect(d.view.bench).toEqual({
    cap: 'Measured in this tab, median of 3 batches', seqNote: 'seq scan, 50,008 rows', idxNote: 'index scan, 50,008 rows',
    seq: '10.00', idx: '2.00', bars: [10, 2], batches: ['9 10 11', '1 2 3'],
    note: "The index answers about 5 times faster on the same 50,008 rows. This tab's clock ticks every 0.1 ms, so each batch repeats the search for 50 ms and averages it.",
  })
  expect(d.view.session).toEqual({
    shown: { run: idx, rows: [match], total: 1, of: 50008, step: .1 },
    query: "'world':* & 'record':*",
    status: "measured in this tab by PostgreSQL 18.6: the plan of the median batch's last run, on a clock that ticks every 0.1 ms",
  })
  // The startup log hears every event of the current worker.
  expect(d.log.map(event => event.ev)).toEqual(['worker', 'ready', 'seed', 'bench', 'index', 'bench'])
})

test('an index run that arrives with no timed scan before it is ignored', () => {
  const d = desk()
  d.modes.startBenchmark()
  d.pg[0].emit({ ev: 'ready', ms: 1, version: '18.6', step: .1 })
  d.pg[0].emit({ ev: 'bench', kind: 'idx', run: idx, rows: [match], total: 1 })
  expect(d.view).toMatchObject({ phase: 'starting', status: 'PostgreSQL 18.6 started in 1 ms. Adding clips.' })
})

test('after 30 s without PostgreSQL the benchmark says it is still loading, and a later answer still counts', () => {
  const d = desk()
  d.modes.startBenchmark()
  vi.advanceTimersByTime(29_999)
  expect(d.view.phase).toBe('starting')
  vi.advanceTimersByTime(1)
  expect(d.view).toMatchObject({
    mode: 'benchmark', phase: 'slow', about: 'benchmark', canRun: true, canBenchmark: false, canStop: true,
    status: 'PostgreSQL is still loading in this tab.',
  })
  expect(d.view.bench.note).toBe('PostgreSQL is still loading in this tab. Until it answers, these are the recorded times.')
  expect(d.view.session.status).toBe(`${RECORDED}. PostgreSQL is still loading in this tab.`)
  d.pg[0].emit({ ev: 'ready', ms: 1200.4, version: '18.6', step: .1 })
  expect(d.view).toMatchObject({ phase: 'slow', status: 'PostgreSQL 18.6 started in 1,200 ms. Adding clips.' })
  finishSql(d.pg[0])
  expect(d.view).toMatchObject({ phase: 'live', status: DONE })
})

test('PostgreSQL answering within 30 s cancels the still-loading notice', () => {
  const d = desk()
  d.modes.startBenchmark()
  d.pg[0].emit({ ev: 'ready', ms: 1, version: '18.6', step: .1 })
  vi.advanceTimersByTime(60_000)
  expect(d.view).toMatchObject({ phase: 'starting', status: 'PostgreSQL 18.6 started in 1 ms. Adding clips.' })
})

test('a live benchmark is asked for its statistics every second, and no other phase is', () => {
  const d = desk()
  d.modes.startBenchmark()
  vi.advanceTimersByTime(2000)
  expect(d.pg[0].sent).toEqual([])
  vi.advanceTimersByTime(30_000)
  expect(d.view.phase).toBe('slow')
  expect(d.pg[0].sent).toEqual([])
  finishSql(d.pg[0])
  vi.advanceTimersByTime(2000)
  expect(d.pg[0].sent).toEqual([{ ev: 'stats' }, { ev: 'stats' }])
  d.modes.stop()
  vi.advanceTimersByTime(2000)
  expect(d.pg[0].sent).toHaveLength(2)
})

test('Clpr never asks the benchmark worker for statistics', async () => {
  const d = desk()
  await liveClpr(d)
  vi.advanceTimersByTime(3000)
  expect(d.pg).toHaveLength(0)
  expect(d.clpr[0].sent).toEqual([{ ev: 'search', id: 1, words: 'world record', rows: undefined }])
})

test('stopping the benchmark returns to the recorded run and ignores what the worker sends later', () => {
  const d = desk()
  d.modes.startBenchmark()
  finishSql(d.pg[0])
  d.modes.stop()
  expect(d.pg[0].terminated).toBe(true)
  const stopped = d.view
  expect(stopped).toMatchObject({
    mode: 'recorded', phase: 'idle', about: 'benchmark', live: null, canRun: true, canBenchmark: true, canStop: false,
    status: 'Benchmark stopped. These are the recorded times again.',
  })
  expect(stopped.bench).toEqual(recordedBench())
  expect(stopped.session.status).toBe(RECORDED)
  expect(stopped.session.shown.of).toBe(50008)
  const heard = d.log.length
  d.pg[0].emit({ ev: 'bench', kind: 'idx', run: idx, rows: [match], total: 1 })
  d.pg[0].emit({ ev: 'error', message: 'stale failure' })
  d.pg[0].fail('stale failure')
  vi.advanceTimersByTime(60_000)
  expect(d.view).toBe(stopped)
  expect(d.log).toHaveLength(heard)
})

test('a stop before PostgreSQL answers cancels the still-loading notice', () => {
  const d = desk()
  d.modes.startBenchmark()
  d.modes.stop()
  vi.advanceTimersByTime(60_000)
  expect(d.view).toMatchObject({ mode: 'recorded', phase: 'idle', status: 'Benchmark stopped. These are the recorded times again.' })
})

test('stop with nothing running says the recorded search is shown', () => {
  const d = desk()
  d.modes.stop()
  expect(d.view).toMatchObject({ mode: 'recorded', phase: 'idle', canStop: false, status: 'Stopped. The recorded search is shown again.' })
})

test.each([
  ['an error event', (worker: FixtureWorker<PgRequest, PgEvent>) => worker.emit({ ev: 'error', message: 'fixture failure' }), 'fixture failure'],
  ['a worker that fails', (worker: FixtureWorker<PgRequest, PgEvent>) => worker.fail('fixture failure'), 'fixture failure'],
  ['a worker script that does not load', (worker: FixtureWorker<PgRequest, PgEvent>) => worker.fail(''), 'The worker did not load'],
])('the benchmark fails on %s, keeps the recorded times and can be retried', (_name, break_, why) => {
  const d = desk()
  d.modes.startBenchmark()
  d.pg[0].emit({ ev: 'ready', ms: 1, version: '18.6', step: .1 })
  break_(d.pg[0])
  expect(d.pg[0].terminated).toBe(true)
  expect(d.view).toMatchObject({
    mode: 'benchmark', phase: 'failed', about: 'benchmark', live: null, status: PG_FAILED,
    canRun: true, canBenchmark: true, canStop: false,
  })
  expect(d.view.bench).toEqual(recordedBench('PostgreSQL could not start in this tab, so these are the recorded times.'))
  expect(d.view.session.status).toBe(`${RECORDED}. PostgreSQL could not start in this tab.`)
  expect(d.log.at(-1)).toEqual({ ev: 'error', message: why })
  expect(console.info).toHaveBeenCalledWith('PostgreSQL is off:', why)
  // A failed worker is as stale as a stopped one.
  const failed = d.view
  finishSql(d.pg[0])
  vi.advanceTimersByTime(60_000)
  expect(d.view).toBe(failed)

  d.modes.startBenchmark()
  expect(d.pg).toHaveLength(2)
  finishSql(d.pg[1])
  expect(d.view).toMatchObject({ phase: 'live', status: DONE })
})

test('a benchmark that fails after it is live goes back to the recorded times', () => {
  const d = desk()
  d.modes.startBenchmark()
  finishSql(d.pg[0])
  d.pg[0].emit({ ev: 'error', message: 'late failure' })
  expect(d.view).toMatchObject({ mode: 'benchmark', phase: 'failed', status: PG_FAILED, canStop: false, canBenchmark: true })
  expect(d.view.bench.seq).toBe('14.55')
  expect(console.info).toHaveBeenCalledWith('PostgreSQL is off:', 'late failure')
  vi.advanceTimersByTime(3000)
  expect(d.pg[0].sent).toEqual([])
})

test('workers that cannot be created fail their mode', () => {
  const view: View[] = []
  const refuse = () => { throw new Error('no workers here') }
  const modes = startModes({ gate: { allowed: true, reason: '' }, pgWorker: refuse, clprWorker: refuse, render: next => view.push(next) })
  modes.startBenchmark()
  expect(view.at(-1)).toMatchObject({ mode: 'benchmark', phase: 'failed', status: PG_FAILED, canStop: false })
  expect(console.info).toHaveBeenCalledWith('PostgreSQL is off:', 'Error: no workers here')
  modes.run('world record')
  expect(view.at(-1)).toMatchObject({ mode: 'clpr', phase: 'failed', about: 'search', status: CLPR_FAILED, canRun: true, canStop: false })
  expect(console.info).toHaveBeenCalledWith('Clpr is off:', 'Error: no workers here')
})

test('run starts Clpr, reports its download, goes live and shows the first search', async () => {
  const d = desk()
  d.modes.run('world record')
  expect(d.clpr).toHaveLength(1)
  expect(d.pg).toHaveLength(0)
  expect(d.view).toMatchObject({
    mode: 'clpr', phase: 'starting', about: 'search', live: null, status: 'Downloading Clpr and starting PostgreSQL in this tab.',
    canRun: false, canBenchmark: true, canStop: true,
  })
  expect(d.view.bench).toEqual(recordedBench())
  d.clpr[0].emit({ ev: 'progress', message: 'Applying migrations.' })
  expect(d.view).toMatchObject({ phase: 'starting', status: 'Applying migrations.' })
  d.clpr[0].emit(ready)
  // The first search goes out at once, so its status replaces the ready line.
  expect(d.clpr[0].sent).toEqual([{ ev: 'search', id: 1, words: 'world record', rows: undefined }])
  expect(d.view).toMatchObject({ mode: 'clpr', phase: 'live', about: 'search', live: null, status: SEARCHING, canRun: false, canBenchmark: true, canStop: true })
  const first = result(1)
  d.clpr[0].emit(first)
  expect(d.view.live).toBe(first)
  expect(d.view.status).toBe(MATCHED)
  await settled()
  expect(d.view).toMatchObject({ phase: 'live', canRun: true, canBenchmark: true, canStop: true, status: MATCHED })
})

test('startLive without words uses the default', () => {
  const d = desk()
  d.modes.startLive()
  d.clpr[0].emit(ready)
  expect(d.clpr[0].sent).toEqual([{ ev: 'search', id: 1, words: 'world record', rows: undefined }])
})

test('the first search uses the words of the run that started Clpr, trimmed', () => {
  const d = desk()
  d.modes.run('  clutch fight ')
  d.clpr[0].emit(ready)
  expect(d.clpr[0].sent).toEqual([{ ev: 'search', id: 1, words: 'clutch fight', rows: undefined }])
  expect(d.view.status).toBe('Searching for “clutch fight”.')
})

test('run while Clpr is starting is ignored', () => {
  const d = desk()
  d.modes.run('first')
  const starting = d.view
  d.modes.run('another')
  expect(d.clpr).toHaveLength(1)
  expect(d.clpr[0].terminated).toBe(false)
  expect(d.view).toBe(starting)
  d.clpr[0].emit(ready)
  expect(d.clpr[0].sent).toEqual([{ ev: 'search', id: 1, words: 'first', rows: undefined }])
})

test('an empty run says what to type, and starts nothing', () => {
  const d = desk()
  d.modes.run('   ')
  expect(d.clpr).toHaveLength(0)
  expect(d.view).toMatchObject({ mode: 'recorded', phase: 'idle', about: 'search', status: 'Type a word to search for.', canRun: true })
  d.modes.run('')
  expect(d.clpr).toHaveLength(0)
})

test('an empty run while Clpr is live or starting leaves the mode as it is', async () => {
  const d = desk()
  d.modes.run('first')
  d.modes.run(' ')
  expect(d.view).toMatchObject({ mode: 'clpr', phase: 'starting', status: 'Type a word to search for.' })
  expect(d.clpr).toHaveLength(1)
  d.clpr[0].emit(ready)
  d.clpr[0].emit(result(1))
  await settled()
  d.modes.run(' ')
  expect(d.view).toMatchObject({ mode: 'clpr', phase: 'live', status: 'Type a word to search for.' })
  expect(d.clpr[0].sent).toHaveLength(1)
  expect(d.clpr[0].terminated).toBe(false)
})

test('a second run searches in the running Clpr', async () => {
  const d = desk()
  await liveClpr(d)
  d.modes.run('  absent ')
  expect(d.clpr).toHaveLength(1)
  expect(d.clpr[0].sent.at(-1)).toEqual({ ev: 'search', id: 2, words: 'absent', rows: undefined })
  expect(d.view).toMatchObject({ phase: 'live', about: 'search', status: 'Searching for “absent”.', canRun: false })
  const empty = result(2, clips([]), 200, 1008)
  d.clpr[0].emit(empty)
  expect(d.view.live).toBe(empty)
  expect(d.view.status).toBe('0 of 1,008 clips matched, in 12.3 ms.')
  await settled()
  expect(d.view.canRun).toBe(true)
})

test('after 30 s Clpr says it is still loading, and going live cancels the notice', () => {
  const d = desk()
  d.modes.run('world record')
  vi.advanceTimersByTime(29_999)
  expect(d.view.status).toBe('Downloading Clpr and starting PostgreSQL in this tab.')
  vi.advanceTimersByTime(1)
  expect(d.view).toMatchObject({ mode: 'clpr', phase: 'starting', canStop: true, status: 'Clpr is still loading. Stop cancels the download.' })
  d.modes.stop()
  d.modes.run('world record')
  d.clpr[1].emit(ready)
  vi.advanceTimersByTime(60_000)
  expect(d.view.status).toBe(SEARCHING)
})

test('a Clpr search reports matches, a bad status and a bad body, and only the latest search is shown', async () => {
  const d = desk()
  await liveClpr(d)
  const first = d.view.live

  const refused = d.modes.resize(8)
  const error = result(2, '{"error":"fixture"}', 500)
  d.clpr[0].emit(error)
  await expect(refused).rejects.toThrow('Clpr returned HTTP 500; the Response tab shows what it sent.')
  expect(d.view).toMatchObject({ phase: 'live', live: error, status: 'The search failed. The Response tab shows what Clpr returned.' })

  const odd = d.modes.resize(8)
  d.clpr[0].emit(result(3, '{"counts":{}}'))
  await expect(odd).rejects.toThrow('Clpr returned an unexpected response')
  const odder = d.modes.resize(8)
  d.clpr[0].emit(result(4, '{"counts":{"clips":"2"},"results":{"clips":[]}}'))
  await expect(odder).rejects.toThrow('Clpr returned unexpected clip results')
  const notObject = d.modes.resize(8)
  d.clpr[0].emit(result(5, 'null'))
  await expect(notObject).rejects.toThrow('Clpr returned an unexpected response')
  const malformed = d.modes.resize(8)
  d.clpr[0].emit(result(6, '<html>not json</html>'))
  await expect(malformed).rejects.toThrow(SyntaxError)
  expect(d.view).toMatchObject({ phase: 'live', status: 'The search failed. The Response tab shows what Clpr returned.' })
  expect(d.view.live).not.toBe(first)

  // Two searches at once: the earlier one answers its caller but is not shown.
  const earlier = d.modes.resize(10), later = d.modes.resize(20)
  const shownBefore = d.view.live
  d.clpr[0].emit(result(7, clips(['an earlier clip'])))
  await expect(earlier).resolves.toBeUndefined()
  expect(d.view.live).toBe(shownBefore)
  expect(d.view.status).toBe(SEARCHING)
  const shown = result(8, clips(['a later clip']))
  d.clpr[0].emit(shown)
  await expect(later).resolves.toBeUndefined()
  expect(d.view.live).toBe(shown)
  expect(d.view.status).toBe('1 of 8 clips matched, in 12.3 ms.')
})

// A search through a failed status code should say so, whatever the body is.
test('a non-200 reply with a body that is not JSON still reports its HTTP status', async () => {
  const d = desk()
  await liveClpr(d)
  const search = d.modes.resize(8)
  d.clpr[0].emit(result(2, '<html>Bad gateway</html>', 502))
  await expect(search).rejects.toThrow('Clpr returned HTTP 502; the Response tab shows what it sent.')
})

test('a response the page cannot render fails that search', async () => {
  const bad = result(2)
  const view: View[] = []
  const worker = new FixtureWorker<ClprRequest, ClprEvent>()
  const modes = startModes({
    gate: { allowed: true, reason: '' },
    pgWorker: () => new FixtureWorker(), clprWorker: () => worker,
    render: next => { view.push(next); if (view.at(-2)?.live !== bad && next.live === bad) throw new Error('cannot render') },
  })
  modes.run('world record'); worker.emit(ready); worker.emit(result(1)); await settled()
  const search = modes.resize(8)
  worker.emit(bad)
  await expect(search).rejects.toThrow('cannot render')
  expect(view.at(-1)).toMatchObject({ phase: 'live', status: 'The search failed. The Response tab shows what Clpr returned.' })
})

test('a failed search from the search button does not end live mode', async () => {
  const d = desk()
  await liveClpr(d)
  d.modes.run('second')
  d.clpr[0].emit(result(2, '{"error":"fixture"}', 500))
  await settled()
  expect(d.clpr[0].terminated).toBe(false)
  expect(d.view).toMatchObject({ mode: 'clpr', phase: 'live', canRun: true, status: 'The search failed. The Response tab shows what Clpr returned.' })
})

test('the Plan tab re-runs the last search on another number of clips', async () => {
  const d = desk()
  await liveClpr(d)
  void d.modes.resize(10008).catch(() => {})
  expect(d.clpr[0].sent.slice(1)).toEqual([{ ev: 'search', id: 2, words: 'world record', rows: 10008 }])
  expect(d.view.status).toBe(SEARCHING)
  d.clpr[0].emit(result(2, clips(['a']), 200, 10008))
  expect(d.view.status).toBe('1 of 10,008 clips matched, in 12.3 ms.')
  d.modes.run('clutch fight')
  d.clpr[0].emit(result(3))
  void d.modes.resize(508).catch(() => {})
  expect(d.clpr[0].sent.at(-1)).toEqual({ ev: 'search', id: 4, words: 'clutch fight', rows: 508 })
})

test('resize is refused when Clpr is not live', async () => {
  const d = desk()
  await expect(d.modes.resize(10008)).rejects.toThrow('Run a search first.')

  d.modes.startBenchmark()
  await expect(d.modes.resize(10008)).rejects.toThrow('Run a search first.')
  finishSql(d.pg[0])
  await expect(d.modes.resize(10008)).rejects.toThrow('Run a search first.')

  d.modes.run('world record')
  await expect(d.modes.resize(10008)).rejects.toThrow('Clpr is still starting. Try again in a moment.')
  expect(d.clpr[0].sent).toEqual([])
  d.clpr[0].emit(ready)
  d.clpr[0].emit(result(1))
  await settled()
  void d.modes.resize(10008).catch(() => {})
  expect(d.clpr[0].sent).toHaveLength(2)

  d.modes.stop()
  await expect(d.modes.resize(10008)).rejects.toThrow('Run a search first.')
  expect(d.clpr[0].sent).toHaveLength(2)
})

test('stopping Clpr returns to the recorded run, rejects its searches and ignores what the worker sends later', async () => {
  const d = desk()
  await liveClpr(d)
  const search = d.modes.resize(10008)
  d.modes.stop()
  await expect(search).rejects.toThrow('The search stopped.')
  expect(d.clpr[0].terminated).toBe(true)
  const stopped = d.view
  expect(stopped).toMatchObject({
    mode: 'recorded', phase: 'idle', about: 'search', live: null, canRun: true, canBenchmark: true, canStop: false,
    status: 'Stopped. The recorded search is shown again.',
  })
  expect(stopped.bench).toEqual(recordedBench())
  expect(stopped.session.status).toBe(RECORDED)
  d.clpr[0].emit(result(2))
  d.clpr[0].emit({ ev: 'progress', message: 'stale Clpr progress' })
  d.clpr[0].emit(ready)
  d.clpr[0].emit({ ev: 'error', message: 'stale Clpr failure' })
  d.clpr[0].fail('stale Clpr failure')
  vi.advanceTimersByTime(60_000)
  await settled()
  expect(d.view).toEqual(stopped)
  expect(d.clpr[0].sent).toHaveLength(2)
})

test('stopping while Clpr starts is not a failure', async () => {
  const d = desk()
  d.modes.run('world record')
  d.modes.stop()
  expect(d.clpr[0].terminated).toBe(true)
  expect(d.view).toMatchObject({ mode: 'recorded', phase: 'idle', canRun: true, canStop: false, status: 'Stopped. The recorded search is shown again.' })
  d.clpr[0].emit(ready)
  await settled()
  expect(d.view).toMatchObject({ mode: 'recorded', phase: 'idle' })
  expect(d.clpr[0].sent).toEqual([])
})

test('stopping during the first search is a cancellation, not a failure', async () => {
  const d = desk()
  d.modes.run('world record')
  d.clpr[0].emit(ready)
  d.modes.stop()
  await settled()
  expect(d.view).toMatchObject({ mode: 'recorded', phase: 'idle', canRun: true, status: 'Stopped. The recorded search is shown again.' })
  expect(console.info).not.toHaveBeenCalled()
})

// A failed request rejects with the worker's error; any other failure closes the client under it.
test.each([
  ['an error event', (worker: FixtureWorker<ClprRequest, ClprEvent>) => worker.emit({ ev: 'error', message: 'fixture failure' }), 'fixture failure', 'The search stopped.'],
  ['a worker that fails', (worker: FixtureWorker<ClprRequest, ClprEvent>) => worker.fail('fixture failure'), 'fixture failure', 'The search stopped.'],
  ['a request that fails', (worker: FixtureWorker<ClprRequest, ClprEvent>) => worker.emit({ ev: 'error', id: 2, message: 'fixture failure' }), 'fixture failure', 'fixture failure'],
  ['a worker script that does not load', (worker: FixtureWorker<ClprRequest, ClprEvent>) => worker.fail(''), 'The worker did not load', 'The search stopped.'],
])('Clpr fails on %s, keeps the recorded run and can be retried', async (_name, break_, why, rejection) => {
  const d = desk()
  await liveClpr(d)
  const search = d.modes.resize(10008)
  break_(d.clpr[0])
  await expect(search).rejects.toThrow(rejection)
  expect(d.clpr[0].terminated).toBe(true)
  expect(d.view).toMatchObject({
    mode: 'clpr', phase: 'failed', about: 'search', live: null, status: CLPR_FAILED,
    canRun: true, canBenchmark: true, canStop: false,
  })
  expect(d.view.bench).toEqual(recordedBench())
  expect(console.info).toHaveBeenCalledWith('Clpr is off:', why)
  await expect(d.modes.resize(10008)).rejects.toThrow('Run a search first.')
  const failed = d.view
  d.clpr[0].emit(ready)
  expect(d.view).toBe(failed)

  d.modes.run('world record')
  expect(d.clpr).toHaveLength(2)
  d.clpr[1].emit(ready)
  // Each worker's requests are numbered from 1; the old worker's reply to the same number does not count.
  expect(d.clpr[1].sent).toEqual([{ ev: 'search', id: 1, words: 'world record', rows: undefined }])
  const waiting = d.view
  d.clpr[0].emit(result(1, clips([])))
  expect(d.view).toBe(waiting)
  d.clpr[1].emit(result(1))
  expect(d.view).toMatchObject({ phase: 'live', status: MATCHED })
})

test('a Clpr that fails while starting ends its mode', () => {
  const d = desk()
  d.modes.run('world record')
  d.clpr[0].emit({ ev: 'error', message: 'download failed' })
  expect(d.clpr[0].terminated).toBe(true)
  expect(d.view).toMatchObject({ mode: 'clpr', phase: 'failed', status: CLPR_FAILED, canRun: true, canStop: false })
  expect(console.info).toHaveBeenCalledWith('Clpr is off:', 'download failed')
})

test('a first search that fails ends Clpr', async () => {
  const d = desk()
  d.modes.run('world record')
  d.clpr[0].emit(ready)
  d.clpr[0].emit(result(1, '{"error":"fixture"}', 500))
  expect(d.view.status).toBe('The search failed. The Response tab shows what Clpr returned.')
  await settled()
  expect(d.clpr[0].terminated).toBe(true)
  expect(d.view).toMatchObject({ mode: 'clpr', phase: 'failed', live: null, canRun: true, canStop: false, status: CLPR_FAILED })
  expect(console.info).toHaveBeenCalledWith('Clpr is off:', 'Error: Clpr returned HTTP 500; the Response tab shows what it sent.')
})

test('starting the benchmark during a Clpr search stops Clpr and ignores its replies', async () => {
  const d = desk()
  await liveClpr(d)
  const search = d.modes.resize(10008)
  d.modes.startBenchmark()
  await expect(search).rejects.toThrow('The search stopped.')
  expect(d.clpr[0].terminated).toBe(true)
  expect(d.view).toMatchObject({
    mode: 'benchmark', phase: 'starting', about: 'benchmark', live: null, status: 'Starting PostgreSQL in this tab.',
    canRun: true, canBenchmark: false, canStop: true,
  })
  const running = d.view
  d.clpr[0].emit(result(2))
  d.clpr[0].emit({ ev: 'progress', message: 'stale Clpr progress' })
  d.clpr[0].emit({ ev: 'error', message: 'stale Clpr failure' })
  expect(d.view).toBe(running)
  finishSql(d.pg[0])
  expect(d.view).toMatchObject({ mode: 'benchmark', phase: 'live', status: DONE })
})

test('running a search during the benchmark stops the benchmark and ignores its replies', () => {
  const d = desk()
  d.modes.startBenchmark()
  finishSql(d.pg[0])
  d.modes.run('world record')
  expect(d.pg[0].terminated).toBe(true)
  expect(d.view).toMatchObject({
    mode: 'clpr', phase: 'starting', about: 'search', status: 'Downloading Clpr and starting PostgreSQL in this tab.',
    canRun: false, canStop: true,
  })
  expect(d.view.bench).toEqual(recordedBench())
  const starting = d.view, heard = d.log.length
  finishSql(d.pg[0])
  d.pg[0].emit({ ev: 'error', message: 'stale failure after switching' })
  vi.advanceTimersByTime(2000)
  expect(d.view).toBe(starting)
  expect(d.log).toHaveLength(heard)
  expect(d.pg[0].sent).toEqual([])
  d.clpr[0].emit(ready)
  d.clpr[0].emit(result(1))
  expect(d.view).toMatchObject({ mode: 'clpr', phase: 'live', status: MATCHED })
})

test('restarting the benchmark replaces its worker', () => {
  const d = desk()
  d.modes.startBenchmark()
  d.modes.startBenchmark()
  expect(d.pg.map(worker => worker.terminated)).toEqual([true, false])
  finishSql(d.pg[0])
  expect(d.view.phase).toBe('starting')
  finishSql(d.pg[1])
  expect(d.view.phase).toBe('live')
})

test('closing the desk frees each worker, rejects what was pending and stops the statistics', async () => {
  const sql = desk()
  sql.modes.startBenchmark()
  finishSql(sql.pg[0])
  vi.advanceTimersByTime(1000)
  expect(sql.pg[0].sent).toEqual([{ ev: 'stats' }])
  const shown = sql.view
  sql.modes.close()
  expect(sql.pg[0].terminated).toBe(true)
  vi.advanceTimersByTime(5000)
  expect(sql.pg[0].sent).toEqual([{ ev: 'stats' }])
  // Closing leaves the view as it was.
  expect(sql.view).toBe(shown)

  const live = desk()
  await liveClpr(live)
  const pending = live.modes.resize(10008)
  live.modes.close()
  await expect(pending).rejects.toThrow('The search stopped.')
  expect(live.clpr[0].terminated).toBe(true)
})

// The first search of a stopped Clpr settles after the next one starts; it must not free the button.
test('stopping during the first search and running again keeps canRun off while Clpr starts', async () => {
  const d = desk()
  d.modes.run('world record')
  d.clpr[0].emit(ready)
  d.modes.stop()
  d.modes.run('again')
  await settled()
  expect(d.view).toMatchObject({ mode: 'clpr', phase: 'starting', canRun: false })
})

// The benchmark's status belongs beside the benchmark button, whatever the search button did meanwhile.
test('a refused or empty run during the benchmark does not move the benchmark status to the search', () => {
  const d = desk()
  d.modes.startBenchmark()
  d.modes.run(' ')
  d.pg[0].emit({ ev: 'ready', ms: 1, version: '18.6', step: .1 })
  expect(d.view).toMatchObject({ phase: 'starting', status: 'PostgreSQL 18.6 started in 1 ms. Adding clips.', about: 'benchmark' })
})
