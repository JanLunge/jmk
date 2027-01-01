import { expect, type Locator, type Page } from '@playwright/test'

export const virtualKeys = (page: Page) => page.locator('[data-test=virtual-board] .key')

/** In the editor the virtual bench is folded to a strip; its keys are needed here. */
export async function showBench(page: Page) {
  if ((await virtualKeys(page).count()) === 0) await page.click('[data-test=bench-toggle]')
}

// Fixed waits that cannot be replaced by waiting for something on screen.
// The virtual keyboards run their firmware in real time: a key is only seen
// if it is held across a few scans, and a hold only counts once it has lasted.
// Nothing in the page marks that moment, so these helpers keep the time.

/** Time for the virtual keyboard to scan a key that went down or came up (scanning and debouncing). */
const scanned = (page: Page, ms: number) => page.waitForTimeout(ms)

/** Hold a key of the virtual keyboard in front for a moment. */
export async function tap(page: Page, key: number, holdMs = 110) {
  await showBench(page)
  await virtualKeys(page).nth(key).dispatchEvent('pointerdown')
  await scanned(page, holdMs)
  await page.dispatchEvent('body', 'pointerup')
  await scanned(page, 70)
}

export async function hold(page: Page, key: number) {
  await showBench(page)
  await virtualKeys(page).nth(key).dispatchEvent('pointerdown', { shiftKey: true })
  await scanned(page, 90)
}

/** A key held this long is held, not tapped: the default tapping term is 200 ms. */
export const pastTappingTerm = (page: Page) => page.waitForTimeout(320)

/**
 * The setup ignores contacts that are closed during the first half second of
 * probing: those are stuck keys, not presses (SETTLE_MS in src/lib/collector.ts).
 * A test waits it out before the first key it presses. After a half comes back
 * it starts over. The page's heading ("Press…") says when it is over, too.
 */
export const probingSettled = (page: Page, ms = 950) => page.waitForTimeout(ms)

/** A person's pace at the computer's keyboard, where the timing itself is recorded. */
export const pace = (page: Page, ms: number) => page.waitForTimeout(ms)

/**
 * That something does not happen can only be watched for a while: wait `ms`
 * and fail as soon as `locator` shows `text` meanwhile.
 */
export async function neverShows(locator: Locator, text: string | RegExp, ms: number) {
  const shown = await locator
    .filter({ hasText: text })
    .waitFor({ state: 'attached', timeout: ms })
    .then(
      () => true,
      () => false,
    )
  expect(shown, `${locator} showed ${text} within ${ms} ms`).toBe(false)
}

/** Wait for the transitions under `locator` (keys growing, shrinking, moving) to come to rest. */
export async function transitionsDone(locator: Locator) {
  await locator.evaluate((element) =>
    Promise.all(
      element
        .getAnimations({ subtree: true })
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map((animation) => animation.finished.catch(() => {})),
    ),
  )
}

export const release = hold

/** Drag a finger across the middle of the virtual trackpad, and lift it. */
export async function swipe(page: Page, right: number, down: number) {
  const box = (await page.locator('[data-test=trackpad-0]').boundingBox())!
  const [x, y] = [box.x + box.width / 2 - right / 2, box.y + box.height / 2 - down / 2]
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + right, y + down, { steps: 10 })
  await page.mouse.up()
}

export const typed = (page: Page) => page.locator('[data-test=typed]')

export async function openDemo(page: Page, id: string) {
  await page.goto('/')
  await pickDemo(page, id)
  await plugInNew(page)
  // The setup has opened; for a split it starts by finding the cable.
  await expect(page.locator('.wizard [data-test=setup-guide]')).toContainText('Find the keys')
  await expect(page.locator('[data-test=special], [data-test=split-searching]').first()).toBeVisible()
}

/** Virtual keyboards sit behind one button on the first screen. */
export async function pickDemo(page: Page, id: string) {
  await page.click('[data-test=demos]')
  await page.click(`[data-test=demo-${id}]`)
}

/** The setup's rarely needed things sit behind one menu. */
export async function special(page: Page, item: string) {
  await page.click('[data-test=special]')
  await page.click(`[data-test=${item}]`)
}

/** A virtual keyboard starts as new boards on the desk: plug them in and put the firmware on them. */
export async function plugInNew(page: Page) {
  await page.click('[data-test=plug-all]')
  await page.click('[data-test=install-found]')
}

/** The page about setting up two halves together. */
export async function openShape(page: Page) {
  await special(page, 'open-shape')
  await expect(page.locator('[data-test=split-guide]')).toBeVisible()
}

interface SetupOptions {
  knob?: boolean
  /** Leave the keys empty, as the setup does. Otherwise they get letters, so a test can see them type. */
  empty?: boolean
}

/** Every change is saved by itself; wait until the last one is on the keyboard. */
export async function saved(page: Page) {
  // A change counts from the keyboard's answer, a moment after the click;
  // until then the page still says Saved, so there is nothing to wait for but time.
  await page.waitForTimeout(200)
  await expect(page.locator('[data-test=save]')).toHaveText('Saved', { timeout: 10_000 })
}

/** A new keyboard's keys do nothing. Give them A, B, C… then digits, in the order of their positions. */
export async function giveLetters(page: Page) {
  await expect(page.locator('[data-test=keymap-board] .key[data-pos]').first()).toBeVisible()
  const found = await page.locator('[data-test=keymap-board] .key[data-pos]:not(.knob)').evaluateAll((keys) => keys.map((key) => Number(key.getAttribute('data-pos'))))
  const positions = [...new Set(found)].sort((a, b) => a - b).slice(0, 36)
  for (const [index, pos] of positions.entries()) await assign(page, pos, index < 26 ? 0x04 + index : 0x1e + index - 26)
  await saved(page)
}

/** Turn the knob of the virtual keyboard clockwise, far enough to be found. */
export async function turnKnob(page: Page) {
  for (let i = 0; i < 4; i++) {
    await page.click('[data-test=knob-cw-0]')
    await scanned(page, 140) // each step of the knob is read on its own
  }
}

/** Click through the setup wizard for the keyboard in front, pressing every key. */
export async function runWizard(page: Page, options: SetupOptions = {}) {
  await expect(page.locator('[data-test=found]')).toBeVisible()
  await probingSettled(page)
  const count = await virtualKeys(page).count()
  for (let key = 0; key < count; key++) await tap(page, key)
  await expect(page.locator('[data-test=count]')).toContainText(`${count} key`)
  if (options.knob) {
    await special(page, 'find-knob')
    await turnKnob(page)
    await expect(page.locator('.knobs .chip')).toContainText('knob 1')
  }
  await page.click('[data-test=next]')
  await skipArranging(page)
  await expect(page.locator('[data-test=rename]')).toBeVisible()
  if (!options.empty) await giveLetters(page)
}

/**
 * After the keys: the rows, as the app guesses them or none, then the keyboard it suggests for
 * them, declined, and on a keyboard large enough the letter rows, left out. Saves the keyboard
 * with empty keys and opens the editor.
 */
export async function skipArranging(page: Page) {
  await expect(page.locator('[data-test=rows-1]')).toBeVisible()
  await page.click('[data-test=next]')
  const offer = page.locator('[data-test=suggestion]')
  const letters = page.locator('[data-test=letters-board]')
  const editor = page.locator('[data-test=rename]')
  await expect(offer.or(letters).or(editor).first()).toBeVisible()
  if (await offer.isVisible()) {
    await transitionsDone(page.locator('.wizard'))
    await page.click('[data-test=by-hand]')
    await expect(letters.or(editor).first()).toBeVisible()
  }
  // A keyboard too small for the alphabet is not asked where the letters go.
  if (await letters.isVisible()) await page.click('[data-test=next]')
}

/** The split demo's keys step: the cable is found, then every key of both halves is pressed. */
export async function runSplitKeys(page: Page) {
  await expect(page.locator('[data-test=found-other]')).toBeVisible({ timeout: 20_000 })
  await probingSettled(page)
  // Both halves lie on the bench; the left one's keys come first.
  const count = await virtualKeys(page).count()
  for (let key = 0; key < count; key++) await tap(page, key)
  await expect(page.locator('[data-test=count]')).toContainText(`${count} keys`)
}

/**
 * Set up the split demo: the app finds the cable between the two boards by
 * itself, then the keys of both halves are pressed on one page.
 */
export async function runSplitWizard(page: Page, options: SetupOptions = {}) {
  await runSplitKeys(page)
  await page.click('[data-test=next]')
  await skipArranging(page)
  await expect(page.locator('[data-test=split-status]')).toHaveAttribute('title', /types for both/, { timeout: 10_000 })
  if (!options.empty) await giveLetters(page)
}

/** In the keymap tab: select a key and give it a plain key from the picker. */
export async function assign(page: Page, pos: number, usage: number) {
  await page.locator(`[data-test=keymap-board] [data-pos="${pos}"]`).dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await page.click(`.picker [data-usage="${usage}"]`)
}

/** Press several keys in the same instant and let them go again. */
export async function chord(page: Page, keys: number[]) {
  await showBench(page)
  for (const key of keys) await virtualKeys(page).nth(key).dispatchEvent('pointerdown')
  await scanned(page, 120)
  await page.dispatchEvent('body', 'pointerup')
  await scanned(page, 70)
}

/** The line in the editor's header that says how the halves of a split are connected. */
export const splitStatus = (page: Page) => page.locator('[data-test=split-status]')
