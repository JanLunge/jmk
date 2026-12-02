import { expect, test } from '@playwright/test'

test('the typing test is open to any keyboard from the first screen', async ({ page }) => {
  await page.goto('/')
  await page.click('[data-test=rail-tester]')
  await expect(page.locator('[data-test=tester] [data-test=typing-test]')).toBeVisible()
  await expect(page.locator('[data-test=test-any]')).toBeVisible()
  // No keyboard is open: nothing leads back to an editor.
  await expect(page.locator('[data-test=test-close]')).toHaveCount(0)

  await page.click('[data-test=test-mode-0]')
  await page.keyboard.type('pog')
  await expect(page.locator('[data-test=test-free]')).toContainText('pog')
  // A key held lights up on the keyboard drawn for it.
  await page.keyboard.down('KeyA')
  await expect(page.locator('[data-test=test-board] .key.pressed')).toHaveCount(1)
  await page.keyboard.up('KeyA')
  await expect(page.locator('[data-test=test-board] .key.pressed')).toHaveCount(0)

  await page.click('[data-test=rail-home]')
  await expect(page.locator('[data-test=tester]')).toHaveCount(0)
})
