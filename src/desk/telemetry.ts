import type { PgEvent } from './pg-protocol'

/** The benchmark's startup timeline and database counters, written into the page's `[data-boot-log]`
 *  list and `[data-db-stats]` list. Worker timestamps are translated to the page clock, matching
 *  `desk:` marks in the Performance panel. */
export function startTelemetry(): (event: PgEvent) => void {
  const log = document.querySelector<HTMLOListElement>('[data-boot-log]')!
  const stats = document.querySelector<HTMLDListElement>('[data-db-stats]')!
  const fields = new Map<string, HTMLElement>()
  stats.replaceChildren()
  for (const label of ['PostgreSQL', 'Clip rows', 'Database size', 'SQL statements']) {
    const dt = document.createElement('dt'), dd = document.createElement('dd')
    dt.textContent = label; dd.textContent = 'not started'; fields.set(label, dd); stats.append(dt, dd)
  }
  const set = (key: string, value: string) => { fields.get(key)!.textContent = value }
  const seen = new Set<string>()
  function record(step: string, text: string, at: number) {
    if (seen.has(step)) return
    seen.add(step)
    const elapsed = Math.max(0, at)
    performance.mark(`desk:${step}`, { startTime: elapsed })
    const item = document.createElement('li'), time = document.createElement('span')
    item.dataset.step = step; item.dataset.ms = String(elapsed)
    time.textContent = `+${Math.round(elapsed).toLocaleString('en-US')} ms `
    item.append(time, text); log.append(item)
  }
  return (event) => {
    const at = event.at === undefined ? performance.now() : event.at - performance.timeOrigin
    switch (event.ev) {
      case 'worker': record('worker', 'Worker started', at); break
      case 'ready': set('PostgreSQL', event.version); record('postgres', `PostgreSQL ${event.version} ready (${Math.round(event.ms)} ms)`, at); break
      case 'schema': record('schema', `Table created (${Math.round(event.ms)} ms)`, at); break
      case 'seed': set('Clip rows', event.rows.toLocaleString('en-US')); record('seed', `Added ${event.rows.toLocaleString('en-US')} generated clips (${Math.round(event.ms)} ms)`, at); break
      case 'index': record('index', `Index built (${Math.round(event.ms)} ms)`, at); break
      case 'bench': record(`benchmark-${event.kind}`, `${event.kind === 'seq' ? 'Timed without the index' : 'Timed with the index'}`, at); break
      case 'stats': set('Database size', `${(event.bytes / 1024 / 1024).toFixed(2)} MiB`); set('SQL statements', event.queries.toLocaleString('en-US')); break
      case 'error': record('postgres-error', 'PostgreSQL could not start; showing the recorded times', at); set('PostgreSQL', 'unavailable'); break
    }
  }
}
