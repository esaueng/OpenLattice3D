import { expect, test } from '@playwright/test'
import { loadSampleSphere, openMenu, openWorkspace } from './helpers'

test('light and dark: follows the system, then the choice, which survives a reload', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await openWorkspace(page)
  const root = page.locator('html')
  await expect(root).toHaveAttribute('data-theme', 'light')
  await page.getByRole('button', { name: 'Switch to dark mode' }).click()
  await expect(root).toHaveAttribute('data-theme', 'dark')
  await page.reload()
  await expect(page.getByRole('button', { name: 'Switch to light mode' })).toBeVisible()
  await expect(root).toHaveAttribute('data-theme', 'dark')
})

test('a chosen backdrop holds in both themes, and can be given back', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await openWorkspace(page)
  await loadSampleSphere(page)
  const backdrop = () => page.locator('.stage').evaluate((stage) => getComputedStyle(stage).backgroundColor)
  const dark = await backdrop()
  let menu = await openMenu(page)
  await menu.getByLabel('Backdrop').fill('#336699')
  await page.keyboard.press('Escape')
  expect(await backdrop()).toBe('rgb(51, 102, 153)')
  await page.getByRole('button', { name: 'Switch to light mode' }).click()
  expect(await backdrop()).toBe('rgb(51, 102, 153)')
  await page.getByRole('button', { name: 'Switch to dark mode' }).click()
  menu = await openMenu(page)
  await menu.getByRole('button', { name: 'Reset' }).click()
  expect(await backdrop()).toBe(dark)
})
