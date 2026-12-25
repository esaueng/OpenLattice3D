import { expect, test, type Page } from '@playwright/test'
import { binaryStlCube, generateCoarse, importCube, openWorkspace, panel, partTitle } from './helpers'

const FILE_NAME = 'e2e-cube.stl'

async function expectCubeImported(page: Page) {
  await expect(partTitle(page)).toHaveText(FILE_NAME)
  const facts = panel(page).locator('dl.facts')
  await expect(facts).toContainText(FILE_NAME)
  // 20 mm cube: 12 triangles, 8 shared vertices, closed. Millimetres are kept as-is.
  await expect(facts).toContainText(/Triangles\s*12(?!\d)/)
  await expect(facts).toContainText(/Vertices\s*8(?!\d)/)
  await expect(facts).toContainText(/Watertight\s*Yes/)
  await expect(facts).toContainText(/Manifold\s*Yes/)
  await expect(facts).toContainText(/20(\.0+)?\s*×\s*20(\.0+)?\s*×\s*20(\.0+)?/)
}

test('imports a binary STL through the file input', async ({ page }) => {
  await openWorkspace(page)
  // The hidden model picker behind "Open a part"; set its files directly.
  await importCube(page, FILE_NAME)
  await expectCubeImported(page)
})

test('imports a STEP part and fetches its reader only then', async ({ page }) => {
  const fetched: string[] = []
  page.on('request', (request) => { if (request.url().includes('remus')) fetched.push(request.url()) })
  await openWorkspace(page)
  await page.getByRole('button', { name: 'Try a sample' }).click()
  await expect(partTitle(page)).toHaveText('Sphere R=25mm')
  expect(fetched).toEqual([])

  // Hold the reader back, as a slow connection would.
  let deliver = () => {}
  const held = new Promise<void>((resolve) => { deliver = resolve })
  await page.route(/remus.*\.wasm/, async (route) => { await held; await route.continue() })
  await page.locator('input[type="file"][accept*=".step"]').first().setInputFiles('src/workers/step/__tests__/fixtures/bored-plate.step')
  await expect(page.getByRole('status').filter({ hasText: 'Reading bored-plate.step' })).toBeVisible()
  deliver()
  await expect(partTitle(page)).toHaveText('bored-plate.step')
  await expect(page.getByText('Reading bored-plate.step')).toBeHidden()
  const facts = panel(page).locator('dl.facts')
  await expect(facts).toContainText(/40(\.0+)?\s*×\s*24(\.0+)?\s*×\s*10(\.0+)?/)
  await expect(facts).toContainText(/Watertight\s*Yes/)
  await expect(facts).toContainText(/Manifold\s*Yes/)
  expect(fetched).toHaveLength(1)
  await generateCoarse(page)
  // Visitors get a copy of the reader, so its licenses are served with it.
  expect(await (await page.request.get('/licenses.txt')).text()).toContain('/licenses/remus/NOTICE.txt')
  for (const name of ['LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES']) {
    expect(await (await page.request.get(`/licenses/remus/${name}.txt`)).text(), name).toContain('Apache')
  }
})

test('imports a binary STL dropped onto the page', async ({ page }) => {
  await openWorkspace(page)
  const bytes = [...binaryStlCube()]
  await page.evaluate(({ bytes, name }) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([new Uint8Array(bytes)], name, { type: 'model/stl' }))
    const target = document.querySelector('main') ?? document.body
    for (const type of ['dragenter', 'dragover']) {
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }))
    }
  }, { bytes, name: FILE_NAME })
  // The drop overlay is shown while files hover over the page.
  await expect(page.getByText('Drop a STEP, STL, 3MF or OBJ to import it')).toBeVisible()

  await page.evaluate(({ bytes, name }) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([new Uint8Array(bytes)], name, { type: 'model/stl' }))
    const target = document.querySelector('main') ?? document.body
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
  }, { bytes, name: FILE_NAME })

  await expect(page.getByText('Drop a STEP, STL, 3MF or OBJ to import it')).toBeHidden()
  await expectCubeImported(page)
})
