// Lights: a chain of them set up, placed under keys or as underglow, effects and indicators.
import { expect, test } from '@playwright/test'
import { neverShows, openDemo, runSplitWizard, runWizard, saved, showBench, virtualKeys } from './helpers'

test('lights: switched on, placed one by one and given an effect per group', async ({ page }) => {
  await openDemo(page, 'knobpad')
  await runWizard(page, { knob: true })
  const bulbs = page.locator('[data-test=strip] .bulb')
  await expect(bulbs).toHaveCount(6)
  await expect(bulbs.first()).toHaveAttribute('data-color', '#000000')

  await page.click('[data-test=nav-lighting]')
  await page.selectOption('[data-test=light-pin]', { label: 'GP16' })
  await page.fill('[data-test=light-count]', '6')
  await page.click('[data-test=light-on]')
  // The board takes the pin into use at once and shows the starting rainbow.
  await expect(bulbs.first()).not.toHaveAttribute('data-color', '#000000')
  await expect(page.locator('[data-test=light-board] [data-light]')).toHaveCount(6)
  // To begin with they are underglow, spread around the keyboard.
  await expect(page.locator('[data-test=chain-summary]')).toHaveText('6 lights on GP16 · underglow')
  // The wiring is folded away until it is needed.
  await page.click('[data-test=chain-toggle]')
  await expect(page.locator('[data-test=mode-underglow]')).toHaveClass(/on/)
  await expect(page.locator('[data-test=zone-underglow]')).toContainText('6')
  await expect(page.locator('[data-test=zone-keys]')).toHaveCount(0)

  // Per key: every light is under a key, and placing starts by itself.
  await page.click('[data-test=mode-keys]')
  await expect(page.locator('[data-test=placing]')).toContainText('Light 1 of 6')
  await expect(page.locator('[data-test=zone-keys]')).toContainText('6')
  await expect(page.locator('[data-test=zone-underglow]')).toHaveCount(0)

  // Both: the first four under the four keys, the last two as underglow.
  await page.click('[data-test=mode-both]')
  await expect(page.locator('[data-test=placing]')).toContainText('Light 1 of 6')
  await expect(bulbs.nth(1)).toHaveAttribute('data-color', '#000000')
  await expect(bulbs.first()).not.toHaveAttribute('data-color', '#000000')
  const key = (pos: number) => page.locator(`[data-test=light-board] [data-pos="${pos}"]`).first()
  await saved(page)
  for (let pos = 0; pos < 4; pos++) {
    await key(pos).dispatchEvent('pointerdown')
    await expect(page.locator('[data-test=placing]')).toContainText(`Light ${pos + 2} of 6`)
  }
  // Nothing is sent or saved while placing, so the keyboard never stops for a save in between.
  await neverShows(page.locator('[data-test=save]'), 'Saving', 1200)
  await expect(page.locator('[data-test=save]')).toHaveText('Saved')
  await page.check('[data-test=place-under]')
  await key(0).dispatchEvent('pointerdown')
  await key(3).dispatchEvent('pointerdown')
  await expect(page.locator('[data-test=placing]')).toHaveCount(0)
  await expect(page.locator('[data-test=zone-keys]')).toContainText('4')
  await expect(page.locator('[data-test=zone-underglow]')).toContainText('2')

  // Lights are dragged too: onto a key that has one they swap, off the keys
  // they are underglow.
  const light = (index: number) => page.locator(`[data-test=light-board] [data-light="${index}"]`)
  const middle = async (target: ReturnType<typeof key>) => {
    const box = (await target.boundingBox())!
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  }
  const drag = async (index: number, to: { x: number; y: number }) => {
    const from = await middle(light(index).locator('circle'))
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 6 })
    await page.mouse.up()
  }
  const sitsOver = async (index: number, pos: number) => {
    await expect(async () => {
      const at = await middle(light(index).locator('circle'))
      const box = (await key(pos).boundingBox())!
      expect(at.x).toBeGreaterThan(box.x)
      expect(at.x).toBeLessThan(box.x + box.width)
    }).toPass()
  }
  await drag(0, await middle(key(1)))
  await sitsOver(0, 1)
  await sitsOver(1, 0)
  await drag(0, await middle(key(0)))
  await sitsOver(0, 0)
  await sitsOver(1, 1)
  const board = (await page.locator('[data-test=light-board]').boundingBox())!
  await drag(3, { x: board.x + board.width / 2, y: board.y + board.height + 6 })
  await expect(page.locator('[data-test=zone-keys]')).toContainText('3')
  await expect(page.locator('[data-test=zone-underglow]')).toContainText('3')
  await drag(3, await middle(key(3)))
  await expect(page.locator('[data-test=zone-keys]')).toContainText('4')
  // A click lights one up on the keyboard; the next key clicked is its place.
  await light(2).locator('circle').click()
  await expect(page.locator('[data-test=placing]')).toContainText('Light 3 of 6')
  await key(2).dispatchEvent('pointerdown')
  await expect(page.locator('[data-test=placing]')).toHaveCount(0)
  // Or the key pressed on the keyboard itself: light 4 goes under key 1, swapped back after.
  await light(3).locator('circle').click()
  await expect(page.locator('[data-test=placing]')).toContainText('Light 4 of 6')
  await showBench(page)
  await virtualKeys(page).nth(1).dispatchEvent('pointerdown')
  await expect(page.locator('[data-test=placing]')).toHaveCount(0)
  await page.dispatchEvent('body', 'pointerup')
  await sitsOver(3, 1)
  await drag(3, await middle(key(3)))
  await sitsOver(3, 3)

  // Keys light up on a press only; the underglow is off.
  await page.click('[data-test=effect-keys-Reactive]')
  await page.click('[data-test=effect-underglow-Off]')
  await expect(bulbs.nth(2)).toHaveAttribute('data-color', '#000000')
  await showBench(page)
  await virtualKeys(page).nth(2).dispatchEvent('pointerdown')
  await expect(bulbs.nth(2)).not.toHaveAttribute('data-color', '#000000')
  await expect(bulbs.nth(1)).toHaveAttribute('data-color', '#000000')
  await expect(bulbs.nth(5)).toHaveAttribute('data-color', '#000000')
  await page.dispatchEvent('body', 'pointerup')

  // It all survives a save and restart of the board.
  await page.click('[data-test=effect-underglow-Solid]')
  await saved(page)
  await expect(bulbs.nth(5)).not.toHaveAttribute('data-color', '#000000')

  // A light can show caps lock instead. Lights are named by where they sit,
  // and one is picked by clicking its key in the picture.
  await page.click('[data-test=indicator-add]')
  await expect(page.locator('[data-test=indicator]')).toHaveCount(1)
  await expect(page.locator('[data-test=indicator-level]')).toHaveValue('255')
  const lightChoice = page.locator('[data-test=indicator-led]')
  await expect(lightChoice.locator('option')).toHaveCount(6)
  await expect(lightChoice.locator('option').nth(0)).toHaveText(/^Under the .+ key$/)
  await expect(lightChoice.locator('option').nth(5)).toHaveText('Underglow, light 2 of 2')
  await page.click('[data-test=indicator-pick]')
  await expect(page.locator('[data-test=indicator-picking]')).toBeVisible()
  await key(2).dispatchEvent('pointerdown')
  await expect(page.locator('[data-test=indicator-picking]')).toHaveCount(0)
  await expect(lightChoice).toHaveValue('2')
  // One light shows several states, the first one that is on wins; each
  // has its own brightness.
  await page.click('[data-test=indicator-add-state]')
  const states = page.locator('[data-test=indicator-shows]')
  await expect(states).toHaveCount(2)
  await expect(states.nth(1)).toHaveValue('"NumLock"')
  await page.locator('[data-test=indicator-up]').nth(1).click()
  await expect(states.nth(0)).toHaveValue('"NumLock"')
  await expect(states.nth(1)).toHaveValue('"CapsLock"')
  await page.locator('[data-test=indicator-level]').nth(1).fill('64')
  await expect(page.locator('[data-test=indicator-level]').nth(1)).toHaveAttribute('title', 'Brightness: 25 %')
  await expect(page.locator('[data-test=indicator-light]')).toHaveCount(1)
  await saved(page)
  await expect(states.nth(0)).toHaveValue('"NumLock"')
  await expect(page.locator('[data-test=indicator-level]').nth(1)).toHaveValue('64')
  // So can a single-colour LED on a pin of its own, which has no colour or brightness.
  await page.selectOption('[data-test=indicator-pin]', { index: 1 })
  await expect(page.locator('[data-test=indicator-low]')).toBeVisible()
  await page.selectOption('[data-test=indicator-led]', { label: 'The single-colour LED' })
  await expect(page.locator('[data-test=indicator-color]')).toHaveCount(0)
  await expect(page.locator('[data-test=indicator-level]')).toHaveCount(0)
  await saved(page)
  await expect(page.locator('[data-test=indicator-led]')).toHaveValue('255')
})

test('a layer has lights of its own', async ({ page }) => {
  await openDemo(page, 'knobpad')
  await runWizard(page, { knob: true })
  const bulb = page.locator('[data-test=strip] .bulb').first()
  await page.click('[data-test=nav-lighting]')
  await page.selectOption('[data-test=light-pin]', { label: 'GP16' })
  await page.fill('[data-test=light-count]', '6')
  await page.click('[data-test=light-on]')
  await page.click('[data-test=effect-underglow-Solid]')
  await page.locator('[data-test=colour-underglow]').fill('#ff0000')
  await saved(page)

  // Layer 1, held with the first key, in its own colour.
  await page.click('[data-test=nav-keymap]')
  await page.click('[data-test=add-layer]')
  await page.click('[data-test=layer-0]')
  await page.locator('[data-test=keymap-board] [data-pos="0"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await page.click('[data-test=tab-layers]')
  await page.click('[data-test=layer-hold-1]')
  await page.click('[data-test=nav-lighting]')
  const base = await bulb.getAttribute('data-color')
  await page.click('[data-test=light-layer-1]')
  await expect(page.locator('[data-test=layer-light-Base]')).toHaveClass(/on/)
  await expect(page.locator('[data-test=zone-underglow]')).toHaveCount(0)
  await page.click('[data-test=layer-light-Tint]')
  await saved(page)
  await expect(bulb).toHaveAttribute('data-color', base!)
  await showBench(page)
  await virtualKeys(page).first().dispatchEvent('pointerdown')
  await expect(bulb).not.toHaveAttribute('data-color', base!)
  const tinted = (await bulb.getAttribute('data-color'))!
  await page.dispatchEvent('body', 'pointerup')
  await expect(bulb).toHaveAttribute('data-color', base!)

  // Lights of its own start as the tint was and change without the base.
  await page.click('[data-test=layer-light-Own]')
  await expect(page.locator('[data-test=effect-underglow-Solid]')).toHaveClass(/on/)
  await page.locator('[data-test=colour-underglow]').fill('#0000ff')
  await saved(page)
  await virtualKeys(page).first().dispatchEvent('pointerdown')
  await expect(bulb).not.toHaveAttribute('data-color', base!)
  await expect(bulb).not.toHaveAttribute('data-color', tinted)
  await page.dispatchEvent('body', 'pointerup')
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/layer-lights.png` })
  await page.click('[data-test=light-layer-0]')
  await expect(page.locator('[data-test=colour-underglow]')).toHaveValue('#ff0000')
})

test('keys change the lights, and a held layer shows which keys it changes', async ({ page }) => {
  await openDemo(page, 'knobpad')
  await runWizard(page, { knob: true })
  // The strip has more lights than are set up.
  const colors = () => page.locator('[data-test=strip] .bulb').evaluateAll((bulbs) => bulbs.slice(0, 4).map((bulb) => bulb.getAttribute('data-color')))
  const press = async (key: number) => {
    await virtualKeys(page).nth(key).dispatchEvent('pointerdown')
    await page.waitForTimeout(60)
    await page.dispatchEvent('body', 'pointerup')
  }
  await page.click('[data-test=nav-lighting]')
  await page.click('[data-test=first-mode-keys]')
  await page.selectOption('[data-test=light-pin]', { label: 'GP16' })
  await page.fill('[data-test=light-count]', '4')
  await page.click('[data-test=light-on]')
  await page.click('[data-test=effect-keys-Solid]')
  await page.locator('[data-test=colour-keys]').fill('#ff0000')

  // The first key holds layer 1, the second switches the lights off and on, the third does something else there.
  const put = async (pos: number, tab: string, choice: string) => {
    await page.locator(`[data-test=keymap-board] [data-pos="${pos}"]`).dispatchEvent('pointerdown')
    await page.dispatchEvent('body', 'pointerup')
    await page.click(`[data-test=tab-${tab}]`)
    await page.click(`[data-test=${choice}]`)
  }
  await page.click('[data-test=nav-keymap]')
  await page.click('[data-test=add-layer]')
  await put(2, 'lights', 'light-NextHue')
  await page.click('[data-test=layer-0]')
  await put(0, 'layers', 'layer-hold-1')
  await put(1, 'lights', 'light-Toggle')
  await expect(page.locator('[data-test=action-description]')).toHaveText('Lights on or off')
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/light-keys.png` })

  await page.click('[data-test=nav-lighting]')
  await page.click('[data-test=light-layer-1]')
  await page.click('[data-test=layer-light-Keys]')
  await saved(page)
  await showBench(page)
  await virtualKeys(page).first().dispatchEvent('pointerdown')
  await expect.poll(async () => (await colors()).map((color) => color !== '#000000')).toEqual([false, false, true, false])
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/layer-keys.png` })
  await page.dispatchEvent('body', 'pointerup')
  await expect.poll(async () => new Set(await colors()).size).toBe(1)

  // Switched off with the key; the app says so and can switch them on again.
  await press(1)
  await expect(page.locator('[data-test=lights-off]')).toBeVisible()
  expect(new Set(await colors())).toEqual(new Set(['#000000']))
  await page.click('[data-test=lights-back-on]')
  await expect(page.locator('[data-test=lights-off]')).toHaveCount(0)
  await expect.poll(async () => (await colors())[0]).not.toBe('#000000')
})

test('split keyboard: the lights of both halves are set up from one editor', async ({ page }) => {
  await openDemo(page, 'split')
  await runSplitWizard(page)
  await page.click('[data-test=nav-lighting]')
  // The right half's chain, whichever half's editor this is.
  await page.click('[data-test=light-half-right]')
  await expect(page.locator('[data-test=light-half-right]')).toHaveClass(/on/)
  await page.selectOption('[data-test=light-pin]', { index: 1 })
  await page.fill('[data-test=light-count]', '4')
  await page.click('[data-test=light-on]')
  await expect(page.locator('[data-test=chain-summary]')).toContainText('4 lights')
  // The left half has no chain yet, and what the lights show is there already.
  await page.click('[data-test=light-half-left]')
  await page.selectOption('[data-test=light-pin]', { index: 1 })
  await page.fill('[data-test=light-count]', '2')
  await page.click('[data-test=light-on]')
  await expect(page.locator('[data-test=chain-summary]')).toContainText('2 lights')
  await page.click('[data-test=effect-underglow-Solid]')
  await saved(page)
  await page.click('[data-test=light-half-right]')
  await expect(page.locator('[data-test=chain-summary]')).toContainText('4 lights')
  await expect(page.locator('[data-test=effect-underglow-Solid]')).toHaveClass(/on/)
})
