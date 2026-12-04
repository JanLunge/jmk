// A split keyboard with one controller: two banks of keys on one board, set
// up as two halves so rows and letters run across the gap.
import { expect, test, type Page } from '@playwright/test'
import { openDemo, probingSettled, special, tap, transitionsDone, typed, virtualKeys } from './helpers'

/** The position of the leftmost key in each row of the drafted picture. */
async function firstInEachRow(page: Page): Promise<number[]> {
  const keys = await page.locator('[data-test=letters-board] [data-pos]').evaluateAll((nodes) =>
    nodes
      .filter((node) => !node.closest('[data-knob]'))
      .map((node) => {
        const box = node.getBoundingClientRect()
        return { pos: Number(node.getAttribute('data-pos')), x: box.x, y: box.y, h: box.height }
      }),
  )
  const rows: { y: number; keys: typeof keys }[] = []
  for (const key of keys.sort((a, b) => a.y - b.y || a.x - b.x)) {
    const row = rows.find((each) => Math.abs(each.y - key.y) < key.h / 2)
    if (row) row.keys.push(key)
    else rows.push({ y: key.y, keys: [key] })
  }
  return rows.slice(0, 3).map((row) => row.keys.sort((a, b) => a.x - b.x)[0].pos)
}

test('one controller split: two banks, rows and letters across the gap', async ({ page }) => {
  await openDemo(page, 'split-one-controller')
  await expect(page.locator('[data-test=found]')).toBeVisible()
  await probingSettled(page)
  await page.click('[data-test=split-one-controller]')
  expect(await virtualKeys(page).count()).toBe(36)

  // The demo's first eighteen keys are the left half, the rest are the right.
  for (let key = 0; key < 18; key++) await tap(page, key)
  await expect(page.locator('[data-test=count]')).toContainText('18 keys')
  await page.click('[data-test=left-half-done]')
  await expect(page.locator('[data-test^=found-key-2-]')).toHaveCount(0)
  for (let key = 18; key < 36; key++) await tap(page, key)
  await expect(page.locator('[data-test=count]')).toContainText('36 keys')

  // The knob on the right belongs to the same board and is set up once.
  await special(page, 'find-knob')
  for (let step = 0; step < 4; step++) {
    await page.click('[data-test=knob-cw-0]')
    await page.waitForTimeout(140)
  }
  await expect(page.locator('.knobs .chip')).toContainText('knob 1')
  await page.click('[data-test=next]')

  // Three rows of five and three thumbs on either half, as guessed.
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '4')
  await expect(page.locator('[data-test=rows-2]')).toHaveAttribute('data-rows', '4')
  await page.click('[data-test=row-key-1-4]')
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '3')
  await page.click('[data-test=row-key-1-4]')
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '4')
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=letters-board]')).toBeVisible()
  await transitionsDone(page.locator('.wizard'))

  // The leftmost key of each row takes the ten keys across both halves.
  const starts = await firstInEachRow(page)
  for (const pos of starts) {
    await page.locator(`[data-test=letters-board] [data-pos="${pos}"]`).dispatchEvent('pointerdown')
    await page.dispatchEvent('body', 'pointerup')
  }
  for (const row of [0, 1, 2]) await expect(page.locator(`[data-test=letter-row-${row}]`)).toContainText('10 keys')
  await page.click('[data-test=next]')

  await expect(page.locator('[data-test=keymap-board]')).toBeVisible()

  // One controller, one keymap: the first key of each row types Q, A, Z, and
  // the first key of the right half continues the row.
  for (const key of [0, 18]) await tap(page, key)
  await expect(typed(page)).toHaveText('qy')
})

test('one controller split: a key missed at first is dragged back to its half', async ({ page }) => {
  await openDemo(page, 'split-one-controller')
  await expect(page.locator('[data-test=found]')).toBeVisible()
  await probingSettled(page)
  await page.click('[data-test=split-one-controller]')

  // The fifth key of the left half is missed before the cut is made.
  for (const key of [0, 1, 2, 3, 4, ...Array.from({ length: 12 }, (_, at) => at + 6)]) await tap(page, key)
  await expect(page.locator('[data-test=count]')).toContainText('17 keys')
  await page.click('[data-test=left-half-done]')
  for (let key = 18; key < 36; key++) await tap(page, key)
  await page.click('[data-test=next]')

  // Pressed on the rows screen, it goes to the end, after the cut.
  await tap(page, 5)
  await expect(page.locator('[data-test=row-key-2-18]')).toBeVisible()
  await expect(page.locator('[data-test^=row-key-1-]')).toHaveCount(17)
  await expect(page.locator('[data-test^=row-key-2-]')).toHaveCount(19)

  // Dragged back across the cut: the cut moves so both halves keep their keys.
  const [from, to] = [await page.locator('[data-test=row-key-2-18]').boundingBox(), await page.locator('[data-test=row-key-1-2]').boundingBox()]
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2)
  await page.mouse.down()
  await page.mouse.move(to!.x + to!.width / 2, to!.y + to!.height / 2, { steps: 8 })
  await page.mouse.up()
  await expect(page.locator('[data-test^=row-key-1-]')).toHaveCount(18)
  await expect(page.locator('[data-test^=row-key-2-]')).toHaveCount(18)
})

test('one controller split: the wiring says where the halves meet', async ({ page }) => {
  await openDemo(page, 'split-one-controller')
  await expect(page.locator('[data-test=found]')).toBeVisible()
  await probingSettled(page)
  await page.click('[data-test=split-one-controller]')
  for (let key = 0; key < 36; key++) await tap(page, key)
  await expect(page.locator('[data-test=count]')).toContainText('36 keys')

  // No manual boundary: the app finds it from the separate column pins.
  await page.click('[data-test=work-out-halves]')
  await expect(page.locator('[data-test=split-problem]')).toHaveCount(0)
  await expect(page.locator('[data-test^=found-key-1-]')).toHaveCount(18)
  await expect(page.locator('[data-test^=found-key-2-]')).toHaveCount(18)
  await page.click('[data-test=next]')

  // Both banks have their own rows to mark.
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '4')
  await expect(page.locator('[data-test=rows-2]')).toHaveAttribute('data-rows', '4')
})
