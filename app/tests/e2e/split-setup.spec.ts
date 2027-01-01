// Setting up a split keyboard: the two halves found and flashed, the cable between them, their rows and letters, a keyboard file.
import { expect, test } from '@playwright/test'
import { assign, openDemo, openShape, pickDemo, probingSettled, runSplitWizard, splitStatus, transitionsDone, tap, typed, virtualKeys, runSplitKeys } from './helpers'

test('split setup: rows on both halves, letters across them', async ({ page }) => {
  await openDemo(page, 'split')
  await expect(page.locator('[data-test=found-other]')).toBeVisible({ timeout: 20_000 })
  await probingSettled(page)
  const count = await virtualKeys(page).count()
  for (let key = 0; key < count; key++) await tap(page, key)
  await page.click('[data-test=next]')
  // Five keys a row and two thumb keys, on either half: guessed from the seventeen keys of each.
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '4')
  await expect(page.locator('[data-test=rows-2]')).toHaveAttribute('data-rows', '4')
  await page.click('[data-test=next]')
  // The keyboard suggested for these rows is declined: the letters are placed by hand.
  await transitionsDone(page.locator('.wizard'))
  await page.click('[data-test=by-hand]')

  // QWERTY: each row runs on from the left half into the right one.
  for (const first of [0, 5, 10]) {
    await page.locator(`[data-test=letters-board] [data-pos="${first}"]`).dispatchEvent('pointerdown')
    await page.dispatchEvent('body', 'pointerup')
  }
  await expect(page.locator('[data-test=letter-row-2]')).toContainText('10 keys')
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=split-status]')).toHaveAttribute('title', /types for both/, { timeout: 10_000 })
  for (const key of [0, 17, 9, 31, 15]) await tap(page, key)
  // The thumb key types nothing yet.
  await expect(typed(page)).toHaveText('qyg/')

  // The keyboard remembers the rows: another arrangement is picked, not painted again.
  await page.locator('[data-test=keymap-board] [data-pos="0"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await page.check('[data-test=hold-tap]') // Q, held: Shift
  await page.click('[data-test=letters-open]')
  await expect(page.locator('[data-test=letters-dialog] [data-test=alphas-qwerty]')).toHaveClass(/on/)
  await expect(page.locator('[data-test=letters-dialog] [data-test=letter-row-1]')).toContainText('10 keys')
  await page.click('[data-test=letters-dialog] [data-test=alphas-dvorak]')
  await page.click('[data-test=letters-apply]')
  await expect(page.locator('[data-test=letters-dialog]')).toHaveCount(0)
  for (const key of [0, 17, 9, 31]) await tap(page, key)
  await expect(typed(page)).toHaveText("qyg/'fiz")
  // The key that is Shift when held is still that.
  await expect(page.locator('[data-test=keymap-board] [data-pos="0"]')).toContainText('Shift')
})

test('split keyboard: a keyboard file restores both halves', async ({ page }) => {
  await openDemo(page, 'split')
  await runSplitWizard(page)
  await assign(page, 0, 0x14) // left half, first key: Q
  // The right half's first key, "r" until now: Z.
  await page.locator('[data-test=keymap-board] [data-pos]', { hasText: /^R$/ }).dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await page.click('.picker [data-usage="29"]')
  await page.click('[data-test=nav-share]')
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-test=export]')])
  const file = await download.path()

  await page.goto('/')
  await openDemo(page, 'split')
  await expect(page.locator('[data-test=found-other]')).toBeVisible({ timeout: 20_000 })
  await page.locator('[data-test=restore-file]').setInputFiles(file)
  await expect(page.locator('[data-test=restore-dialog]')).toContainText('across two halves')
  await page.click('[data-test=restore-apply]')
  await expect(splitStatus(page)).toHaveAttribute('title', /types for both/, { timeout: 15_000 })
  await tap(page, 0)
  await tap(page, 17)
  await expect(typed(page)).toHaveText('qz')
})

test('split keyboard: new boards are found, flashed and joined without questions', async ({ page }) => {
  await page.goto('/')
  await pickDemo(page, 'split')
  // Two new controllers on the desk. Plugged in, they are offered firmware together.
  await page.click('[data-test=usb-0]')
  await expect(page.locator('[data-test=found-boot]')).toContainText('Found your board.')
  await page.click('[data-test=usb-1]')
  await expect(page.locator('[data-test=found-boot]')).toContainText('Found both halves.')
  await expect(page.locator('[data-test=setup-guide]')).toContainText('Find the cable')
  await page.click('[data-test=install-found]')
  // The cable between them is looked for without asking.
  await expect(page.locator('[data-test=split-searching]')).toBeVisible()
  await expect(page.locator('[data-test=next]')).toBeDisabled()
  // Found, it is shown for a moment before the keys take over.
  await expect(page.locator('[data-test=split-searching] [data-test=picture-cable-found]')).toHaveAttribute('data-found', 'true', { timeout: 20_000 })
  const heading = page.locator('[data-test=keys-heading]')
  await expect(heading).toHaveText('Press any key under your left hand.', { timeout: 20_000 })
  await expect(page.locator('[data-test=rail-keyboard]')).toHaveCount(1)

  // The half pressed first is the left one, which can be put right and taken back.
  await probingSettled(page)
  await tap(page, 17)
  await expect(heading).toHaveText('Press every key once.')
  await expect(page.locator('[data-test=found-1]')).toContainText('1 keys')
  await page.click('[data-test=swap-sides]')
  await expect(page.locator('[data-test=found-1]')).toContainText('no key pressed')
  await page.click('[data-test=undo-key]')
  await expect(heading).toHaveText('Press any key under your left hand.')

  // Nothing goes on before each half has had a key pressed.
  await tap(page, 0)
  await expect(page.locator('[data-test=next]')).toBeDisabled()
  await tap(page, 17)
  await expect(page.locator('[data-test=next]')).toBeEnabled()
  // A half unplugged in the middle keeps its keys and carries on when it is back.
  await page.click('[data-test=usb-1]')
  await expect(page.locator('[data-test=lonely-half]')).toContainText('Its 1 key is kept')
  await expect(page.locator('[data-test=next]')).toBeDisabled()
  await page.click('[data-test=usb-1]')
  await expect(page.locator('[data-test=lonely-half]')).toHaveCount(0)
  await probingSettled(page, 900)
  await tap(page, 18)
  await expect(page.locator('[data-test=count]')).toContainText('3 keys')

  await openShape(page)
  await expect(page.locator('[data-test=cable-found]')).toContainText('sends on GP0 and receives on GP1')
  // One board can still be set up by itself.
  await page.click('[data-test=set-up-alone]')
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=keys-heading]')).toHaveText('Press every key once.')
})

test('split keyboard: a copy that ends in an error although the halves restart still sets them up together', async ({ page }) => {
  await page.goto('/')
  await pickDemo(page, 'split')
  await page.click('[data-test=usb-0]')
  await page.click('[data-test=usb-1]')
  await expect(page.locator('[data-test=found-boot]')).toContainText('Found both halves.')
  // Real boards restart the moment the last block arrives, and the copy can report an error then.
  await page.evaluate(() => ((globalThis as { __pogCopyError?: number }).__pogCopyError = 1))
  await page.click('[data-test=install-found]')
  await expect(page.locator('[data-test=split-searching] [data-test=picture-cable-found]')).toHaveAttribute('data-found', 'true', { timeout: 20_000 })
  await expect(page.locator('[data-test=keys-heading]')).toHaveText('Press any key under your left hand.', { timeout: 20_000 })
  await expect(page.locator('[data-test=rail-keyboard]')).toHaveCount(1)
})

test('a board that does not come back after the install is not waited for forever', async ({ page }) => {
  await page.goto('/')
  await pickDemo(page, 'macropad')
  await page.click('[data-test=usb-0]')
  await page.click('[data-test=install-found]')
  await expect(page.locator('[data-act=installed]')).toBeVisible()
  await page.click('[data-test=usb-0]') // it never shows up as a keyboard
  const error = page.locator('[data-test=install-error]')
  await expect(error).toContainText('has not come back as a keyboard', { timeout: 20_000 })
  await expect(error).toBeInViewport({ ratio: 1 })
  if (process.env.SHOTS) {
    await page.waitForTimeout(800)
    await page.screenshot({ path: `${process.env.SHOTS}/install-not-back.png` })
  }
  await expect(page.locator('[data-act=installed]')).toHaveCount(0)
})

test('split setup waits for the second half', async ({ page }) => {
  // One board alone: the page says what to do to get the other half in.
  await openDemo(page, 'macropad')
  await openShape(page)
  const guide = page.locator('[data-test=split-guide]')
  await expect(guide.locator('li').nth(0)).toHaveClass(/done/)
  await expect(guide.locator('[data-test=other-waiting]')).toBeVisible()
  await expect(guide.locator('[data-test=cable-need-both]')).toBeVisible()
  // Going back, the board is set up on its own as before.
  await page.click('[data-test=back]')
  await expect(page.locator('[data-test=keys-heading]')).toHaveText('Press every key once.')

  // With both halves open every step ticks off by itself.
  await page.goto('/')
  await openDemo(page, 'split')
  await expect(page.locator('[data-test=keys-heading]')).toBeVisible({ timeout: 20_000 })
  await openShape(page)
  await expect(page.locator('[data-test=guide-other]')).toHaveClass(/done/)
  await expect(page.locator('[data-test=guide-other]')).toContainText('Right half')
  await expect(page.locator('[data-test=guide-cable]')).toHaveClass(/done/)

  // The home screen lists what is plugged in.
  await page.click('.rail .logo')
  await expect(page.locator('[data-test=found-boards] .found-row')).toHaveCount(2)
  await expect(page.locator('[data-test=found-boards]')).toContainText('new, not set up yet')
})

test('split keyboard: finding the keys again covers both halves', async ({ page }) => {
  await openDemo(page, 'split')
  await runSplitWizard(page)
  await page.click('[data-test=nav-hardware]')
  await expect(page.locator('[data-test=add-key]')).toBeEnabled() // with both halves here
  await page.click('[data-test=rerun]')
  await page.click('[data-test=rerun-confirm]')
  // The cable is known already, so there is no search this time.
  await expect(page.locator('[data-test=keys-heading]')).toBeVisible()
  await runSplitWizard(page)
  await expect(page.locator('[data-test=keymap-board] .key')).toHaveCount(34)
})

test('split keyboards are marked experimental in the setup', async ({ page }) => {
  await openDemo(page, 'split')
  await expect(page.locator('[data-test=experimental]')).toBeVisible({ timeout: 20_000 })
})

test('split keyboard: erasing everything erases both halves, and the setup starts over for both', async ({ page }) => {
  await openDemo(page, 'split')
  await runSplitWizard(page, { empty: true })
  await page.click('[data-test=nav-hardware]')
  await page.click('[data-test=factory-reset]')
  await expect(page.locator('[data-test=factory-reset-confirm]').locator('..')).toContainText('both halves')
  await page.click('[data-test=factory-reset-confirm]')

  // Both halves are new again: the setup finds their cable and asks for the keys of both.
  await expect(page.locator('.wizard [data-test=setup-guide]')).toContainText('Find the cable')
  await expect(page.locator('[data-test=found-other]')).toBeVisible({ timeout: 20_000 })
  await runSplitKeys(page)
  await page.click('[data-test=next]')
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=suggestion]')).toBeVisible()
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=split-status]')).toHaveAttribute('title', /types for both/, { timeout: 10_000 })
})


test('split keyboard: a half that runs JMK and is in its setup counts as found beside a new board', async ({ page }) => {
  await page.goto('/')
  await pickDemo(page, 'split')
  // One half gets its firmware and opens in its setup.
  await page.click('[data-test=usb-0]')
  await page.click('[data-test=install-found]')
  await expect(page.locator('.wizard')).toBeVisible({ timeout: 20_000 })
  // Back on the first screen, the other half is plugged in without firmware: both halves are there, and one needs installing.
  await page.click('button.logo')
  await page.click('[data-test=usb-1]')
  const found = page.locator('[data-test=found-boot]')
  await expect(found).toContainText('Found both halves.')
  await expect(found).toContainText('One of them has no firmware yet.')
  await expect(page.locator('[data-test=picture-board-first]')).toHaveAttribute('data-state', 'new')
  await expect(page.locator('[data-test=picture-board-second]')).toHaveAttribute('data-state', 'ready')
  await expect(page.locator('[data-test=install-found]')).toHaveText('Install on the new half')
  await page.click('[data-test=install-found]')
  // The setup opens and joins the two.
  await expect(page.locator('[data-test=keys-heading]')).toHaveText('Press any key under your left hand.', { timeout: 30_000 })
})
