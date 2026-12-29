// The setup wizard: finding the keys of a keyboard in one piece, its rows and letters, and a keyboard file.
import { expect, test } from '@playwright/test'
import { assign, openDemo, pickDemo, plugInNew, probingSettled, runSplitWizard, runWizard, saved, swipe, tap, typed, transitionsDone } from './helpers'

test('macro pad: setup finds the matrix, keys type, edits are live and survive a restart', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page)
  await expect(page.locator('[data-test=nav-keymap]')).toBeVisible()

  await tap(page, 0)
  await tap(page, 5)
  await expect(typed(page)).toHaveText('af')

  await assign(page, 0, 0x14) // Q
  await tap(page, 0)
  await expect(typed(page)).toHaveText('afq')

  await page.click('[data-test=nav-hardware]')
  await expect(page.locator('[data-test=wiring-summary]')).toContainText('rows GP16, GP17; columns GP18, GP19, GP20')

  await saved(page)
  // A firmware update restarts the keyboard; saved settings must come back.
  await page.click('[data-test=update-firmware]')
  // Each is shown for a moment only, one after the other: on a busy machine the first can pass unseen.
  await expect(page.getByText('update mode').or(page.getByText('Firmware updated; your settings were kept'))).toBeVisible({ timeout: 10_000 })
  await expect(page.locator('[data-test=update-firmware]')).toBeVisible({ timeout: 10_000 })
  await tap(page, 0)
  await expect(typed(page)).toHaveText('afqq')
})

test('a keyboard file restores a board that is set up again', async ({ page }) => {
  await openDemo(page, 'macropad')
  await runWizard(page)
  await page.fill('[data-test=rename]', 'Pad')
  await page.keyboard.press('Enter')
  await assign(page, 0, 0x14) // Q
  await page.click('[data-test=nav-share]')
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-test=export]')])
  const file = await download.path()

  // A new board, as after flashing anew: its setup takes the file instead of key presses.
  await page.goto('/')
  await openDemo(page, 'macropad')
  await expect(page.locator('[data-test=found]')).toBeVisible()
  await page.locator('[data-test=restore-file]').setInputFiles(file)
  await expect(page.locator('[data-test=restore-dialog]')).toContainText('Restore “Pad”')
  await page.click('[data-test=restore-apply]')
  await expect(page.locator('[data-test=rename]')).toHaveValue('Pad')
  await tap(page, 0)
  await tap(page, 1)
  await expect(typed(page)).toHaveText('qb')
})

test('a virtual board takes a keyboard file written for an RP2040', async ({ page }) => {
  await openDemo(page, 'twophase')
  await expect(page.locator('[data-test=found]')).toBeVisible()
  await page.locator('[data-test=restore-file]').setInputFiles(new URL('../../../keyboards/two-phase-pad.jmk.json', import.meta.url).pathname)
  await expect(page.locator('[data-test=restore-dialog]')).toContainText('Two-phase pad')
  await page.click('[data-test=restore-apply]')
  await expect(page.locator('[data-test=rename]')).toHaveValue('Two-phase pad')
  // Each letter in two presses: a key picks its legends, the next key's spot picks one.
  for (const key of [0, 0, 0, 1, 5, 5]) await tap(page, key)
  await expect(typed(page)).toHaveText('ngt')
})

test('a QMK keyboard and its keymap set a board up, saying what did not come along', async ({ page }) => {
  // The virtual macro pad as QMK would describe it: two rows of three, diodes from column to row.
  const keyboard = {
    keyboard_name: 'qmk pad',
    processor: 'RP2040',
    diode_direction: 'COL2ROW',
    matrix_pins: { rows: ['GP16', 'GP17'], cols: ['GP18', 'GP19', 'GP20'] },
    layouts: { LAYOUT: { layout: [0, 1].flatMap((row) => [0, 1, 2].map((col) => ({ matrix: [row, col], x: col, y: row }))) } },
  }
  const keymap = `
    enum layers { _BASE, _FN };
    const uint16_t PROGMEM keymaps[][MATRIX_ROWS][MATRIX_COLS] = {
      [_BASE] = LAYOUT(KC_Q, LT(_FN, KC_M), KC_K, RGB_TOG, KC_2, MO(_FN)),
      [_FN] = LAYOUT(KC_F1, _______, _______, _______, _______, _______)
    };`
  await openDemo(page, 'macropad')
  await expect(page.locator('[data-test=found]')).toBeVisible()
  await page.locator('[data-test=restore-file]').setInputFiles([
    { name: 'keyboard.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(keyboard)) },
    { name: 'keymap.c', mimeType: 'text/x-c', buffer: Buffer.from(keymap) },
  ])
  await expect(page.locator('[data-test=restore-dialog]')).toContainText('Set up “qmk pad”')
  await expect(page.locator('[data-test=restore-dialog]')).toContainText('From QMK')
  await expect(page.locator('[data-test=import-notes]')).toContainText('RGB_TOG')
  await expect(page.locator('.overlay').first()).toHaveCSS('opacity', '1')
  await page.screenshot({ path: test.info().outputPath('import-dialog.png') })
  await page.click('[data-test=restore-apply]')
  await expect(page.locator('[data-test=rename]')).toHaveValue('qmk pad')
  await tap(page, 0)
  await tap(page, 1)
  await tap(page, 2)
  await expect(typed(page)).toHaveText('qmk')
  await page.screenshot({ path: test.info().outputPath('imported-keymap.png') })
})

test('a layout saved by Vial sets a board up with its macros and tap dances', async ({ page }) => {
  // The same pad as QMK describes it, and the keys as Vial's app saves them, by matrix row and column.
  const keyboard = {
    keyboard_name: 'vial pad',
    processor: 'RP2040',
    diode_direction: 'COL2ROW',
    matrix_pins: { rows: ['GP16', 'GP17'], cols: ['GP18', 'GP19', 'GP20'] },
    layouts: { LAYOUT: { layout: [0, 1].flatMap((row) => [0, 1, 2].map((col) => ({ matrix: [row, col], x: col, y: row }))) } },
  }
  const vil = {
    version: 1,
    uid: 1,
    layout: [
      [
        ['KC_V', 'M0', 'TD(0)'],
        ['RGB_TOG', 'LT1(KC_SPACE)', 'KC_NO'],
      ],
      ...Array.from({ length: 15 }, () => [['KC_TRNS', 'KC_TRNS', 'KC_TRNS'], ['KC_TRNS', 'KC_TRNS', 'KC_TRNS']]),
    ],
    encoder_layout: [],
    macro: [[['text', 'ia']], [], [], []],
    vial_protocol: 6,
    via_protocol: 9,
    tap_dance: [['KC_L', 'KC_LCTRL', 'KC_NO', 'KC_NO', 200]],
    combo: [],
    key_override: [],
  }
  await openDemo(page, 'macropad')
  await expect(page.locator('[data-test=found]')).toBeVisible()
  await page.locator('[data-test=restore-file]').setInputFiles([
    { name: 'keyboard.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(keyboard)) },
    { name: 'pad.vil', mimeType: 'application/octet-stream', buffer: Buffer.from(JSON.stringify(vil)) },
  ])
  await expect(page.locator('[data-test=restore-dialog]')).toContainText('Set up “vial pad”')
  await expect(page.locator('[data-test=restore-dialog]')).toContainText('From Vial')
  await expect(page.locator('[data-test=import-notes]')).toContainText('RGB_TOG')
  await expect(page.locator('.overlay').first()).toHaveCSS('opacity', '1')
  await page.screenshot({ path: test.info().outputPath('vial-dialog.png') })
  await page.click('[data-test=restore-apply]')
  await expect(page.locator('[data-test=rename]')).toHaveValue('vial pad')
  await tap(page, 0)
  await tap(page, 1)
  // The tap dance's tap.
  await tap(page, 2)
  await expect(typed(page)).toHaveText('vial')
})

test('setup: row ends give the picture; a macro pad is not asked for letter rows', async ({ page }) => {
  await openDemo(page, 'macropad')
  await expect(page.locator('[data-test=found]')).toBeVisible()
  await probingSettled(page)
  // The bottom row of the bench first: the order pressed is the order drawn.
  for (const key of [3, 4, 5, 0, 1, 2]) await tap(page, key)
  await expect(page.locator('[data-test=setup-guide]')).not.toContainText('Letters')
  await page.click('[data-test=next]')

  // The last key of the first row, pressed on the keyboard; a key not pressed before does not count.
  // Six keys are guessed as two rows of three; a guess is marked as one.
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '2')
  await expect(page.locator('[data-test=row-key-1-2]')).toHaveClass(/guessed/)
  // Pressed on the keyboard, the guessed end is the user's own: it stays, and is a guess no more.
  await tap(page, 5)
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '2')
  await expect(page.locator('[data-test=row-key-1-2]')).toHaveClass(/end/)
  await expect(page.locator('[data-test=row-key-1-2]')).not.toHaveClass(/guessed/)
  // Another key pressed ends its row too; pressed again, it does not.
  await tap(page, 3)
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '3')
  await tap(page, 3)
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '2')
  // Taken back and set again with a click.
  await page.click('[data-test=row-key-1-2]')
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '1')
  await page.click('[data-test=row-key-1-2]')

  // The pad suggested for these rows is declined. Six keys cannot hold the alphabet, so that is the end.
  await page.click('[data-test=next]')
  await transitionsDone(page.locator('.wizard'))
  await page.click('[data-test=by-hand]')
  await expect(page.locator('[data-test=rename]')).toBeVisible()
  await expect(page.locator('[data-test=letters-board]')).toHaveCount(0)

  // The first key pressed is top left; the row pressed second sits below it.
  const places = await page.locator('[data-test=keymap-board] [data-pos]').evaluateAll((keys) =>
    keys
      .map((key) => ({ pos: Number(key.getAttribute('data-pos')), box: key.getBoundingClientRect() }))
      .sort((a, b) => Math.round(a.box.y - b.box.y) || a.box.x - b.box.x)
      .map((key) => key.pos),
  )
  expect(places).toEqual([0, 1, 2, 3, 4, 5])
})

test('setup: a trackpad is found, and two swipes on it tell how it sits', async ({ page }) => {
  await openDemo(page, 'trackpad')
  // It is found and set up first. From here on the page listens for keys, and says so.
  await expect(page.locator('[data-test=keys-heading]')).toHaveText('Press every key once.')
  for (let key = 0; key < 6; key++) await tap(page, key)
  await expect(page.locator('[data-test=count]')).toContainText('6 key')
  await page.click('[data-test=next]')
  // The keyboard is finished first; the trackpad comes last.
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=suggestion]')).toBeVisible()
  await page.click('[data-test=next]')

  const heading = page.locator('[data-test=swipe-heading]')
  await expect(heading).toContainText('down the trackpad')
  // Too short to tell.
  await swipe(page, 0, 10)
  await expect(page.locator('[data-test=swipe-unclear]')).toContainText('too short')
  await swipe(page, 0, 80)
  await expect(heading).toContainText('from left to right')
  await swipe(page, 80, 0)
  await expect(page.locator('[data-test=trackpad-settings]')).toBeVisible()
  const pointer = await page.evaluate(() => {
    const { sessions } = (window as unknown as { jmk: { app: { sessions: { settings: { pointers: unknown[] } }[] } } }).jmk.app
    return JSON.parse(JSON.stringify(sessions[0]!.settings.pointers[0]))
  })
  // The virtual trackpad sits turned by a quarter.
  expect(pointer).toMatchObject({ swap_xy: true, invert_x: true, invert_y: false, scroll: false })
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=rename]')).toBeVisible()
})

test('setup: painted rows give the letters on a keyboard that can hold them', async ({ page }) => {
  await openDemo(page, 'forty')
  await expect(page.locator('[data-test=found]')).toBeVisible()
  await probingSettled(page)
  for (let key = 0; key < 40; key++) await tap(page, key)
  await page.click('[data-test=next]')
  // Four rows of ten, guessed from the forty keys.
  await expect(page.locator('[data-test=rows-1]')).toHaveAttribute('data-rows', '4')
  await expect(page.locator('[data-test=next]')).toHaveText('Continue')
  await page.click('[data-test=next]')
  // The keyboard suggested for these rows is declined: the letters are placed by hand.
  await transitionsDone(page.locator('.wizard'))
  await page.click('[data-test=by-hand]')
  await expect(page.locator('[data-test=setup-guide]')).toContainText('Letters')

  // Colemak-DH: a click on the first key of a row takes the keys to its right too.
  const board = (pos: number) => page.locator(`[data-test=letters-board] [data-pos="${pos}"]`)
  await page.click('[data-test=alphas-colemak-dh]')
  // Positions are numbered in the order the keys were pressed.
  await board(0).dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await expect(page.locator('[data-test=letter-row-0]')).toContainText('10 keys')
  await expect(page.locator('[data-test=letter-row-1]')).toHaveClass(/on/)
  await board(10).dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await expect(board(2)).toHaveText('F')
  await expect(page.locator('[data-test=next]')).toHaveText('Finish')
  await page.click('[data-test=next]')
  await expect(page.locator('[data-test=rename]')).toBeVisible()

  await tap(page, 0)
  await tap(page, 2)
  await tap(page, 10)
  await expect(typed(page)).toHaveText('qfa')
})

test('setup: one keyboard in one piece is guided through, and its controller works itself out', async ({ page }) => {
  await openDemo(page, 'macropad')
  // No second board, so no cable to find.
  const guide = page.locator('.wizard [data-test=setup-guide]')
  await expect(guide).toContainText('Find the keys')
  await expect(guide).not.toContainText('Find the cable')
  await expect(guide.locator('[aria-current=step]')).toHaveText('Find the keys')
  // An RP2040 board does not say which shape it has; the pins in use do.
  const controller = page.locator('[data-test=show-pins]')
  await expect(controller).toContainText('RP2040 controller')
  await expect(controller).not.toContainText('long')
  await probingSettled(page)
  await tap(page, 0)
  await expect(controller).toContainText('RP2040 controller, long')
  // The small picture opens the whole pinout.
  await controller.click()
  await expect(page.locator('[data-test=pins-diagram]')).toBeVisible()
  await page.click('[data-test=close-pins]')
  await page.click('[data-test=undo-key]')
  await expect(page.locator('[data-test=count]')).toContainText('0 keys')

  await runWizard(page)
  // Straight into the editor: no page in between.
  await expect(page.locator('[data-test=rename]')).toHaveValue('Macro pad')
})

test('two virtual keyboards stay apart and can be switched between', async ({ page }) => {
  test.setTimeout(120_000)
  // A macro pad in the middle of its setup, then a split is put on the desk as well.
  await openDemo(page, 'macropad')
  await page.click('.rail .logo')
  await pickDemo(page, 'split')
  await plugInNew(page)
  await expect(page.locator('[data-test=found-other]')).toBeVisible({ timeout: 20_000 })
  const keyboards = page.locator('[data-test=rail-keyboard]')
  await expect(keyboards).toHaveCount(2)

  // The macro pad's setup knows nothing of the split's boards.
  await keyboards.first().click()
  await expect(page.locator('[data-test=virtual-board]')).toContainText('Macro pad')
  await expect(page.locator('.wizard')).toHaveCount(1)
  await expect(page.locator('.wizard [data-test=setup-guide]')).not.toContainText('Find the cable')
  await expect(page.locator('[data-test=arrival]')).toHaveCount(0)
  await expect(page.locator('[data-test=virtual-board]')).toContainText('Macro pad')
  await runWizard(page)
  await expect(page.locator('[data-test=rename]')).toHaveValue('Macro pad')

  // Back to the split, which is where it was left.
  await keyboards.nth(1).click()
  await expect(page.locator('[data-test=keys-heading]')).toHaveText('Press any key under your left hand.')
  await expect(page.locator('[data-test=virtual-board]')).toContainText('Split keyboard')
  await runSplitWizard(page)
  await keyboards.first().click()
  await expect(page.locator('[data-test=rename]')).toHaveValue('Macro pad')
})

test('setup: a key press is acknowledged with a tone, which can be turned off', async ({ page }) => {
  // Count the tones instead of listening to them.
  await page.addInitScript(() => {
    const tones: number[] = ((window as unknown as { tones: number[] }).tones = [])
    // A pitch is set in hertz, a volume well below one.
    const set = AudioParam.prototype.setValueAtTime
    AudioParam.prototype.setValueAtTime = function (value: number, when: number) {
      if (value > 20) tones.push(value)
      return set.call(this, value, when)
    }
  })
  const tones = () => page.evaluate(() => (window as unknown as { tones: number[] }).tones)
  await openDemo(page, 'macropad')
  await probingSettled(page)

  await tap(page, 0)
  await expect(page.locator('[data-test=count]')).toContainText('1 key')
  expect(await tones()).toHaveLength(1)

  // The same key again sounds lower: nothing new was found.
  await tap(page, 0)
  const [fresh, again] = await tones()
  expect(again).toBeLessThan(fresh)

  await page.click('[data-test=sound]')
  await tap(page, 1)
  await expect(page.locator('[data-test=count]')).toContainText('2 keys')
  expect(await tones()).toHaveLength(2)

  // Off stays off the next time the app opens.
  await page.reload()
  expect(await page.evaluate(() => localStorage.getItem('jmk.sound'))).toBe('off')
})
