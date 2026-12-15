import { test, expect } from './fixtures'

test('Work with me submits a project inquiry and keeps the email link', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await page.route('**/contact/inquiry', async (route) => {
    expect(route.request().method()).toBe('POST')
    expect(route.request().postDataJSON()).toMatchObject({
      name: 'Reader',
      email: 'reader@example.test',
      message: 'Project inquiry',
      website: '',
    })
    await route.fulfill({ json: { accepted: true } })
  })
  await page.goto('/contact/')
  await expect(page.locator('.contact-email a')).toHaveAttribute('href', /^mailto:/)
  await page.getByLabel('Your name').fill('Reader')
  await page.getByLabel('Email', { exact: true }).fill('reader@example.test')
  await page.getByLabel('What are you working on?').fill('Project inquiry')
  await page.getByRole('button', { name: 'Send inquiry' }).click()
  await expect(page.locator('.form-result')).toContainText('I received your inquiry')
  await expect(page.getByLabel('Your name')).toHaveValue('')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})
