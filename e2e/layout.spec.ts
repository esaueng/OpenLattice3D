import { expect, test, type Locator } from '@playwright/test'
import { expectDraft, forEachScreen, loadSampleSphere, openWorkspace, panel } from './helpers'

// Tagged @mobile so it runs in both projects: desktop 1440×900 and iPhone 13.
test('no horizontal page scroll on any screen @mobile', async ({ page }) => {
  const overflow: string[] = []
  await forEachScreen(page, async (screen) => {
    const metrics = await page.evaluate(() => {
      const root = document.documentElement
      window.scrollTo({ left: 10_000, behavior: 'instant' })
      const scrolledX = window.scrollX
      window.scrollTo({ left: 0, behavior: 'instant' })
      return {
        viewport: root.clientWidth,
        rootScrollWidth: root.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        scrolledX,
      }
    })
    if (metrics.scrolledX > 0 || metrics.rootScrollWidth > metrics.viewport || metrics.bodyScrollWidth > metrics.viewport) {
      overflow.push(`${screen}: ${JSON.stringify(metrics)}`)
    }
  })
  expect(overflow, 'screens with horizontal page scroll').toEqual([])
})

test('the part, its numbers and the next action fit a phone in that order @mobile', async ({ page }) => {
  await openWorkspace(page)
  await loadSampleSphere(page)
  await expectDraft(page)
  const top = async (locator: Locator) => {
    const box = await locator.boundingBox()
    expect(box).not.toBeNull()
    return box!.y
  }
  const canvas = page.locator('.stage-canvas canvas')
  const action = panel(page).getByRole('button', { name: 'Generate full detail' })
  if ((page.viewportSize()?.width ?? 0) < 860) {
    expect(await top(canvas)).toBeLessThan(await top(page.getByRole('group', { name: 'View' })))
    expect(await top(page.getByRole('group', { name: 'View' }))).toBeLessThan(await top(page.getByRole('group', { name: 'Lattice in numbers' })))
  }
  // Once the settings are in view the action stays with them.
  await panel(page).getByRole('heading', { name: 'Skin' }).scrollIntoViewIfNeeded()
  await expect(action).toBeInViewport()
})
