// Arranging the picture of the keys: dragging, exact values, keys of two rectangles and keyboard-layout-editor.
import { expect, test } from '@playwright/test'
import { openDemo, runWizard, saved, hold, tap } from './helpers'

/** Forty keys as keyboard-layout-editor writes them, with an ISO Enter as the eleventh. */
const WITH_ISO_ENTER = `["Q","W","E","R","T","Y","U","I","O","P",{x:0.25,w:1.25,h:2,w2:1.5,h2:1,x2:-0.25},"Enter"],
["A","S","D","F","G","H","J","K","L",";"],
[{w:1.25},"Shift","Z","X","C","V","B","N","M",",",".","/"],
["Ctrl","Win","Alt",{w:4.25},"Space","AltGr","Fn","Menu","Ctrl"]`

test('layout editor: drag, type exact values, import from keyboard-layout-editor', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page)
  // Slowly when filmed, so that each state can be seen.
  const pause = () => page.waitForTimeout(process.env.SHOTS ? 1300 : 0)
  // Arranging happens on the keymap's own keyboard: it gets a grid and tools under it, and stays where it is.
  const key = page.locator('[data-test=keymap-board] [data-pos="0"]')
  const atRest = await key.boundingBox()
  await pause()
  await page.click('[data-test=edit-layout]')
  await expect(page.locator('[data-test=layout-tools]')).toBeVisible()
  await expect(page.locator('[data-test=picker]')).toHaveCount(0)
  const box = (await key.boundingBox())!
  expect(box).toEqual(atRest)
  await pause()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 - box.width, box.y + box.height / 2, { steps: 4 })
  await pause()
  await page.mouse.up()
  // Kept at once, and the picture moves back to start at the left edge.
  await expect(page.locator('[data-test=field-x]')).toHaveValue('0')
  await pause()
  await page.fill('[data-test=field-w]', '2')
  await page.locator('[data-test=field-w]').blur()
  await pause()
  // The tools fold down to a bar like the key picker does, and stay folded for it; a click anywhere on the bar opens them.
  await page.click('[data-test=sheet-fold]')
  await expect(page.locator('[data-test=field-w]')).toBeHidden()
  await pause()
  await page.click('[data-test=layout-target]')
  await expect(page.locator('[data-test=field-w]')).toBeVisible()
  await pause()
  await page.click('[data-test=view-keys]')
  await expect(page.locator('[data-test=picker]')).toBeVisible()
  await expect(page.locator('[data-test=keymap-board] .key')).toHaveCount(6)
  const widths = await page.locator('[data-test=keymap-board] .key .base').evaluateAll((caps) => caps.map((cap) => Math.round((cap as SVGGraphicsElement).getBBox().width)))
  expect(widths.filter((w) => w === 194)).toHaveLength(1)
  await pause()

  await page.click('[data-test=edit-layout]')
  await page.fill('[data-test=kle-text]', '["A","B","C","D","E","F"]')
  await pause()
  await page.click('[data-test=kle-apply]')
  await pause()
  await page.click('[data-test=view-keys]')
  await expect(page.locator('[data-test=keymap-board] .key')).toHaveCount(6)
  const ys = await page.locator('[data-test=keymap-board] .key .base').evaluateAll((caps) => new Set(caps.map((cap) => Math.round((cap as SVGGraphicsElement).getBBox().y))).size)
  expect(ys).toBe(1)
})

test('layout editor: a key made of two rectangles, from keyboard-layout-editor and by hand', async ({ page }) => {
  await openDemo(page, 'forty')
  await runWizard(page, { empty: true })
  await page.click('[data-test=edit-layout]')
  await page.fill('[data-test=kle-text]', WITH_ISO_ENTER)
  await page.click('[data-test=kle-apply]')
  // The ISO Enter is one key; pointing at its wide top part left of the tall one selects it.
  const enter = page.locator('[data-test=keymap-board] [data-pos="10"]')
  const box = (await enter.boundingBox())!
  await page.mouse.click(box.x + box.width * 0.1, box.y + box.height * 0.2)
  await expect(page.locator('[data-test=key-shape]')).toHaveValue('ISO Enter')
  await expect(page.locator('[data-test=second-x]')).toHaveValue('-0.25')
  // Another shape by hand, then its second part in numbers.
  await page.selectOption('[data-test=key-shape]', 'Big-ass Enter')
  await expect(page.locator('[data-test=second-w]')).toHaveValue('2.25')
  await page.fill('[data-test=second-w]', '2')
  await page.locator('[data-test=second-w]').blur()
  await expect(page.locator('[data-test=key-shape]')).toHaveValue('custom')
  await page.selectOption('[data-test=key-shape]', 'plain')
  await expect(page.locator('[data-test=second-x]')).toHaveCount(0)
  await saved(page)
})

test('layout editor: a rectangle selects several keys to move and resize together', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page)
  await page.click('[data-test=edit-layout]')
  const canvas = page.locator('[data-test=keymap-board]')
  const boxOf = async (pos: number) => (await canvas.locator(`[data-pos="${pos}"] .base`).boundingBox())!
  const first = await boxOf(0)
  const second = await boxOf(1)
  // From the empty space above-left of the first key to the middle of the second.
  await page.mouse.move(first.x - 30, first.y - 30)
  await page.mouse.down()
  await page.mouse.move(second.x + second.width / 2, second.y + second.height / 2, { steps: 5 })
  await expect(page.locator('[data-test=keymap-marquee]')).toBeVisible()
  await page.mouse.up()
  await expect(page.locator('[data-test=keymap-marquee]')).toHaveCount(0)
  await expect(canvas.locator('.key.selected')).toHaveCount(2)
  await expect(page.locator('[data-test=layout-target]')).toHaveText('2 keys')

  // One width for both; the untouched third key keeps its own.
  await page.fill('[data-test=field-w]', '1.5')
  await page.locator('[data-test=field-w]').blur()
  expect(Math.round(((await boxOf(1)).width / (await boxOf(2)).width) * 100)).toBeGreaterThan(140)
  // The row made room: each key starts where the one before it ends, the unselected third included.
  const row = [await boxOf(0), await boxOf(1), await boxOf(2)]
  const unit = row[2].width
  expect(Math.abs(row[1].x - (row[0].x + row[0].width))).toBeLessThan(unit * 0.15)
  expect(Math.abs(row[2].x - (row[1].x + row[1].width))).toBeLessThan(unit * 0.15)
  // Narrower again: the keys sit against each other, so they close up.
  await page.fill('[data-test=field-w]', '1')
  await page.locator('[data-test=field-w]').blur()
  const closed = [await boxOf(0), await boxOf(1), await boxOf(2)]
  expect(Math.abs(closed[1].x - (closed[0].x + closed[0].width))).toBeLessThan(unit * 0.15)
  expect(Math.abs(closed[2].x - (closed[1].x + closed[1].width))).toBeLessThan(unit * 0.15)

  // One key alone does the same. Positions are read from the side panel,
  // in key units, because the picture rescales after every change.
  const select = async (pos: number) => {
    await page.keyboard.press('Escape') // a click on a selected key keeps the whole selection
    await canvas.locator(`[data-pos="${pos}"]`).dispatchEvent('pointerdown')
    await page.dispatchEvent('body', 'pointerup')
  }
  const set = async (pos: number, field: string, value: number) => {
    await select(pos)
    await page.fill(`[data-test=field-${field}]`, String(value))
    await page.locator(`[data-test=field-${field}]`).blur()
  }
  const lefts = async () => {
    const values: number[] = []
    for (const pos of [0, 1, 2]) {
      await select(pos)
      values.push(Number(await page.inputValue('[data-test=field-x]')))
    }
    return values.map((value) => value - values[0])
  }
  expect(await lefts()).toEqual([0, 1, 2])
  // Narrower: the keys sitting against it follow, one after the other.
  await set(0, 'w', 0.5)
  expect(await lefts()).toEqual([0, 0.5, 1.5])
  // With a gap before the third key, widening uses the gap up before pushing.
  await set(2, 'x', Number(await page.inputValue('[data-test=field-x]')) + 1)
  expect(await lefts()).toEqual([0, 0.5, 2.5])
  await set(0, 'w', 1.5)
  expect(await lefts()).toEqual([0, 1.5, 2.5])
  await set(0, 'w', 2)
  expect(await lefts()).toEqual([0, 2, 3])
  // After that push all three touch, so narrowing pulls both back.
  await set(0, 'w', 1)
  expect(await lefts()).toEqual([0, 1, 2])

  await select(0)
  await canvas.locator('[data-pos="1"]').dispatchEvent('pointerdown', { shiftKey: true })
  await page.dispatchEvent('body', 'pointerup')
  await expect(canvas.locator('.key.selected')).toHaveCount(2)
  // Dragging one of them moves both.
  const before = [await boxOf(0), await boxOf(1), await boxOf(2)]
  await page.mouse.move(before[0].x + 10, before[0].y + 10)
  await page.mouse.down()
  await page.mouse.move(before[0].x + 10, before[0].y + 10 + before[2].height * 3, { steps: 5 })
  await page.mouse.up()
  const after = [await boxOf(0), await boxOf(1), await boxOf(2)]
  expect(after[2].y - after[0].y).toBeLessThan(-10)
  expect(Math.abs(after[0].y - after[1].y)).toBeLessThan(2)

  // Starting on a key outside that selection moves only the newly selected key.
  const third = after[2]
  await page.mouse.move(third.x + third.width / 2, third.y + third.height / 2)
  await page.mouse.down()
  await page.mouse.move(third.x + third.width / 2, third.y + third.height * 5, { steps: 5 })
  await page.mouse.up()
  await expect(canvas.locator('.key.selected')).toHaveCount(1)
  await expect(canvas.locator('[data-pos="2"]')).toHaveClass(/\bselected\b/)
  const moved = [await boxOf(0), await boxOf(1), await boxOf(2)]
  expect(moved[2].y - moved[0].y).toBeGreaterThan(10)
  expect(Math.abs(moved[0].y - moved[1].y)).toBeLessThan(2)

  // A click on the background clears the selection.
  const frame = (await canvas.boundingBox())!
  await page.mouse.click(frame.x + 6, frame.y + 6)
  await expect(canvas.locator('.key.selected')).toHaveCount(0)
})

test('layout editor: add a knob by showing each action', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page, { empty: true })
  await page.click('[data-test=edit-layout]')
  await page.click('[data-test=add-knob]')
  await page.click('[data-test=listen-click]')
  await tap(page, 0)
  await expect(page.locator('[data-test=listen-click]')).toContainText('Key 0')
  // A turn is two switches overlapping; the one that lets go first is the direction.
  await page.click('[data-test=listen-cw]')
  await hold(page, 1)
  await tap(page, 2)
  await expect(page.locator('[data-test=listen-cw]')).toContainText('Key 2')
  await hold(page, 1)
  await page.click('[data-test=listen-ccw]')
  await hold(page, 2)
  await tap(page, 1)
  await expect(page.locator('[data-test=listen-ccw]')).toContainText('Key 1')
  await hold(page, 2)
  await page.click('[data-test=add-knob-confirm]')
  await expect(page.locator('[data-test=forget-knob-0]')).toBeVisible()
  await saved(page)
  await page.click('[data-test=forget-knob-0]')
  await expect(page.locator('[data-test=forget-knob-0]')).toHaveCount(0)
})

test('layout editor: a knob can have no click switch', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page, { empty: true })
  await page.click('[data-test=edit-layout]')
  await page.click('[data-test=add-knob]')
  await page.check('[data-test=knob-no-click]')
  await expect(page.locator('[data-test=listen-click]')).toContainText('Skipped')

  await page.click('[data-test=listen-cw]')
  await hold(page, 0)
  await tap(page, 1)
  await expect(page.locator('[data-test=listen-cw]')).toContainText('Key 1')
  await hold(page, 0)
  await page.click('[data-test=listen-ccw]')
  await hold(page, 1)
  await tap(page, 0)
  await expect(page.locator('[data-test=listen-ccw]')).toContainText('Key 0')
  await hold(page, 1)

  await page.click('[data-test=add-knob-confirm]')
  await expect(page.locator('[data-test=forget-knob-0]')).toBeVisible()
  await saved(page)
})

