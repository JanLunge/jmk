// Behaviours: macros and combos, set up and tried on the keyboard.
import { expect, test } from '@playwright/test'
import { chord, hold, openDemo, pace, pastTappingTerm, release, runWizard, saved, tap, typed } from './helpers'

test('macros and combos', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page)
  await page.click('[data-test=nav-behaviours]')
  await page.click('[data-test=section-macros]')
  await page.click('[data-test=macro-by-hand]')
  await page.fill('[data-test=macro-text]', 'Hi!')
  await page.click('[data-test=macro-add-text]')
  await expect(page.locator('[data-test=macro-steps] li')).toHaveCount(7)

  await page.click('[data-test=section-combos]')
  await page.click('[data-test=add-combo]')
  await page.locator('[data-test=combo-board] [data-pos="1"]').dispatchEvent('pointerdown')
  await page.locator('[data-test=combo-board] [data-pos="2"]').dispatchEvent('pointerdown')
  await page.click('.picker [data-usage="29"]') // Z

  await page.click('[data-test=nav-keymap]')
  await page.locator('[data-test=keymap-board] [data-pos="0"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await page.click('[data-test=tab-macros]')
  await page.click('[data-test=macro-0]')
  await tap(page, 0)
  await expect(typed(page)).toHaveText('Hi!')

  await chord(page, [1, 2])
  await expect(typed(page)).toHaveText('Hi!z')
  // One of the two alone is still its own key.
  await tap(page, 1)
  await expect(typed(page)).toHaveText('Hi!zb')
})

test('a combo of keys pressed one after the other', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page)
  await page.click('[data-test=nav-behaviours]')
  await page.click('[data-test=section-combos]')
  await page.click('[data-test=add-combo]')
  await page.click('[data-test=combo-sequence]')
  // Picked in the order they are pressed: the third key, then the second.
  await page.locator('[data-test=combo-board] [data-pos="2"]').dispatchEvent('pointerdown')
  await page.locator('[data-test=combo-board] [data-pos="1"]').dispatchEvent('pointerdown')
  await expect(page.locator('[data-test=combo-order]')).toHaveText('Order: C → B')
  await page.click('.picker [data-usage="29"]') // Z

  await page.click('[data-test=nav-keymap]')
  await tap(page, 2)
  await tap(page, 1)
  await expect(typed(page)).toHaveText('z')
  // The other way round they are two keys; the one that starts the sequence waits a moment.
  await tap(page, 1)
  await tap(page, 2)
  await expect(typed(page)).toHaveText('zbc')
})

test('a macro is named and recorded right in the keymap', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page)
  const key = (pos: number) => page.locator(`[data-test=keymap-board] [data-pos="${pos}"]`)
  const steps = page.locator('[data-test=macro-steps] li')
  const titles = () => steps.evaluateAll((items) => items.map((item) => item.getAttribute('title')))

  // Macro 3 goes on the first key; its editor opens beside the list.
  await key(0).dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await page.click('[data-test=tab-macros]')
  await page.click('[data-test=macro-2]')
  await expect(page.locator('[data-test=macro-name]')).toHaveAttribute('placeholder', 'Macro 3')

  // Named at a person's pace, while the keyboard keeps reporting.
  await page.locator('[data-test=macro-name]').pressSequentially('Greet', { delay: 300 })
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-test=macro-2]')).toContainText('Greet')
  await expect(key(0)).toContainText('Greet')
  await expect(page.locator('[data-test=action-description]')).toHaveText('Macro: Greet')

  // Shift+H, then I, played slowly. Nothing of it reaches the page while recording.
  await page.click('[data-test=macro-record]')
  await page.keyboard.down('ShiftLeft')
  await pace(page, 150)
  await page.keyboard.press('KeyH', { delay: 60 })
  await pace(page, 100)
  await page.keyboard.up('ShiftLeft')
  await pace(page, 300)
  await page.keyboard.press('KeyI', { delay: 60 })
  await expect(page.locator('[data-test=macro-heard] .chip')).toHaveCount(3)
  await page.click('[data-test=macro-stop]')
  // The keys went into the recording only: the selected key still holds the macro.
  await expect(key(0)).toContainText('Greet')

  // Just the keys: four steps and no waiting.
  await expect.poll(titles).toEqual(['Hold Left Shift', 'Tap H', 'Release Left Shift', 'Tap I'])
  // The same recording as it was played, without recording again.
  await page.click('[data-test=timing-played]')
  await expect(steps).toHaveCount(11)
  await expect(page.locator('[data-test=macro-steps] li.wait')).toHaveCount(5)
  // And back, with an even pause between the keys.
  await page.click('[data-test=timing-order]')
  await page.selectOption('[data-test=timing-pause]', '30')
  await expect.poll(titles).toEqual(['Hold Left Shift', 'Wait 30 ms', 'Tap H', 'Release Left Shift', 'Wait 30 ms', 'Tap I'])

  // The keyboard stops a macro that is replaced while it plays, so let the change arrive first.
  await saved(page)
  await tap(page, 0)
  await expect(typed(page)).toHaveText('Hi')

  // The same macro, with its name, under Behaviours.
  await page.click('[data-test=nav-behaviours]')
  await page.click('[data-test=section-macros]')
  await expect(page.locator('[data-test=macro-slot-2]')).toContainText('Greet')
  await page.click('[data-test=macro-slot-2]')
  await expect(page.locator('[data-test=macro-name]')).toHaveValue('Greet')
  await expect(steps).toHaveCount(6)
})

test('a tap dance: one tap, two taps and held each do their own', async ({ page }) => {
  const pause = () => page.waitForTimeout(process.env.SHOTS ? 900 : 0)
  await openDemo(page, 'macropad')
  await runWizard(page)
  // The pad's keys are A, B, C…; the first becomes a tap dance that keeps A for one tap.
  await page.locator('[data-test=keymap-board] [data-pos="0"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await pause()
  await page.check('[data-test=tap-dance]')
  await expect(page.locator('[data-test=dance-tap-1]')).toContainText('A')
  // Two taps are next to choose.
  await expect(page.locator('[data-test=dance-tap-2]')).toHaveClass(/on/)
  await pause()
  await page.click('.picker [data-usage="27"]') // X
  await page.click('[data-test=dance-hold-0]')
  await page.click('.picker [data-usage="225"]') // Left Shift
  // A wait long enough for a test machine under load.
  await page.fill('[data-test=dance-term]', '400')
  await page.press('[data-test=dance-term]', 'Enter')
  await expect(page.locator('[data-test=action-description]')).toContainText('Tap dance 1: A once, X twice, Left Shift when held')
  await expect(page.locator('[data-test=keymap-board] [data-pos="0"]')).toContainText('2×: X')
  if (process.env.SHOTS) await page.locator('.picker').screenshot({ path: `${process.env.SHOTS}/tap-dance-picker.png` })
  await pause()

  await tap(page, 0, 60)
  await pace(page, 500)
  await expect(typed(page)).toHaveText('a')
  await tap(page, 0, 60)
  await tap(page, 0, 60)
  await expect(typed(page)).toHaveText('ax')
  await hold(page, 0)
  await pastTappingTerm(page)
  await pace(page, 200)
  await tap(page, 1)
  await release(page, 0)
  await expect(typed(page)).toHaveText('axB')
  await pause()

  // The Behaviours tab lists it, and where it is.
  await page.click('[data-test=nav-behaviours]')
  await page.click('[data-test=section-tap-dance]')
  const card = page.locator('[data-test=dance-0]')
  await expect(card).toContainText('Tap dance 1')
  await expect(card).toContainText('twice')
  await expect(card).toContainText('Waits 400 ms')
  await expect(card).toContainText('On the A key')
  await pause()
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/tap-dance-behaviours.png` })

  // Any wait can be typed in; one too short becomes the shortest there is.
  const ms = page.locator('[data-test=dance-term-ms-0]')
  await ms.fill('333')
  await ms.press('Enter')
  await expect(card).toContainText('Waits 333 ms')
  if (process.env.SHOTS) {
    await card.scrollIntoViewIfNeeded()
    await card.screenshot({ path: `${process.env.SHOTS}/tap-dance-wait.png` })
  }
  await ms.fill('5')
  await ms.press('Enter')
  await expect(card).toContainText('Waits 50 ms')
  await expect(ms).toHaveValue('50')

  // Off again: the key types A at once.
  await page.click('[data-test=nav-keymap]')
  await page.locator('[data-test=keymap-board] [data-pos="0"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await page.uncheck('[data-test=tap-dance]')
  await expect(page.locator('[data-test=action-description]')).toHaveText('A')
  await saved(page)
  await page.click('[data-test=nav-behaviours]')
  await page.click('[data-test=section-tap-dance]')
  await expect(page.locator('[data-test=tap-dances]')).toContainText('No key has a tap dance yet')
})
