// The keymap editor: picking keys, layers, several keys at once, undo, typing keys in and the language of the computer.
import { expect, test } from '@playwright/test'
import { assign, hold, neverShows, openDemo, pastTappingTerm, release, runWizard, saved, tap, typed } from './helpers'

test('layers and hold-tap', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page)

  await page.click('[data-test=add-layer]')
  await expect(page.locator('[data-test=layer-1]')).toHaveClass(/on/)
  await assign(page, 1, 0x1e) // layer 1: second key is "1"
  await page.click('[data-test=layer-0]')
  await page.locator('[data-test=keymap-board] [data-pos="0"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await page.click('[data-test=tab-layers]')
  await page.click('[data-test=layer-hold-1]')
  // No radio, no Bluetooth keys.
  await expect(page.locator('[data-test=tab-bluetooth]')).toHaveCount(0)

  await tap(page, 1) // base layer: b
  await hold(page, 0)
  await expect(page.locator('[data-test=layer-1]')).toHaveClass(/live/)
  await hold(page, 1) // with layer 1 held: 1
  // Layer 0 is on screen, where this key says B: it is marked only faintly.
  const second = page.locator('[data-test=keymap-board] [data-pos="1"]')
  await expect(second).toHaveClass(/elsewhere/)
  await expect(second).not.toHaveClass(/pressed/)
  await expect(page.locator('[data-test=keymap-board] [data-pos="0"]')).toHaveClass(/pressed/)
  await page.click('[data-test=layer-1]')
  await expect(second).toHaveClass(/pressed/)
  await page.click('[data-test=layer-0]')
  await release(page, 1)
  await expect(page.locator('[data-test=keymap-board] .elsewhere')).toHaveCount(0)
  await tap(page, 2) // see-through on layer 1: c
  await release(page, 0)
  await expect(typed(page)).toHaveText('b1c')

  // Third key: C when tapped, Shift when held.
  await page.locator('[data-test=keymap-board] [data-pos="2"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await page.check('[data-test=hold-tap]')
  await expect(page.locator('[data-test=action-description]')).toContainText('C when tapped, Shift when held')
  await tap(page, 2, 60)
  await hold(page, 2)
  await pastTappingTerm(page)
  await tap(page, 1)
  await release(page, 2)
  await expect(typed(page)).toHaveText('b1ccB')
})

test('a knob goes through the layers, set up once on the base layer', async ({ page }) => {
  await openDemo(page, 'knobpad')
  await runWizard(page, { knob: true })
  await page.click('[data-test=add-layer]')
  await assign(page, 0, 0x1e) // layer 1: 1
  await page.click('[data-test=add-layer]')
  await assign(page, 0, 0x1f) // layer 2: 2
  await page.click('[data-test=layer-0]')
  for (const [pos, step] of [[4, 'Previous'], [5, 'Next']] as const) {
    await page.locator(`[data-test=keymap-board] [data-pos="${pos}"]`).dispatchEvent('pointerdown')
    await page.dispatchEvent('body', 'pointerup')
    await page.click('[data-test=tab-layers]')
    await page.click(`[data-test=layer-step-${step}]`)
  }
  await expect(page.locator('[data-test=action-description]')).toContainText('Next layer, stopping at the highest')
  await saved(page)
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/step-layers.png` })

  // Which way is clockwise was told in the setup.
  const turn = async (way: 'cw' | 'ccw', layer: number) => {
    await page.click(`[data-test=knob-${way}-0]`)
    await expect(page.locator(`[data-test=layer-${layer}]`)).toHaveClass(/live/)
    await tap(page, 0)
  }
  await turn('cw', 1)
  await turn('cw', 2)
  await turn('cw', 2) // the last one
  await turn('ccw', 1)
  await page.click('[data-test=knob-ccw-0]')
  await tap(page, 0)
  await expect(typed(page)).toHaveText('1221a')
})

test('one-shot: a layer for the next key, and any key held until the next one', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page)
  await page.click('[data-test=add-layer]')
  await assign(page, 1, 0x1e) // layer 1: second key is "1"
  await page.click('[data-test=layer-0]')
  const select = async (pos: number) => {
    await page.locator(`[data-test=keymap-board] [data-pos="${pos}"]`).dispatchEvent('pointerdown')
    await page.dispatchEvent('body', 'pointerup')
  }
  await select(0)
  await page.click('[data-test=tab-layers]')
  await page.click('[data-test=layer-once-1]')
  await expect(page.locator('[data-test=action-description]')).toContainText('Layer 1 for the next key')

  // Only the key right after it comes from layer 1.
  await tap(page, 0)
  await tap(page, 1)
  await tap(page, 1)
  await expect(typed(page)).toHaveText('1b')

  // Left Shift as a one-shot key: it stays down for the next key only.
  await select(0)
  await page.click('[data-test=tab-mods]')
  await page.click('[data-test=pick-once]')
  await expect(page.locator('[data-test=once]')).toHaveClass(/on/)
  await page.click('.picker [data-usage="225"]')
  await expect(page.locator('[data-test=action-description]')).toContainText('held until the next key')
  await tap(page, 0)
  await tap(page, 2)
  await tap(page, 2)
  await expect(typed(page)).toHaveText('1bCc')
})

test('keymap: several keys are selected and changed together', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page)
  const key = (pos: number) => page.locator(`[data-test=keymap-board] [data-pos="${pos}"]`)
  const legends = () => page.locator('[data-test=keymap-board] [data-pos]').allTextContents()

  // Shift-click adds keys; what is picked goes on all of them.
  await key(0).dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await key(2).dispatchEvent('pointerdown', { shiftKey: true })
  await key(4).dispatchEvent('pointerdown', { shiftKey: true })
  await expect(page.locator('[data-test=picker-target]')).toHaveText('3 keys')
  await page.click('.picker [data-usage="30"]') // 1
  await expect.poll(async () => (await legends()).filter((text) => text.trim() === '1').length).toBe(3)
  await expect(page.locator('[data-test=action-description]')).toHaveText('1')

  // A plain click is one key again.
  await key(1).dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await expect(page.locator('[data-test=picker-target]')).toHaveText('This key')

  // Dragging across the board selects what the rectangle touches: here every key.
  const box = (await page.locator('[data-test=keymap-board]').boundingBox())!
  await page.mouse.move(box.x + 2, box.y + 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 })
  await page.mouse.move(box.x + box.width - 2, box.y + box.height - 2, { steps: 4 })
  await page.mouse.up()
  const count = await page.locator('[data-test=keymap-board] [data-pos]').count()
  await expect(page.locator('[data-test=picker-target]')).toHaveText(`${count} keys`)
  await page.click('[data-test=tab-more]')
  await page.click('[data-test=none]')
  await expect(page.locator('[data-test=action-description]')).toHaveText('Nothing')
  await tap(page, 0)
  await tap(page, 3)
  await expect(typed(page)).toHaveText('')
})

test('changes save themselves and can be undone; an empty keyboard offers its letters', async ({ page }) => {
  test.setTimeout(90_000)
  await openDemo(page, 'forty')
  await runWizard(page, { empty: true })
  const first = page.locator('[data-test=keymap-board] [data-pos="0"]')
  const undo = page.locator('[data-test=undo]')
  const redo = page.locator('[data-test=redo]')
  await expect(undo).toBeDisabled()

  // With no key selected the sheet is folded by itself, and the keyboard has the room; it comes up with a key.
  await expect(page.locator('[data-test=tab-keys]')).toBeHidden()
  // Not while keys are dragged across: the keyboard would shrink under the pointer, and other keys be under it.
  const corner = (await first.boundingBox())!
  await page.mouse.move(corner.x - 20, corner.y - 20)
  await page.mouse.down()
  await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2, { steps: 4 })
  await expect(page.locator('[data-test=keymap-marquee]')).toBeVisible()
  await expect(page.locator('[data-test=keymap-board] .key.selected')).toHaveCount(1)
  await expect(page.locator('[data-test=tab-keys]')).toBeHidden()
  expect((await first.boundingBox())!.x).toBe(corner.x)
  await page.mouse.up()
  await expect(page.locator('[data-test=tab-keys]')).toBeVisible()
  // A click beside the keys lets go of them again.
  // Once the sheet has come up: on its way nothing takes a click, the keys not being where they are drawn.
  await page.waitForTimeout(600)
  const now = (await first.boundingBox())!
  expect(now.width).toBeLessThan(corner.width)
  await page.mouse.click(now.x - 12, now.y - 12)
  await expect(page.locator('[data-test=tab-keys]')).toBeHidden()
  // Nor while a key is held down to be dragged onto another.
  await first.dispatchEvent('pointerdown')
  await expect(first).toHaveClass(/selected/)
  await expect(page.locator('[data-test=tab-keys]')).toBeHidden()
  await page.dispatchEvent('body', 'pointerup')
  await expect(page.locator('[data-test=tab-keys]')).toBeVisible()
  // Nothing and see-through are always at hand, beside what the key does.
  await expect(page.locator('[data-test=quick-none]')).toHaveClass(/on/)
  await page.click('[data-test=quick-transparent]')
  await expect(page.locator('[data-test=quick-transparent]')).toHaveClass(/on/)
  await page.click('[data-test=quick-none]')
  await saved(page)
  // Taken back again, so what follows starts from a keyboard nothing was done to.
  while (await undo.isEnabled()) {
    await undo.click()
    await saved(page)
  }

  // The sheet under the keyboard folds down to one bar. Searching for a key opens it again, and so does a click anywhere on the bar.
  await page.click('[data-test=sheet-fold]')
  await expect(page.locator('[data-test=tab-keys]')).toBeHidden()
  await expect(page.locator('[data-test=action-description]')).toBeVisible()
  await page.fill('[data-test=search]', 'esc')
  await expect(page.locator('[data-test=picker] .key-btn').first()).toBeVisible()
  await page.fill('[data-test=search]', '')
  await expect(page.locator('[data-test=tab-keys]')).toBeVisible()
  await page.click('[data-test=sheet-fold]')
  await expect(page.locator('[data-test=tab-keys]')).toBeHidden()
  await page.click('[data-test=action-description]')
  await expect(page.locator('[data-test=tab-keys]')).toBeVisible()

  // Nothing types yet, and the quick way to the letters is pointed out.
  await expect(page.locator('[data-test=letters-nudge]')).toBeVisible()
  const place = () => page.locator('[data-test=keymap-board]').boundingBox()
  const before = await place()
  await page.click('[data-test=letters-nudge-open]')
  await expect(page.locator('[data-test=letters-dialog]')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.locator('[data-test=letters-dialog] .btn.ghost').click()

  await assign(page, 0, 0x14) // Q
  await expect(first).toContainText('Q')
  await expect(page.locator('[data-test=letters-nudge]')).toHaveCount(0)
  // The line going away must not move the keyboard.
  expect(await place()).toEqual(before)
  await saved(page)
  await tap(page, 0)
  await expect(typed(page)).toHaveText('q')

  // Saved already, and still taken back: on the keyboard too.
  await undo.click()
  await expect(first).not.toContainText('Q')
  await saved(page)
  await tap(page, 0)
  await expect(typed(page)).toHaveText('q')
  await expect(undo).toBeDisabled()
  await redo.click()
  await expect(first).toContainText('Q')

  // The picture of the keys is kept as it is changed, and undone the same way.
  await page.click('[data-test=edit-layout]')
  await page.locator('[data-test=keymap-board] [data-pos="0"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await page.fill('[data-test=field-w]', '2')
  await page.locator('[data-test=field-w]').blur()
  await saved(page)
  await page.click('[data-test=view-keys]')
  const width = () => page.locator('[data-test=keymap-board] [data-pos="0"] .base').getAttribute('d')
  const wide = await width()
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(width).not.toBe(wide)
  await expect(redo).toBeEnabled()
  await page.keyboard.press('ControlOrMeta+Shift+z')
  await expect.poll(width).toBe(wide)
})

test('typing on the computer keyboard fills the keymap key by key', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page)
  await page.locator('[data-test=keymap-board] [data-pos="0"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  // Off until asked for: a stray key press does not change the keymap.
  await expect(page.locator('[data-test=typing]')).not.toBeChecked()
  await page.keyboard.press('z')
  await expect(page.locator('[data-test=keymap-board] [data-pos="0"]')).toHaveClass(/selected/)
  await page.check('[data-test=typing]')
  await page.keyboard.press('q')
  await page.keyboard.press('Shift+1')
  await page.keyboard.press('Escape')
  // Three keys filled, and the fourth is now selected.
  await expect(page.locator('[data-test=keymap-board] [data-pos="3"]')).toHaveClass(/selected/)
  // A key shows its new legend once the keyboard has taken it; the last of the three is enough.
  await expect(page.locator('[data-test=keymap-board] [data-pos="2"]')).toContainText('Esc')
  await tap(page, 0)
  await tap(page, 1)
  await expect(typed(page)).toHaveText('q!')
  await page.locator('[data-test=keymap-board] [data-pos="2"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await expect(page.locator('[data-test=action-description]')).toContainText('Esc')

  // Switched off, typing changes nothing.
  await page.uncheck('[data-test=typing]')
  await page.keyboard.press('z')
  await neverShows(page.locator('[data-test=action-description]'), /^Z$/, 150)
  await expect(page.locator('[data-test=action-description]')).toContainText('Esc')
})

test('keymap: drag from the picker, swap keys, colour a layer, see all layers', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page)
  const key = (pos: number) => page.locator(`[data-test=keymap-board] [data-pos="${pos}"]`)

  // The picker shows an ordinary keyboard; Q is dragged onto the third key.
  await page.dragAndDrop('.picker [data-usage="20"]', '[data-test=keymap-board] [data-pos="2"]')
  await expect(key(2)).toHaveClass(/selected/)
  await expect(page.locator('[data-test=action-description]')).toHaveText('Q')
  await tap(page, 2)
  await expect(typed(page)).toHaveText('q')

  // Dragging the first key onto the second swaps them.
  const from = (await key(0).boundingBox())!
  const to = (await key(1).boundingBox())!
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 6 })
  await page.mouse.up()
  await expect(key(0)).toContainText('B')
  await expect(key(1)).toContainText('A')
  // A plain click swaps nothing.
  await key(0).click()
  await expect(key(0)).toContainText('B')

  // A layer key wears the colour of the layer it leads to.
  await page.click('[data-test=add-layer]')
  await expect(page.locator('[data-test=layer-1]')).toHaveClass(/on/)
  // Its options hang from the layer's button and float: the keyboard stays where it is.
  const board = page.locator('[data-test=keymap-board]')
  const place = await board.boundingBox()
  await page.click('[data-test=layer-1]')
  await expect(page.locator('[data-test=layer-colors]')).toBeVisible()
  expect(await board.boundingBox()).toEqual(place)
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-test=layer-colors]')).toHaveCount(0)
  await page.click('[data-test=layer-1]')
  await page.click('[data-test=color-4]')
  await expect(page.locator('[data-test=layer-colors]')).toHaveCount(0)
  await page.click('[data-test=layer-0]')
  await page.click('[data-test=tab-layers]')
  await page.dragAndDrop('[data-test=layer-hold-1]', '[data-test=keymap-board] [data-pos="5"]')
  await expect(key(5)).toHaveClass(/tinted/)
  await expect(key(5)).toHaveAttribute('style', /#ef4444/)

  // The colour is kept by the keyboard.
  await saved(page)

  // All layers as one picture, in both arrangements.
  await page.click('[data-test=all-layers]')
  const poster = page.locator('[data-test=poster] svg')
  await expect(poster).toContainText('Layer 0 · base')
  await expect(poster).toContainText('Layer 1')
  await expect(poster.locator('circle[fill="#ef4444"]')).toHaveCount(1)
  await page.click('[data-test=overview-stacked]')
  await expect(poster).toContainText('Layer 1')
  const download = page.waitForEvent('download')
  await page.click('[data-test=save-png]')
  expect((await download).suggestedFilename()).toMatch(/-keymap\.png$/)

  // A layer that is on while two others are held together.
  await page.click('[data-test=view-keys]')
  await page.click('[data-test=add-layer]')
  await page.click('[data-test=add-layer]')
  await expect(page.locator('[data-test=layer-3]')).toHaveClass(/on/)
  await page.click('[data-test=layer-3]')
  await page.click('[data-test=join-1]')
  await page.click('[data-test=join-2]')
  await expect(page.locator('[data-test=join-2]')).toHaveClass(/primary/)
  await page.click('[data-test=layer-0]')
  await page.click('[data-test=tab-layers]')
  await page.dragAndDrop('[data-test=layer-hold-2]', '[data-test=keymap-board] [data-pos="4"]')
  await hold(page, 5)
  await expect(page.locator('[data-test=layer-1]')).toHaveClass(/live/)
  await expect(page.locator('[data-test=layer-3]')).not.toHaveClass(/live/)
  await hold(page, 4)
  await expect(page.locator('[data-test=layer-3]')).toHaveClass(/live/)
})

test('the language of the computer names the keys: Ö on a Swedish one', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page)
  await page.locator('[data-test=keymap-board] [data-pos="0"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await expect(page.locator('.picker [data-usage="51"]').first()).toHaveText(';')
  await page.selectOption('[data-test=language]', 'sv')
  // An ISO keyboard: Å Ä Ö where they sit, and the key next to the left Shift.
  await expect(page.locator('.picker .board [data-usage="47"]')).toHaveText('Å')
  await expect(page.locator('.picker .board [data-usage="100"]')).toHaveText('<')
  await page.locator('.picker .board [data-usage="51"]').click()
  await expect(page.locator('[data-test=keymap-board] [data-pos="0"]')).toContainText('Ö')
  await expect(page.locator('[data-test=action-description]')).toContainText('Ö')
  await tap(page, 0)
  await expect(typed(page)).toHaveText('ö')
  // @ needs AltGr on a Swedish computer; the Symbols page knows that.
  await page.locator('[data-test=keymap-board] [data-pos="1"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await page.click('[data-test=tab-symbols]')
  await page.locator('.picker [data-symbol="@"]').click()
  await expect(page.locator('[data-test=keymap-board] [data-pos="1"]')).toContainText('@')
  await expect(page.locator('[data-test=action-description]')).toContainText('@, typed as AltGr + 2')
  // Kept for the next time.
  await page.reload()
  expect(await page.evaluate(() => localStorage.getItem('jmk.language'))).toBe('sv')
})

test('several keys: "different when held" is switched on and off for each, and every key keeps what it types', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page)
  const key = (pos: number) => page.locator(`[data-test=keymap-board] [data-pos="${pos}"]`)
  const select = async (...keys: number[]) => {
    await key(keys[0]).dispatchEvent('pointerdown')
    await page.dispatchEvent('body', 'pointerup')
    for (const pos of keys.slice(1)) await key(pos).dispatchEvent('pointerdown', { shiftKey: true })
  }
  const says = async (pos: number, text: string) => {
    await select(pos)
    await expect(page.locator('[data-test=action-description]')).toContainText(text)
  }
  // The pad's keys are A, B, C… Three of them get Shift when held, in one go.
  await select(0, 1, 2)
  await expect(page.locator('[data-test=picker-target]')).toHaveText('3 keys')
  await page.check('[data-test=hold-tap]')
  await says(0, 'A when tapped, Shift when held')
  await says(1, 'B when tapped, Shift when held')
  await says(2, 'C when tapped, Shift when held')

  // The held half changes on all three, and their letters stay.
  await select(0, 1, 2)
  await page.click('[data-test=slot-hold]')
  await page.click('.picker [data-usage="224"]') // Left Ctrl
  await says(0, 'A when tapped')
  await says(1, 'B when tapped')
  await expect(page.locator('[data-test=action-description]')).toContainText('B when tapped, Left Control when held')

  // Off again: back to the plain letters.
  await select(0, 1, 2)
  await page.uncheck('[data-test=hold-tap]')
  await says(0, 'A')
  await says(1, 'B')
  await expect(page.locator('[data-test=action-description]')).not.toContainText('held')
  await saved(page)
})
