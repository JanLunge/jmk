// A split keyboard in use: either half types, and the halves are kept in step by cable or by Bluetooth.
import { expect, test, type Page } from '@playwright/test'
import { assign, giveLetters, openDemo, openShape, pickDemo, plugInNew, probingSettled, runSplitWizard, saved, skipArranging, splitStatus, tap, typed, virtualKeys } from './helpers'

const toast = (page: Page, text: string) => page.locator('.toast', { hasText: text })

test('split keyboard: set up together, either half types, the keymap follows through the cable', async ({ page }) => {
  await openDemo(page, 'split')
  await runSplitWizard(page)
  // Two halves, one keyboard: one entry at the side, one keymap.
  await expect(page.locator('[data-test=rail-keyboard]')).toHaveCount(1)
  await expect(page.locator('[data-test=keymap-board] .key')).toHaveCount(34)
  // Typed at a person's pace: the header redraws meanwhile and must leave the field alone.
  await page.click('[data-test=rename]')
  await page.keyboard.type('Sweep', { delay: 400 })
  await expect(page.locator('[data-test=rename]')).toHaveValue('Sweep')
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-test=rail-keyboard]')).toHaveAttribute('title', 'Sweep')
  await page.click('[data-test=split-status]')
  await expect(page.locator('[data-test=split-details]')).toContainText(/revision \d+, same on both/)
  await page.click('[data-test=split-details]')
  await expect(splitStatus(page)).toHaveAttribute('title', /the left half types for both/)

  // Both halves are plugged into the computer: only one types, for both.
  // Left key 0 is "a"; the right half's first key continues the alphabet after 17 left keys.
  await tap(page, 0)
  await tap(page, 17)
  await expect(typed(page)).toHaveText('ar')

  // With only the right half left on USB, it types for both, and the keyboard stays open.
  await page.click('[data-test=usb-0]')
  await expect(splitStatus(page)).toHaveAttribute('title', /right half on USB · left half through the cable/, { timeout: 8000 })
  await tap(page, 0)
  await tap(page, 17)
  await expect(typed(page)).toHaveText('arar')

  // A change saved there reaches the left half through the cable.
  // What was changed before is on the keyboard first, so the revision counted from is the one this change adds to.
  await saved(page)
  const before = Number(await splitStatus(page).getAttribute('data-revision'))
  await assign(page, 1, 29) // Z
  await saved(page)
  await expect(splitStatus(page)).toHaveAttribute('data-revision', String(before + 1))
  // The left half has fetched it before the cable comes out.
  await page.click('[data-test=split-status]')
  await expect(page.locator('[data-test=split-details]')).toContainText(`revision ${before + 1}, same on both`, { timeout: 8000 })
  await page.click('[data-test=split-details]')

  // Without the cable each half is a keyboard of its own. The left half
  // lost its power in between and still has the new key.
  await page.click('[data-test=cable]')
  await page.click('[data-test=usb-0]')
  await expect(splitStatus(page)).toHaveAttribute('title', /halves apart/, { timeout: 8000 })
  await tap(page, 1)
  await tap(page, 18)
  await expect(typed(page)).toHaveText('ararzs')
})

test('split keyboard: a half that was away catches up; two changed halves ask which to keep', async ({ page }) => {
  await openDemo(page, 'split')
  await runSplitWizard(page)

  // The right half is put away; the keymap changes without it.
  await page.click('[data-test=cable]')
  await page.click('[data-test=usb-1]')
  await expect(splitStatus(page)).toHaveAttribute('title', /the right half is not connected/, { timeout: 8000 })
  await assign(page, 1, 29) // Z
  await saved(page)
  // Joined again by the cable alone, it fetches the keymap without being asked.
  await page.click('[data-test=cable]')
  await expect(toast(page, 'The right half caught up')).toBeVisible({ timeout: 10_000 })

  // Now each half is changed while the other is away. The halves notice a
  // pulled cable only after a few hundred milliseconds: a change made before
  // that still reaches the other half, which then has nothing of its own.
  await page.click('[data-test=cable]')
  await expect(splitStatus(page)).toHaveAttribute('title', /the right half is not connected/, { timeout: 8000 })
  await assign(page, 2, 27) // X on the left
  await saved(page)
  await page.click('[data-test=usb-0]')
  await page.click('[data-test=usb-1]')
  await expect(splitStatus(page)).toHaveAttribute('title', /the left half is not connected/, { timeout: 8000 })
  await assign(page, 2, 28) // Y on the right
  await saved(page)
  // Both plugged in: nothing is overwritten until the user says which one counts.
  await page.click('[data-test=usb-0]')
  await expect(page.locator('[data-test=halves-conflict]')).toBeVisible({ timeout: 8000 })
  await tap(page, 2)
  await tap(page, 2)
  await expect(typed(page)).toHaveText('xx')
  await page.click('[data-test=keep-this]')
  await expect(toast(page, 'Both halves hold the same keymap now')).toBeVisible({ timeout: 10_000 })
  await expect(page.locator('[data-test=halves-conflict]')).toHaveCount(0)
  await tap(page, 2)
  await expect(typed(page)).toHaveText('xxy')
})

test('wireless split: the halves join by Bluetooth, the main half is chosen in the setup and swapped later', async ({ page }) => {
  await page.goto('/')
  await pickDemo(page, 'wireless')
  await plugInNew(page)
  // Two new boards with a radio need no cable: they are shown joining by Bluetooth, and then the keys take over.
  await expect(page.locator('[data-test=radio-heading]')).toHaveText('Joining the halves by Bluetooth.', { timeout: 20_000 })
  await expect(page.locator('.wizard [data-test=setup-guide]')).toContainText('Join the halves')
  await expect(page.locator('[data-test=radio-heading]')).toHaveText('The halves found each other.')
  const heading = page.locator('[data-test=keys-heading]')
  await expect(heading).toHaveText('Press any key under your left hand.', { timeout: 20_000 })
  await probingSettled(page)
  await tap(page, 0)
  // The main half is the left one unless chosen otherwise; here the right one is.
  const main = page.locator('[data-test=toggle-main]')
  await expect(main).toHaveText('Main half: left half')
  await main.click()
  await expect(main).toHaveText('Main half: right half')
  await openShape(page)
  await expect(page.locator('[data-test=radio-linked]')).toContainText('Computers connect to the main half by Bluetooth')
  await expect(page.locator('[data-test=main-other]')).toBeChecked()
  await page.click('[data-test=back]')
  // Coming back to the keys starts the rest before presses count again.
  await probingSettled(page)

  const count = await virtualKeys(page).count()
  for (let key = 1; key < count; key++) await tap(page, key)
  await expect(page.locator('[data-test=count]')).toContainText(`${count} keys`)
  await page.click('[data-test=next]')
  await skipArranging(page)
  await expect(splitStatus(page)).toHaveAttribute('title', /types for both/, { timeout: 10_000 })
  await giveLetters(page)

  await page.click('[data-test=nav-hardware]')
  const role = page.locator('[data-test=radio-role]')
  await expect(role).toContainText('The other half is the main one')
  // Swapped, and saved on both halves.
  await page.click('[data-test=swap-main]')
  await expect(toast(page, 'This half is the main one now')).toBeVisible({ timeout: 15_000 })
  await expect(role).toContainText('This half is the main one')
  await expect(page.locator('[data-test=save]')).toHaveText('Saved')

  // With the left half's USB out it runs on its battery, and its keys still
  // arrive, through the right half, once the halves have found each other again.
  await page.click('[data-test=usb-0]')
  await expect(splitStatus(page)).toHaveAttribute('title', /right half on USB · left half wireless, by Bluetooth to the right half/, { timeout: 15_000 })
  await tap(page, 0)
  await tap(page, 17)
  await expect(typed(page)).toHaveText('ar')

  // How the battery is measured and when the board sleeps, per half.
  await page.click('[data-test=nav-hardware]')
  const power = page.locator('[data-test=power]')
  await expect(power.locator('[data-test=battery-kind]')).toHaveValue('None')
  await power.locator('[data-test=battery-kind]').selectOption('Divider')
  await power.locator('[data-test=battery-ratio]').fill('2.5')
  await power.locator('[data-test=battery-ratio]').dispatchEvent('change')
  await power.locator('[data-test=sleep-after]').selectOption('30')
  // Saved by itself, and kept: a setting the keyboard refused would be back as before.
  await expect(page.locator('[data-test=save]')).toHaveText('Saved')
  await page.click('[data-test=nav-keymap]')
  await page.click('[data-test=nav-hardware]')
  await expect(power.locator('[data-test=battery-kind]')).toHaveValue('Divider')
  await expect(power.locator('[data-test=battery-ratio]')).toHaveValue('2.5')
  await expect(power.locator('[data-test=sleep-after]')).toHaveValue('30')
  // Measured from now on, and shown with the halves at the top: this half's
  // battery, and the other half's once it measures too.
  await expect(page.locator('[data-test=battery]')).toHaveText(/^[LR] 76%$/, { timeout: 10_000 })

  // A board with a radio offers keys for Bluetooth profiles.
  await page.click('[data-test=nav-keymap]')
  await page.locator('[data-test=keymap-board] [data-pos="0"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await page.click('[data-test=tab-bluetooth]')
  await page.click('[data-test=bt-profile-1]')
  await expect(page.locator('[data-test=action-description]')).toContainText('Bluetooth profile 2')
  await expect(page.locator('[data-test=keymap-board] [data-pos="0"]')).toContainText('BT2')
  await page.click('[data-test=bt-ToggleOutput]')
  await expect(page.locator('[data-test=keymap-board] [data-pos="0"]')).toContainText('USB⇄BT')
})
