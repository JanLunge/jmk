// The hardware tab: wirings the setup finds, knobs, keys added later and access to the keyboard on Linux.
import { expect, test } from '@playwright/test'
import { assign, giveLetters, hold, pastTappingTerm, release, openDemo, probingSettled, runWizard, saved, scanned, skipArranging, tap, transitionsDone, typed } from './helpers'

test('knob pad: direct wiring and a rotary encoder', async ({ page }) => {
  await openDemo(page, 'knobpad')
  await runWizard(page, { knob: true })
  await page.click('[data-test=nav-hardware]')
  await expect(page.locator('[data-test=wiring-summary]')).toContainText('4 keys, each on its own pin (GP2, GP3, GP4, GP5)')

  await page.click('[data-test=nav-keymap]')
  // The knob sits in the picture: its right half is clockwise, its left half the other way.
  await expect(page.locator('[data-test=keymap-board] [data-knob="4"]')).toBeVisible()
  await assign(page, 5, 27) // clockwise: X
  await assign(page, 4, 29) // counter-clockwise: Z
  await page.click('[data-test=knob-cw-0]')
  await page.click('[data-test=knob-ccw-0]')
  await expect(typed(page)).toHaveText(/^(xz|zx)$/)
  // Which way is clockwise depends on how the knob was soldered; one click fixes it.
  const before = await typed(page).textContent()
  await page.click('[data-test=nav-hardware]')
  // The knob's two pins, shown the other way round.
  const pins = page.locator('[data-test=reverse-0]').locator('..').locator('.mono')
  const [a, b] = (await pins.textContent())!.split(' + ')
  await page.click('[data-test=reverse-0]')
  await expect(pins).toHaveText(`${b} + ${a}`)
  await saved(page)
  await page.click('[data-test=knob-cw-0]')
  await expect(typed(page)).toHaveText(before! + before![1])

  // The knob is also a switch: on key 3 it is drawn as one round key, turned and pressed.
  // Slowly when filmed, so that each state can be seen.
  const pause = () => page.waitForTimeout(process.env.SHOTS ? 1500 : 0)
  await page.click('[data-test=nav-keymap]')
  await pause()
  await page.click('[data-test=edit-layout]')
  await pause()
  await page.locator('[data-test=keymap-board] [data-pos="3"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await pause()
  await page.selectOption('[data-test=knob-on-key]', '4')
  await expect(page.locator('[data-test=keymap-board] [data-knob="4"] [data-pos]')).toHaveCount(3)
  await pause()
  await page.click('[data-test=view-keys]')
  await expect(page.locator('[data-test=keymap-board] .key[data-pos="3"]')).toHaveCount(0)
  await expect(page.locator('[data-test=keymap-board] [data-knob="4"] [data-pos]')).toHaveCount(3)
  // The turns are small tabs on the key; with the knob selected they grow, to be easy to hit.
  const part = (pos: number) => page.locator(`[data-test=keymap-board] [data-knob="4"] [data-pos="${pos}"]`)
  // The key is still selected from arranging it; let go of it first.
  await page.locator('[data-test=keymap-board]').locator('..').click({ position: { x: 20, y: 20 } })
  await expect(page.locator('[data-test=keymap-board] .selected')).toHaveCount(0)
  await transitionsDone(page.locator('[data-test=keymap-board]')) // the tabs shrink over a moment
  // Measured against a plain key: the whole picture is drawn larger while nothing is selected.
  const share = async () => (await part(5).boundingBox())!.width / (await page.locator('[data-test=keymap-board] .key[data-pos="0"]').boundingBox())!.width
  const small = await share()
  await pause()
  await assign(page, 3, 4) // pressing the knob: A
  await expect(part(3)).toContainText('A')
  await expect.poll(share).toBeGreaterThan(small * 1.8)
  await pause()
  await part(5).dispatchEvent('pointerdown')
  await part(5).dispatchEvent('pointerup')
  await expect(part(5)).toHaveClass(/selected/)
  await saved(page)
  if (process.env.SHOTS) await page.locator('[data-test=keymap-board]').locator('..').screenshot({ path: `${process.env.SHOTS}/knob-on-key.png` })
  await pause()
  // A click beside the keys lets go of the selection, and the tabs shrink again.
  await page.locator('[data-test=keymap-board]').locator('..').click({ position: { x: 20, y: 20 } })
  await expect(page.locator('[data-test=keymap-board] .selected')).toHaveCount(0)
  await expect.poll(share).toBeCloseTo(small, 1)
  await pause()
})

test('a duplex matrix and keys on pins of their own are found on one board', async ({ page }) => {
  await openDemo(page, 'duplex')
  await runWizard(page)
  await expect(page.locator('[data-test=key-count]')).toHaveText('15 keys')
  // Every switch has a position of its own: fifteen taps, fifteen different letters.
  for (let key = 0; key < 15; key++) await tap(page, key)
  const letters = (await typed(page).innerText()).replace(/\s/g, '')
  expect(new Set(letters).size).toBe(15)

  await page.click('[data-test=nav-hardware]')
  const summary = page.locator('[data-test=wiring-summary]')
  await expect(summary).toContainText('Duplex matrix: rows GP2, GP3; columns GP4, GP5, GP6')
  await expect(summary).toContainText('2 keys, each on its own pin (GP10, GP11)')
  await expect(summary).toContainText('1 key on its own pin to supply voltage (GP12)')

  // The wiring is kept through a restart.
  await saved(page)
  await page.click('[data-test=update-firmware]')
  await expect(page.getByText('update mode')).toBeVisible()
  await expect(page.locator('[data-test=update-firmware]')).toBeVisible({ timeout: 10_000 })
  await expect(page.locator('[data-test=wiring-summary]')).toContainText('1 key on its own pin to supply voltage (GP12)')
  await tap(page, 14)
  await expect(typed(page)).not.toBeEmpty()
})

test('forty keys: a full hand-wired matrix is found', async ({ page }) => {
  test.setTimeout(90_000)
  await openDemo(page, 'forty')
  await runWizard(page)
  await page.click('[data-test=nav-hardware]')
  await expect(page.locator('[data-test=wiring-summary]')).toContainText('rows GP2, GP3, GP4, GP5; columns GP6')
  await expect(page.locator('[data-test=key-count]')).toHaveText('40 keys')
})

test('a key skipped during setup is added afterwards', async ({ page }) => {
  await openDemo(page, 'macropad')
  // The wizard, pressing every key but the last.
  await expect(page.locator('[data-test=found]')).toBeVisible()
  await probingSettled(page)
  for (let key = 0; key < 5; key++) await tap(page, key)
  await expect(page.locator('[data-test=count]')).toContainText('5 keys')
  await page.click('[data-test=next]')
  await skipArranging(page)
  await expect(page.locator('[data-test=key-count]')).toHaveText('5 keys')

  await page.click('[data-test=nav-hardware]')
  await page.click('[data-test=add-key]')
  await expect(page.locator('[data-test=add-key-listening]')).toBeVisible()
  await probingSettled(page)
  await tap(page, 0) // already known
  await expect(page.locator('[data-test=add-key-problem]')).toContainText('already part')
  await tap(page, 5)
  await expect(page.locator('[data-test=key-count]')).toHaveText('6 keys')
  await expect(page.locator('[data-test=add-key]')).toBeVisible()
  // Like every key of a new keyboard it starts empty.
  await page.click('[data-test=nav-keymap]')
  await giveLetters(page)
  await tap(page, 5)
  await tap(page, 0)
  await expect(typed(page)).toHaveText('fa')
})

test('a knob skipped during setup is added afterwards, and taken out again', async ({ page }) => {
  await openDemo(page, 'knobpad')
  await runWizard(page) // the knob is left out
  await page.click('[data-test=nav-hardware]')
  const card = page.locator('[data-test=knobs]')
  await card.scrollIntoViewIfNeeded()
  if (process.env.SHOTS) await card.screenshot({ path: `${process.env.SHOTS}/knob-none.png` })
  await page.click('[data-test=add-knob]')
  await probingSettled(page)
  if (process.env.SHOTS) await card.screenshot({ path: `${process.env.SHOTS}/knob-turn.png` })
  for (let i = 0; i < 4; i++) {
    await page.click('[data-test=knob-cw-0]')
    await scanned(page, 140)
  }
  await expect(page.locator('[data-test=add-knob-listening]')).toContainText('Now press the knob')
  if (process.env.SHOTS) await card.screenshot({ path: `${process.env.SHOTS}/knob-press.png` })
  // Pressing it is a key the keyboard has already.
  await tap(page, 3)
  await expect(page.locator('[data-test=reverse-0]')).toBeVisible()
  await saved(page)
  if (process.env.SHOTS) await card.screenshot({ path: `${process.env.SHOTS}/knob-added.png` })

  await page.click('[data-test=nav-keymap]')
  // One round key with its two turns; the letters are still where they were.
  await expect(page.locator('[data-test=keymap-board] [data-knob="4"] [data-pos]')).toHaveCount(3)
  if (process.env.SHOTS) await page.locator('[data-test=keymap-board]').locator('..').screenshot({ path: `${process.env.SHOTS}/knob-keymap.png` })
  await assign(page, 5, 27) // clockwise: X
  await page.click('[data-test=knob-cw-0]')
  await tap(page, 3)
  await expect(typed(page)).toHaveText('xd')

  await page.click('[data-test=nav-hardware]')
  await page.click('[data-test=remove-knob-0]')
  await expect(page.locator('[data-test=reverse-0]')).toHaveCount(0)
  await saved(page)
  await page.click('[data-test=knob-cw-0]')
  await tap(page, 0)
  await expect(typed(page)).toHaveText('xda')
})

test('linux: a keyboard the system keeps the app from is let in with one click', async ({ page }) => {
  // Stands in for the desktop shell on a Linux computer without the udev rule.
  await page.addInitScript(() => {
    const state = { blocked: 1, asked: 0 }
    Object.assign(window, {
      linux: state,
      jmkDesktop: {
        platform: 'linux',
        flash: async () => '',
        drives: async () => [],
        bundled: async () => [],
        access: async () => ({ blocked: state.blocked, command: 'printf rule | sudo tee /etc/udev/rules.d/70-jmk-keyboard.rules' }),
        allowAccess: async () => {
          // The first time the password dialog cannot be shown.
          if (state.asked++ === 0) return 'The system did not accept the password, or could not ask for it.'
          state.blocked = 0
          return ''
        },
        update: { state: async () => ({ kind: 'off', version: 'test' }), check: async () => ({ kind: 'off', version: 'test' }), install: async () => {}, watch: () => {} },
      },
    })
  })
  await page.goto('/')
  const notice = page.locator('[data-test=linux-access]')
  await expect(notice).toContainText('Linux keeps POG from your keyboard')
  await expect(page.locator('[data-test=linux-command]')).toHaveCount(0)

  // What cannot be done from the app is offered as a command to run.
  await page.click('[data-test=linux-allow]')
  await expect(page.locator('[data-test=linux-problem]')).toContainText('could not ask')
  await expect(page.locator('[data-test=linux-command]')).toContainText('70-jmk-keyboard.rules')

  await page.click('[data-test=linux-allow]')
  await expect(notice).toHaveCount(0)
})

test('erasing everything takes out trackballs, trackpads and the display first', async ({ page }) => {
  await openDemo(page, 'knobpad')
  await runWizard(page, { knob: true })
  await page.click('[data-test=nav-hardware]')
  // What the app asks of the keyboard from here on.
  await page.evaluate(() => {
    const { client } = (window as unknown as { jmk: { app: { sessions: { client: { request(request: unknown): unknown } }[] } } }).jmk.app.sessions[0]!
    const asked: string[] = []
    Object.assign(window, { asked })
    const send = client.request.bind(client)
    client.request = (request) => {
      asked.push(JSON.stringify(request))
      return send(request)
    }
  })
  await page.click('[data-test=factory-reset]')
  await page.click('[data-test=factory-reset-confirm]')
  await expect(page.locator('.wizard')).toBeVisible()

  const asked = await page.evaluate(() => (window as unknown as { asked: string[] }).asked)
  const wipe = asked.indexOf('"FactoryReset"')
  expect(asked.slice(wipe - 2, wipe + 1)).toEqual(['{"SetPointers":[]}', '{"SetDisplay":null}', '"FactoryReset"'])
})

test('an OLED display is set up by hand, previewed and removed', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1500 })
  await openDemo(page, 'knobpad')
  await runWizard(page, { knob: true })
  // The third key is Shift while held, to see the modifiers on the display.
  await page.locator('[data-test=keymap-board] [data-pos="2"]').dispatchEvent('pointerdown')
  await page.dispatchEvent('body', 'pointerup')
  await page.check('[data-test=hold-tap]')
  await page.click('[data-test=nav-hardware]')
  const card = page.locator('[data-test=display]')
  await expect(card.locator('[data-test=display-none]')).toBeVisible()

  await card.locator('[data-test=display-by-hand]').click()
  // A virtual keyboard's display always answers.
  await expect(card.locator('[data-test=display-found]')).toContainText('Display answers.')
  const preview = card.locator('[data-test=display-preview] path')
  const drawn = () => preview.getAttribute('d')
  await expect.poll(drawn).not.toBe('')
  const unnamed = await drawn()

  // A name for the base layer shows in place of its number; a taller display has room below.
  await card.locator('summary', { hasText: 'Layer names' }).click()
  await card.locator('[data-test=display-name-0]').fill('Base')
  // The live preview redraws meanwhile; what was typed stays.
  await page.waitForTimeout(300)
  await card.locator('[data-test=display-name-0]').press('Tab')
  await expect.poll(drawn).not.toBe(unnamed)
  await card.locator('summary', { hasText: 'Pins and kind' }).click()
  await card.locator('[data-test=display-height]').selectOption('64')
  await expect(card.locator('[data-test=display-preview] svg')).toHaveAttribute('viewBox', '0 0 128 64')
  await card.locator('[data-test=display-controller]').selectOption('Sh1106')
  await expect(card.locator('[data-test=display-found]')).toContainText('Display answers.')
  // A virtual keyboard's preview is its display as it is: holding Shift shows.
  const named = await drawn()
  await hold(page, 2)
  await pastTappingTerm(page)
  await expect.poll(drawn).not.toBe(named)
  if (process.env.SHOTS) await card.screenshot({ path: `${process.env.SHOTS}/display-card.png` })
  await release(page, 2)
  await expect.poll(drawn).toBe(named)

  // The layer's name in large letters, dimmer, resting after its own times: the keyboard draws it so at once.
  await card.locator('[data-test=display-text-size]').selectOption('3')
  await expect.poll(drawn).not.toBe(named)
  const large = await drawn()
  await card.locator('[data-test=display-text-size]').selectOption('1')
  await expect.poll(drawn).not.toBe(large)
  await card.locator('[data-test=display-text-size]').selectOption('3')
  await expect.poll(drawn).toBe(large)
  const opacity = () => preview.evaluate((path) => Number((path as SVGPathElement).style.opacity))
  const bright = await opacity()
  await card.locator('[data-test=display-brightness]').fill('40')
  await expect.poll(opacity).toBeLessThan(bright)
  await expect(card.locator('[data-test=display-look-settings]')).toContainText('Brightness 16%')
  await card.locator('[data-test=display-dim-after]').selectOption('30')
  await card.locator('[data-test=display-off-after]').selectOption('300')
  // Changed one right after the other, both stay.
  await expect(card.locator('[data-test=display-off-after]')).toHaveValue('300')
  await expect(card.locator('[data-test=display-dim-after]')).toHaveValue('30')
  if (process.env.SHOTS) await card.screenshot({ path: `${process.env.SHOTS}/display-look.png` })

  // Mounted upright: the preview stands, 64 wide and 128 high, and the board's display is drawn so.
  await card.locator('[data-test=display-orientation]').selectOption('90')
  await expect(card.locator('[data-test=display-preview] svg')).toHaveAttribute('viewBox', '0 0 64 128')
  await card.locator('[data-test=display-orientation]').selectOption('270')
  await expect(card.locator('[data-test=display-orientation]')).toHaveValue('270')

  // A picture, fitted to the upright display, shown in place of the status straight away.
  await card.locator('[data-test=display-picture-file]').setInputFiles(new URL('../../build/icon.png', import.meta.url).pathname)
  await expect(card.locator('[data-test=display-picture-preview]')).toBeVisible()
  await expect(card.locator('[data-test=display-picture-when]')).toHaveValue('0')
  await expect.poll(drawn).not.toBe(large)
  const pictured = await drawn()
  await card.locator('[data-test=display-picture-invert]').check()
  await expect.poll(drawn).not.toBe(pictured)
  // Turned wide again, the picture no longer fits and says so.
  await card.locator('[data-test=display-orientation]').selectOption('0')
  await expect(card.locator('[data-test=display-picture-misfit]')).toBeVisible()
  if (process.env.SHOTS) await card.screenshot({ path: `${process.env.SHOTS}/display-picture.png` })
  await card.locator('[data-test=display-picture-when]').selectOption('30')
  await expect.poll(drawn).toBe(large)
  await card.locator('[data-test=display-picture-remove]').click()
  await expect(card.locator('[data-test=display-picture-preview]')).toHaveCount(0)

  // Its pins are taken: the diagram shows them as the display's.
  await expect(page.locator('.role-display')).toHaveCount(2)
  await card.locator('[data-test=display-remove]').click()
  await expect(card.locator('[data-test=display-none]')).toBeVisible()
  await expect(page.locator('.role-display')).toHaveCount(0)
})
