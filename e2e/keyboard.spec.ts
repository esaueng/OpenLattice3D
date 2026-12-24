import { expect, test, type Locator } from '@playwright/test'
import { expectDraft, loadSampleSphere, openWorkspace, panel } from './helpers'

async function checkedName(group: Locator): Promise<string> {
  const checked = group.getByRole('radio', { checked: true })
  await expect(checked).toHaveCount(1)
  return (await checked.getAttribute('aria-label')) ?? ''
}

test('lattice picker is one tab stop and arrow keys move the selection', async ({ page }) => {
  await openWorkspace(page)
  await loadSampleSphere(page)

  const group = panel(page).getByRole('radiogroup', { name: 'Lattice type' })
  const radios = group.getByRole('radio')
  await expect(radios).toHaveCount(12)

  // Exactly one option is in the tab order, and it is the checked one.
  const tabStops = group.locator('[role="radio"][tabindex="0"]')
  await expect(tabStops).toHaveCount(1)
  await expect(tabStops).toHaveAttribute('aria-checked', 'true')

  const first = group.getByRole('radio').first()
  const second = group.getByRole('radio').nth(1)
  const last = group.getByRole('radio').last()

  await group.getByRole('radio', { checked: true }).focus()
  await page.keyboard.press('Home')
  await expect(first).toBeFocused()
  await expect(first).toHaveAttribute('aria-checked', 'true')

  await page.keyboard.press('ArrowRight')
  await expect(second).toBeFocused()
  await expect(second).toHaveAttribute('aria-checked', 'true')
  await expect(first).toHaveAttribute('aria-checked', 'false')
  await expect(second).toHaveAttribute('tabindex', '0')
  await expect(first).toHaveAttribute('tabindex', '-1')

  await page.keyboard.press('ArrowDown')
  await expect(group.getByRole('radio').nth(2)).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowLeft')
  await expect(first).toBeFocused()
  await expect(first).toHaveAttribute('aria-checked', 'true')

  // Left from the first option wraps to the last.
  await page.keyboard.press('ArrowLeft')
  await expect(last).toBeFocused()
  await expect(last).toHaveAttribute('aria-checked', 'true')
  const selected = await checkedName(group)

  // Tab leaves the group in one step; Shift+Tab comes back to the checked option.
  await page.keyboard.press('Tab')
  expect(await group.evaluate((el) => el.contains(document.activeElement))).toBe(false)
  await page.keyboard.press('Shift+Tab')
  await expect(last).toBeFocused()
  expect(await checkedName(group)).toBe(selected)
  await expect(tabStops).toHaveCount(1)
})

test('the cut and the camera move from the keyboard', async ({ page }) => {
  await openWorkspace(page)
  await loadSampleSphere(page)
  await expectDraft(page)

  const cut = page.getByRole('slider', { name: 'Cut position along Y' })
  await expect(cut).toHaveAttribute('aria-valuetext', '25.0 mm')
  await cut.focus()
  await page.keyboard.press('ArrowRight')
  await expect(cut).toHaveAttribute('aria-valuetext', '25.5 mm')
  await page.keyboard.press('PageDown')
  await expect(cut).toHaveAttribute('aria-valuetext', '20.5 mm')
  await page.keyboard.press('End')
  await expect(cut).toHaveAttribute('aria-valuetext', '50.0 mm')

  // Turning the camera moves the handle, which sits on the part.
  const place = () => cut.evaluate((element) => (element as HTMLElement).style.transform)
  const before = await place()
  await page.locator('.stage-canvas').focus()
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await expect.poll(place).not.toBe(before)
})

test('number keys switch the view, but not while a number is typed', async ({ page }) => {
  await openWorkspace(page)
  await loadSampleSphere(page)
  const view = (name: string) => page.getByRole('group', { name: 'View' }).getByRole('button', { name })
  await expect(view('Cut open')).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('3')
  await expect(view('X-ray')).toHaveAttribute('aria-pressed', 'true')
  await panel(page).getByLabel('Cell size', { exact: true }).fill('12')
  await expect(view('X-ray')).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Enter')
  await expect(panel(page).getByLabel('Cell size', { exact: true })).toHaveValue('12')
})
