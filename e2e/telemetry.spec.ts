import { test, expect } from './fixtures'

test.use({ reducedMotion: 'reduce' })
test('startup steps share the page Performance clock and database counters update', async ({ page }) => {
  await page.goto('/desk/')
  await page.getByRole('button', { name: 'Run the benchmark' }).click()
  await expect(page.locator('[data-desk]')).toHaveAttribute('data-pg', 'live', { timeout: 240_000 })
  for (const step of ['worker', 'postgres', 'schema', 'seed', 'index', 'benchmark-seq', 'benchmark-idx']) {
    const item = page.locator(`[data-step="${step}"]`)
    await expect(item).toHaveCount(1)
    const time = Number(await item.getAttribute('data-ms'))
    const mark = await page.evaluate(name => performance.getEntriesByName(`desk:${name}`)[0]?.startTime, step)
    expect(time).toBeGreaterThan(0); expect(time).toBeCloseTo(mark, 1)
  }
  const stats = page.locator('[data-db-stats]')
  await expect(stats).toContainText('50,008')
  await expect(stats).toContainText(/\d+\.\d+ MiB/)
  // The page asks for the database size once a second, and each ask is one more statement.
  const queries = stats.locator('dt').filter({ hasText: 'SQL statements' }).locator('+ dd')
  const initial = Number((await queries.textContent())!.replaceAll(',', ''))
  await expect.poll(async () => Number((await queries.textContent())!.replaceAll(',', ''))).toBeGreaterThan(initial + 2)
})
