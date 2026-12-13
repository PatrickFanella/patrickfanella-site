import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { recordedLiveGate, recording } from './recording-policy'
import type { PgEvent } from '../src/desk/pg-protocol'
import type { ClprEvent } from '../src/desk/clpr-protocol'

// What needs a real page: that each view of src/desk/pane-modes.ts reaches the buttons, the status
// lines, the psql text, the timing bars and the inspector. The modes themselves (every transition,
// status line and stale-reply rule) are tested directly in src/desk/pane-modes.test.ts.
// Fixture workers, not benchmark/performance evidence. Real PostgreSQL and Clpr remain covered by
// desk.spec.ts and clpr.spec.ts.
declare global {
  interface Window { deskWorkers: { emit(data: unknown): void; fail(): void; terminated: boolean }[] }
}
test.use({ reducedMotion: 'reduce' })
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.deskWorkers = []
    class FixtureWorker {
      onmessage: ((event: MessageEvent) => void) | null = null
      onerror: ((event: ErrorEvent) => void) | null = null
      terminated = false
      constructor() { window.deskWorkers.push(this) }
      postMessage() {}
      terminate() { this.terminated = true }
      // Deliberately allow late delivery to exercise a queued callback after termination.
      emit(data: unknown) { this.onmessage?.({ data } as MessageEvent) }
      fail() { this.onerror?.(new ErrorEvent('error', { message: 'fixture worker failed', cancelable: true })) }
    }
    window.Worker = FixtureWorker as unknown as typeof Worker
  })
  await page.goto('/desk/')
})
async function emit(page: Page, index: number, event: PgEvent | ClprEvent) {
  await page.evaluate(({ index, event }) => window.deskWorkers[index].emit(event), { index, event })
}
const run = { plan: ['Index Scan using idx_clips_search_vector', 'Execution Time: 2.0 ms'], exec: 2, runs: 5, batches: [1, 2, 3] }
async function finishSql(page: Page, index: number) {
  await emit(page, index, { ev: 'ready', ms: 1, version: '18.6', step: .1 })
  await emit(page, index, { ev: 'seed', ms: 1, rows: 50008 })
  await emit(page, index, { ev: 'bench', kind: 'seq', run: { ...run, exec: 10, plan: ['Seq Scan on clips'] } })
  await emit(page, index, { ev: 'index', ms: 1 })
  await emit(page, index, { ev: 'bench', kind: 'idx', run, rows: [], total: 0 })
}

test('the benchmark view reaches its button, status line, timing bars and psql output', async ({ page }) => {
  const desk = page.locator('[data-desk]'), status = page.locator('[data-bench-status]')
  const out = page.locator('.psql-out'), inspector = page.locator('[data-inspector]')
  const start = page.getByRole('button', { name: 'Run the benchmark' }), stop = page.getByRole('button', { name: 'Stop the benchmark' })
  expect(await page.evaluate(() => window.deskWorkers.length)).toBe(0)
  await expect(inspector).toBeVisible(); await expect(page.locator('.bench')).toBeVisible()
  await expect(page.locator('[data-pg-note]')).toHaveText('Recorded earlier. Run the benchmark to measure it in this tab.')
  await expect(stop).toBeHidden()

  await start.click()
  await expect(desk).toHaveAttribute('data-pg', 'starting')
  await expect(status).toHaveText('Starting PostgreSQL in this tab.')
  await expect(start).toBeDisabled(); await expect(stop).toBeVisible()
  await expect(out).toContainText('-- recorded run, 14 Nov 2026. Starting PostgreSQL in this tab.')
  await emit(page, 0, { ev: 'ready', ms: 1, version: '18.6', step: .1 })
  await expect(out).toContainText('-- recorded run, 14 Nov 2026. PostgreSQL 18.6 started in 1 ms. Adding clips.')
  await expect(out).not.toContainText('Starting PostgreSQL')
  await finishSql(page, 0)
  await expect(desk).toHaveAttribute('data-pg', 'live')
  await expect(page.locator('[data-pg-cap]')).toHaveText('Measured in this tab, median of 3 batches')
  await expect(status).toHaveText('Done. Measured on 50,008 generated clips in this tab.')
  await expect(page.locator('[data-clpr-status]')).toHaveText('')
  await expect(start).toBeEnabled()

  // The button hides itself; keyboard focus moves to the status line, not to the body.
  await stop.focus()
  await page.keyboard.press('Enter')
  await expect(status).toHaveText('Benchmark stopped. These are the recorded times again.')
  await expect(status).toBeFocused()
  await expect(desk).toHaveAttribute('data-pg', 'idle')
  await expect(stop).toBeHidden()
  await expect(page.locator('[data-pg-cap]')).toHaveText('Recorded 14 Nov 2026')
  expect(await page.evaluate(() => window.deskWorkers.map(worker => worker.terminated))).toEqual([true])
})

test('the search view reaches the form, its status line and the inspector', async ({ page }) => {
  test.skip(!recordedLiveGate.allowed, recordedLiveGate.reason)
  const desk = page.locator('[data-desk]'), status = page.locator('[data-clpr-status]'), inspector = page.locator('[data-inspector]')
  const input = page.getByRole('textbox', { name: 'Search the sample clips' })
  const run = page.getByRole('button', { name: 'Run search' }), stop = page.getByRole('button', { name: 'Stop the search' })
  await expect(page.locator('[data-inspector-recording]')).toContainText('this is a search recorded on')
  await expect(input).toHaveValue('world record')

  await input.fill('   '); await run.click()
  await expect(status).toHaveText('Type a word to search for.')
  expect(await page.evaluate(() => window.deskWorkers.length)).toBe(0)

  await input.fill('world record')
  await run.focus(); await page.keyboard.press('Enter')
  await expect(desk).toHaveAttribute('data-clpr', 'starting')
  await expect(status).toHaveText('Downloading Clpr and starting PostgreSQL in this tab.')
  await expect(run).toBeDisabled(); await expect(stop).toBeVisible()
  await expect(status).toBeFocused()
  await emit(page, 0, { ev: 'ready', migrations: 155, rows: 8, version: '18.6' })
  await expect(status).toHaveText('Searching for “world record”.')
  const result = structuredClone(recording.results[0])
  await emit(page, 0, { ...result, id: 1 })
  await expect(desk).toHaveAttribute('data-clpr', 'live')
  await expect(status).toHaveText(/^2 of 8 clips matched, in \d+\.\d ms\.$/)
  await expect(inspector).toHaveAttribute('data-mode', 'live')
  await expect(page.locator('[data-inspector-recording]')).toBeHidden()
  await expect(page.locator('[data-inspector-request]')).toContainText('8 sample clips, run in this tab')
  await expect(run).toBeEnabled()

  await input.fill('world record again'); await input.press('Enter')
  await expect(status).toHaveText('Searching for “world record again”.')
  await emit(page, 0, { ...result, id: 2 })
  await expect(status).toHaveText(/^2 of 8 clips matched/)

  // Starting the benchmark ends the search: the inspector goes back to its recorded run.
  await page.getByRole('button', { name: 'Run the benchmark' }).click()
  await expect(desk).toHaveAttribute('data-clpr', 'idle')
  await expect(desk).toHaveAttribute('data-pg', 'starting')
  await expect(inspector).toHaveAttribute('data-mode', 'recorded')
  await expect(page.locator('[data-inspector-recording]')).toBeVisible()
  await expect(stop).toBeHidden()
  await page.getByRole('button', { name: 'Stop the benchmark' }).click()
  expect(await page.evaluate(() => window.deskWorkers.map(worker => worker.terminated))).toEqual([true, true])
})
