import { expect, test, type Locator } from '@playwright/test'
import { expectDraft, forEachScreen, importCube, loadSampleSphere, openWorkspace, panel } from './helpers'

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

test('the panel scrolls, never the page', async ({ page }) => {
  const overflow: string[] = []
  await forEachScreen(page, async (screen) => {
    const extra = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)
    if (extra > 0) overflow.push(`${screen}: ${extra} px`)
  })
  expect(overflow, 'screens with vertical page scroll').toEqual([])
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

test('a long part name stays clear of the cut direction', async ({ page }) => {
  await openWorkspace(page)
  await importCube(page, 'rear-suspension-upright-left-hand-revision-07-final-export.stl')
  const name = page.getByRole('heading', { level: 1 })
  const direction = page.getByRole('radiogroup', { name: 'Cut across' })
  for (const width of [1440, 1150, 1000, 930]) {
    await page.setViewportSize({ width, height: 900 })
    const a = (await name.boundingBox())!
    const b = (await direction.boundingBox())!
    expect(a.x + a.width <= b.x || a.y + a.height <= b.y, `${width} px wide`).toBe(true)
  }
})
