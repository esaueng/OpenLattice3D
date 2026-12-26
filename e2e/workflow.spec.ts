import { expect, test } from '@playwright/test'
import { expectDraft, generateCoarse, loadSampleSphere, openMenu, openWorkspace, panel, partTitle, verdict } from './helpers'

test('sample sphere generates, validates and exports a non-empty STL', async ({ page }) => {
  await openWorkspace(page)
  await loadSampleSphere(page)
  await generateCoarse(page)

  const exportStl = panel(page).getByRole('button', { name: /^Export STL( anyway)?$/ })
  const downloadPromise = page.waitForEvent('download')
  await exportStl.click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toMatch(/\.stl$/)

  const chunks: Buffer[] = []
  for await (const chunk of await download.createReadStream()) chunks.push(chunk as Buffer)
  const stl = Buffer.concat(chunks)
  // Binary STL: 80-byte header, uint32 triangle count, 50 bytes per triangle.
  expect(stl.length).toBeGreaterThan(84)
  const triangles = stl.readUInt32LE(80)
  expect(triangles).toBeGreaterThan(0)
  expect(stl.length).toBe(84 + triangles * 50)
})

test('generation runs in the WebAssembly kernel, not its fallback', async ({ page }) => {
  const kernels: number[] = []
  const workers = new Set<string>()
  page.on('response', (response) => {
    if (/lattice-kernel.*\.wasm$/.test(response.url())) kernels.push(response.status())
    const worker = response.url().match(/\/([\w-]+-worker)-[^/]*\.js$/)
    if (worker) workers.add(worker[1])
  })
  await openWorkspace(page)
  await loadSampleSphere(page)
  await generateCoarse(page)
  expect(kernels.length).toBeGreaterThan(0)
  expect(kernels.every((status) => status === 200)).toBe(true)
  expect(workers).toContain('kernel-tile-worker')
  // The TypeScript path would have started these instead.
  expect(workers).not.toContain('lattice-tile-worker')
})

test('loading a sample over a result asks first, and "Keep current model" keeps it', async ({ page }) => {
  await openWorkspace(page)
  await loadSampleSphere(page)
  await generateCoarse(page)

  const menu = await openMenu(page)
  await menu.getByRole('group', { name: 'Sample parts' }).getByRole('button', { name: /Cube/ }).click()

  const prompt = page.getByRole('alertdialog', { name: /Replace Sphere R=25mm with/ })
  await expect(prompt).toBeVisible()
  await expect(prompt).toContainText('the generated lattice')
  const keep = prompt.getByRole('button', { name: 'Keep current model' })
  await expect(keep).toBeFocused()
  await keep.click()

  await expect(prompt).toBeHidden()
  await expect(partTitle(page)).toHaveText('Sphere R=25mm')
  // The result survived.
  await expect(verdict(page)).toBeVisible()
})

test('the live draft follows the settings, and a full result gives way to it', async ({ page }) => {
  await openWorkspace(page)
  await loadSampleSphere(page)
  await expectDraft(page)
  const numbers = page.getByRole('group', { name: 'Lattice in numbers' })
  const weight = numbers.locator('.number.is-big strong')
  const thin = await weight.textContent()
  await panel(page).getByLabel('Wall', { exact: true }).fill('3')
  await page.keyboard.press('Enter')
  await expect(weight).not.toHaveText(thin!, { timeout: 30_000 })

  await generateCoarse(page)
  await expect(numbers).not.toContainText('≈')
  await panel(page).getByLabel('Wall', { exact: true }).fill('2')
  await page.keyboard.press('Enter')
  await expect(verdict(page)).toHaveText('Checks are out of date')
  await expectDraft(page)
  await expect(panel(page).getByRole('button', { name: 'Generate full detail' })).toBeVisible()
  // The older full lattice can still be taken away.
  await expect(panel(page).getByRole('button', { name: /^Export (previous 3MF|3MF anyway)$/ })).toBeVisible()
})

test('the comparison shows twelve lattices and hands over the one that is picked', async ({ page }) => {
  await openWorkspace(page)
  await loadSampleSphere(page)
  await page.getByRole('button', { name: 'Compare lattices' }).click()
  const tiles = page.getByRole('group', { name: 'Lattices on this part' }).getByRole('button')
  await expect(tiles).toHaveCount(12)
  const title = await page.getByRole('heading', { level: 1 }).boundingBox()
  const firstTile = await tiles.first().boundingBox()
  expect(title!.y + title!.height, 'the title ends above the tiles').toBeLessThanOrEqual(firstTile!.y)
  await expect(page.getByText('All previews ready')).toBeAttached({ timeout: 60_000 })
  for (const tile of await tiles.all()) await expect(tile).toContainText(/≈ [\d.]+ g, \d+% filled/)

  await tiles.filter({ hasText: 'BCC' }).click()
  await panel(page).getByRole('button', { name: 'Use BCC' }).click()
  await expect(panel(page).getByRole('radio', { name: 'BCC' })).toBeChecked()
  await expect(page.getByRole('button', { name: 'Compare lattices' })).toHaveAttribute('aria-pressed', 'false')
  await expectDraft(page)
})
