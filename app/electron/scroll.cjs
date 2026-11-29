// Smooth trackball scrolling on macOS. macOS turns a mouse wheel step into a
// jump of several lines and ignores the finer steps a wheel can announce, so
// a slowly rolled ball scrolls in jerks. With the user's consent the keyboard
// sends its ball's scrolling to the app instead (Request::HostScroll), and
// this posts it to macOS as pixel scrolling, the way a trackpad does.
//
// The events are made with Core Graphics through koffi, a foreign function
// interface that ships ready-built for each platform: no compiler is needed
// to build the app, and nothing runs besides the app itself. Posting events
// for other apps needs the Accessibility permission, which macOS grants to
// POG (or, started from a terminal, to that terminal).
const { execFile } = require('node:child_process')
const { shell, systemPreferences } = require('electron')

// Core Graphics' numbers for what it is asked; see CGEventTypes.h.
const UNIT_PIXEL = 0
const HID_EVENT_TAP = 0
const FIELD_CONTINUOUS = 88
const FIELD_SCROLL_PHASE = 99
const PHASES = { began: 1, changed: 2, ended: 4 }

/** Core Graphics' functions, or why they cannot be had. */
let graphics
function load() {
  if (graphics !== undefined) return graphics
  if (process.platform !== 'darwin') return (graphics = { problem: 'Only on macOS.' })
  try {
    const koffi = require('koffi')
    const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
    const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
    const Event = koffi.pointer('CGEventRef', koffi.opaque())
    graphics = {
      create: cg.func('CGEventCreateScrollWheelEvent2', Event, ['void *', 'uint32_t', 'uint32_t', 'int32_t', 'int32_t', 'int32_t']),
      setField: cg.func('CGEventSetIntegerValueField', 'void', [Event, 'uint32_t', 'int64_t']),
      post: cg.func('CGEventPost', 'void', ['uint32_t', Event]),
      release: cf.func('CFRelease', 'void', [Event]),
      // macOS 10.15 and later ask separately whether an app may post events.
      allowed: cg.func('CGPreflightPostEventAccess', 'bool', []),
      ask: cg.func('CGRequestPostEventAccess', 'bool', []),
    }
  } catch (error) {
    graphics = { problem: `Scrolling cannot be posted in this build: ${error.message}` }
  }
  return graphics
}

/** Whether natural scrolling is on; macOS has it on until the user turns it off. */
const natural = () =>
  new Promise((resolve) => execFile('defaults', ['read', '-g', 'com.apple.swipescrolldirection'], (error, out) => resolve(error ? true : out.trim() !== '0')))

/** What the page needs to know before it scrolls: can it, may it, and which way is natural. */
async function access() {
  const cg = load()
  if (cg.problem) return { available: false, trusted: false, natural: true, problem: cg.problem }
  const trusted = cg.allowed() || systemPreferences.isTrustedAccessibilityClient(false)
  return { available: true, trusted, natural: await natural() }
}

/** Have macOS ask the user for the permission (it adds POG to the list, switched off). */
function askAccess() {
  const cg = load()
  if (cg.problem) return false
  return cg.ask() || systemPreferences.isTrustedAccessibilityClient(true)
}

const openSettings = () => shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility')

/**
 * Post one step of scrolling: `dy` pixels up, `dx` pixels left (macOS's own
 * signs), with the phase of a trackpad gesture so apps scroll the way they
 * do for one, rubber band at the ends included.
 */
function post(_event, dx, dy, phase) {
  const cg = load()
  if (cg.problem || !Number.isFinite(dx) || !Number.isFinite(dy) || !(phase in PHASES)) return
  const event = cg.create(null, UNIT_PIXEL, 2, Math.trunc(dy), Math.trunc(dx), 0)
  if (!event) return
  try {
    cg.setField(event, FIELD_CONTINUOUS, 1)
    cg.setField(event, FIELD_SCROLL_PHASE, PHASES[phase])
    cg.post(HID_EVENT_TAP, event)
  } finally {
    cg.release(event)
  }
}

function serveScrolling(ipcMain) {
  ipcMain.handle('jmk:scroll-access', access)
  ipcMain.handle('jmk:scroll-ask', askAccess)
  ipcMain.handle('jmk:scroll-settings', openSettings)
  // Sent, not invoked: hundreds a second, with no answer to wait for.
  ipcMain.on('jmk:scroll', post)
}

module.exports = { serveScrolling }
