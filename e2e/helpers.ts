import { expect, type Locator, type Page } from '@playwright/test'

/** Final verdicts (`summarizeValidation` in src/utils/validation-summary.ts). */
export const FINAL_VERDICT = /^(All checks passed|Passed with warnings|\d+ of \d+ checks failed)$/

/** Open the app and wait for the workspace to finish restoring preferences. */
export async function openWorkspace(page: Page): Promise<void> {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Fill a part with a printable lattice' })).toBeVisible()
}

/** Everything that shapes the lattice, over the next action. */
export function panel(page: Page): Locator {
  return page.getByRole('region', { name: 'Lattice settings' })
}

export function partTitle(page: Page): Locator {
  return page.getByRole('heading', { level: 1 })
}

export async function openMenu(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'OpenLattice3D menu' }).click()
  const menu = page.getByRole('dialog', { name: 'Menu' })
  await expect(menu).toBeVisible()
  return menu
}

/** A sample on the start screen: the 50 mm sphere. */
export async function loadSampleSphere(page: Page): Promise<void> {
  await page.getByRole('group', { name: 'Sample parts' }).getByRole('button', { name: 'Sphere' }).click()
  await expect(partTitle(page)).toHaveText('Sphere R=25mm')
}

/** The live draft of the current settings is on the stage. */
export async function expectDraft(page: Page): Promise<void> {
  await expect(page.getByRole('group', { name: 'Lattice in numbers' })).toContainText('≈', { timeout: 30_000 })
}

/** Generate at the coarsest detail and wait for the checks. */
export async function generateCoarse(page: Page): Promise<void> {
  await panel(page).getByRole('slider', { name: 'Detail' }).fill('0')
  await panel(page).getByRole('button', { name: /^Generate (full detail|anyway)$/ }).click()
  await expect(panel(page).getByRole('button', { name: /^Export 3MF/ })).toBeVisible({ timeout: 60_000 })
  await expect(verdict(page)).toHaveText(FINAL_VERDICT, { timeout: 60_000 })
}

export function verdict(page: Page): Locator {
  return panel(page).locator('#validation-panel').getByRole('heading', { level: 2 })
}

/**
 * A closed, outward-wound 20 mm cube as a binary STL: 80-byte header,
 * uint32 triangle count, then per triangle a normal, three vertices and a
 * uint16 attribute word (50 bytes).
 */
export function binaryStlCube(size = 20): Buffer {
  const s = size
  const v = [
    [0, 0, 0], [s, 0, 0], [s, s, 0], [0, s, 0],
    [0, 0, s], [s, 0, s], [s, s, s], [0, s, s],
  ]
  const faces: [number, number, number][] = [
    [0, 2, 1], [0, 3, 2], // -Z
    [4, 5, 6], [4, 6, 7], // +Z
    [0, 1, 5], [0, 5, 4], // -Y
    [3, 7, 6], [3, 6, 2], // +Y
    [0, 4, 7], [0, 7, 3], // -X
    [1, 2, 6], [1, 6, 5], // +X
  ]
  const buffer = Buffer.alloc(84 + faces.length * 50)
  buffer.write('openlattice3d e2e cube', 0, 'ascii')
  buffer.writeUInt32LE(faces.length, 80)
  faces.forEach((face, index) => {
    const offset = 84 + index * 50
    const [a, b, c] = face.map((i) => v[i])
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
    const w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]
    const length = Math.hypot(n[0], n[1], n[2]) || 1
    const values = [...n.map((x) => x / length), ...a, ...b, ...c]
    values.forEach((value, k) => buffer.writeFloatLE(value, offset + k * 4))
    buffer.writeUInt16LE(0, offset + 48)
  })
  return buffer
}

/** Import the generated cube through the hidden model picker. */
export async function importCube(page: Page, name = 'e2e-cube.stl'): Promise<void> {
  await page.locator('input[type="file"][accept*=".stl"]').first().setInputFiles({
    name,
    mimeType: 'model/stl',
    buffer: binaryStlCube(),
  })
  await expect(partTitle(page)).toHaveText(name)
}

/** Open every fold, the ones inside others included. */
export async function openFolds(within: Locator): Promise<void> {
  const closed = within.locator('details:not([open]) > summary').filter({ visible: true })
  while (await closed.count() > 0) await closed.first().click()
}

/** Visit every state of the page: empty, a part with its settings open, marking, comparing, the menu, a result. */
export async function forEachScreen(page: Page, visit: (screen: string) => Promise<void>): Promise<void> {
  await openWorkspace(page)
  await visit('start')
  await importCube(page)
  await expectDraft(page)
  await visit('part')

  await openFolds(panel(page))
  await visit('all settings open')
  await panel(page).getByRole('group', { name: 'Paint brush' }).getByRole('button', { name: 'Solid' }).click()
  await visit('marking faces')
  await page.getByRole('button', { name: 'Done' }).click()

  await page.getByRole('button', { name: 'Compare lattices' }).click()
  // All twelve are waited for in workflow.spec.ts.
  await expect(page.getByText(/^[1-9]\d* of 12 previews ready$/)).toBeAttached({ timeout: 60_000 })
  await visit('comparison')
  await panel(page).getByRole('button', { name: /^Use / }).click()

  const menu = await openMenu(page)
  await visit('menu')
  await openFolds(menu)
  await visit('menu, all open')
  await page.keyboard.press('Escape')

  await generateCoarse(page)
  await openFolds(panel(page))
  await visit('result')
}
