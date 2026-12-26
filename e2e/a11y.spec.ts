import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { forEachScreen } from './helpers'

const BLOCKING_IMPACTS = new Set(['serious', 'critical'])

/**
 * Known findings awaiting a fix in src/, matched by rule AND exact node target
 * so the rule still fails anywhere else. Remove an entry once it is fixed.
 */
const KNOWN_ISSUES: readonly { rule: string; target: string }[] = []

function isKnownIssue(rule: string, target: string): boolean {
  return KNOWN_ISSUES.some((known) => known.rule === rule && known.target === target)
}

for (const colorScheme of ['light', 'dark'] as const) test(`no serious or critical axe violations on any screen, ${colorScheme}`, async ({ page }) => {
  await page.emulateMedia({ colorScheme })
  const blocking: string[] = []
  const reported: string[] = []
  await forEachScreen(page, async (screen) => {
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze()
    for (const violation of results.violations) {
      for (const node of violation.nodes) {
        const target = node.target.join(' ')
        const line = `[${screen}] ${violation.impact} ${violation.id} (${violation.help}): ${target}`
        if (BLOCKING_IMPACTS.has(violation.impact ?? '') && !isKnownIssue(violation.id, target)) blocking.push(line)
        else reported.push(line)
      }
    }
  })
  // Moderate/minor findings and known issues are reported, not failed on.
  if (reported.length) test.info().annotations.push({ type: 'axe (not failing)', description: reported.join('\n') })
  expect(blocking, 'serious/critical axe violations').toEqual([])
})
