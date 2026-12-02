// The setup offers a keyboard of a usual size its picture and its whole keymap.
import { expect, test } from '@playwright/test'
import { hold, openDemo, runWizard, saved, pastTappingTerm, release, probingSettled, transitionsDone, runSplitKeys, tap, typed, virtualKeys } from './helpers'

test('two halves of seventeen keys are offered as a finished keyboard: letters, thumbs and two more layers', async ({ page }) => {
  await openDemo(page, 'split')
  await runSplitKeys(page)
  await page.click('[data-test=next]')

  // First the rows, guessed: three of five and the two thumb keys, on either half.
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '4')
  await expect(page.locator('[data-test=rows-2]')).toHaveAttribute('data-rows', '4')
  await page.click('[data-test=next]')

  const offer = page.locator('[data-test=suggestion]')
  await expect(offer).toBeVisible()
  await expect(page.locator('[data-test=setup-guide]')).toContainText('Your keyboard')
  const board = page.locator('[data-test=suggested-board]')
  await expect(board.locator('[data-pos]')).toHaveCount(34)
  await expect(board).toContainText('Q')
  // The other layers can be looked at before saying yes.
  await page.locator('[data-test=suggested-layers] .pill').nth(1).click()
  await expect(board).toContainText('@')
  // Another arrangement of the letters, in one choice.
  await page.locator('[data-test=suggested-layers] .pill').nth(0).click()
  await page.click('[data-test=suggest-alphas-colemak-dh]')
  await expect(board).toContainText('QWFPB')
  await page.click('[data-test=suggest-alphas-qwerty]')

  await expect(page.locator('[data-test=next]')).toHaveText('This is my keyboard')
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=rename]')).toBeVisible()
  await expect(page.locator('[data-test=split-status]')).toHaveAttribute('title', /types for both/, { timeout: 10_000 })

  // It types at once: Q, W on the left half; the left inner thumb key is Space; Y on the right.
  for (const key of [0, 1, 16, 17]) await tap(page, key)
  await expect(typed(page)).toHaveText('qw y')

  // The layers that were shown come with it: three of them, and the left outer thumb key held brings up the digits.
  await hold(page, 15)
  await pastTappingTerm(page)
  await tap(page, 0)
  await release(page, 15)
  await expect(typed(page)).toHaveText('qw y1')
})

test('six keys are offered as a pad that types digits; another grid is one click away', async ({ page }) => {
  await openDemo(page, 'macropad')
  await expect(page.locator('[data-test=found]')).toBeVisible()
  await probingSettled(page)
  const count = await virtualKeys(page).count()
  for (let key = 0; key < count; key++) await tap(page, key)
  await page.click('[data-test=next]')

  // Guessed as two rows of three. Three rows of two instead: the suggestion follows the rows.
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '2')
  await page.click('[data-test=row-key-1-2]')
  await page.click('[data-test=row-key-1-1]')
  await page.click('[data-test=row-key-1-3]')
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '3')
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=suggested-board] [data-pos]')).toHaveCount(6)
  await page.click('[data-test=back]')
  // And back to what was guessed, in one click.
  await page.click('[data-test=guess-rows]')
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '2')
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=suggestion]')).toBeVisible()
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=rename]')).toBeVisible()
  for (const key of [0, 1, 5]) await tap(page, key)
  await expect(typed(page)).toHaveText('126')
})

test('a key missed at first is pressed on the rows screen, joins at the end and is dragged into its row', async ({ page }) => {
  await openDemo(page, 'macropad')
  await expect(page.locator('[data-test=found]')).toBeVisible()
  await probingSettled(page)
  // The second key is left out.
  for (const key of [0, 2, 3, 4, 5]) await tap(page, key)
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=rows-1]')).toBeVisible()
  await probingSettled(page)
  await tap(page, 1)
  await expect(page.locator('[data-test=stray-key]')).toBeVisible()
  await expect(page.locator('[data-test^=row-key-1-]')).toHaveCount(6)
  // Six keys now: two rows of three, and the new key goes from the end to the second place.
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '2')
  await transitionsDone(page.locator('.wizard'))
  const [a, b] = [await page.locator('[data-test=row-key-1-5]').boundingBox(), await page.locator('[data-test=row-key-1-1]').boundingBox()]
  await page.mouse.move(a!.x + a!.width / 2, a!.y + a!.height / 2)
  await page.mouse.down()
  await page.mouse.move(b!.x + b!.width / 2, b!.y + b!.height / 2, { steps: 8 })
  await page.mouse.up()
  await page.click('[data-test=next]')
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=rename]')).toBeVisible()
  for (let key = 0; key < 6; key++) await tap(page, key)
  await expect(typed(page)).toHaveText('123456')
})

test('keys pressed out of order are dragged to where they belong, on either screen', async ({ page }) => {
  await openDemo(page, 'macropad')
  await expect(page.locator('[data-test=found]')).toBeVisible()
  await probingSettled(page)
  for (let key = 0; key < 6; key++) await tap(page, key)

  const drag = async (from: string, to: string) => {
    // The keys are still on their way to this screen for a moment.
    await transitionsDone(page.locator('.wizard'))
    const [a, b] = [await page.locator(from).boundingBox(), await page.locator(to).boundingBox()]
    await page.mouse.move(a!.x + a!.width / 2, a!.y + a!.height / 2)
    await page.mouse.down()
    await page.mouse.move(b!.x + b!.width / 2, b!.y + b!.height / 2, { steps: 8 })
    await page.mouse.up()
  }
  // The key pressed first goes to the third place: the second and third move up.
  await drag('[data-test=found-key-1-0]', '[data-test=found-key-1-2]')
  await page.click('[data-test=next]')
  // On the rows screen too: the key now last goes back to the fourth place.
  await drag('[data-test=row-key-1-5]', '[data-test=row-key-1-3]')
  // A drag is not a click: no row end was set or taken back by it.
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '2')
  await page.click('[data-test=next]')
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=rename]')).toBeVisible()

  // The pad types 1 to 6 in the order as arranged: 2 3 1 6 4 5.
  for (let key = 0; key < 6; key++) await tap(page, key)
  await expect(typed(page)).toHaveText('312564')
})

test('ready-made keymaps: a keyboard set up with empty keys gets a whole keymap later, from the editor', async ({ page }) => {
  await openDemo(page, 'forty')
  await runWizard(page, { empty: true })
  await page.click('[data-test=starter-open]')
  const dialog = page.locator('[data-test=starter-dialog]')
  await expect(dialog.locator('[data-test=starter-grid-4x10]')).toHaveClass(/on/)
  await expect(dialog.locator('[data-test=starter-board]')).toContainText('Q')
  await page.selectOption('[data-test=starter-alphas]', 'colemak-dh')
  await expect(dialog.locator('[data-test=starter-board]')).toContainText('QWFPB')
  await page.click('[data-test=starter-apply]')
  await expect(dialog).toHaveCount(0)
  await saved(page)
  // Q W F on the top row, and Space in the bottom row.
  for (const key of [0, 1, 2, 34]) await tap(page, key)
  await expect(typed(page)).toHaveText('qwf ')
})

test('placing letters by hand: the number row is placed like a letter row', async ({ page }) => {
  await openDemo(page, 'forty')
  await runWizard(page, { empty: true })
  await page.click('[data-test=letters-open]')
  // The top row of the keyboard gets the digits, the three below it the letters.
  const board = (pos: number) => page.locator(`[data-test=letters-board] [data-pos="${pos}"]`)
  await page.click('[data-test=letter-row-3]')
  await board(0).dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await expect(page.locator('[data-test=letter-row-3]')).toContainText('10 keys')
  await page.click('[data-test=letter-row-0]')
  await board(10).dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await page.click('[data-test=letters-apply]')
  await saved(page)
  for (const key of [0, 9, 10]) await tap(page, key)
  await expect(typed(page)).toHaveText('10q')
})
