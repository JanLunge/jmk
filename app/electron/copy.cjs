// Putting a firmware file onto a bootloader drive, and telling whether the
// board took it. Plain functions, so the tests can run them without Electron.
const fs = require('node:fs')
const path = require('node:path')

/** Whether a path can be reached, asked without holding up the window. */
const reachable = (file) => fs.promises.access(file).then(() => true, () => false)

/** Whether the drive goes away within `ms`, as it does when its board restarts. */
async function goesAway(drive, ms) {
  for (const until = Date.now() + ms; ; ) {
    if (!(await reachable(drive))) return true
    if (Date.now() >= until) return false
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

/**
 * Write a firmware file onto a bootloader drive. The board restarts the
 * moment the last block arrives and takes its drive along: that, and not how
 * the copy ended, says whether the firmware went on. The copy can report an
 * error although it did ("interrupted", "input/output error"), and a
 * bootloader drops a file it cannot use without a word.
 */
async function putFirmware(drive, name, data, { afterError = 3000, afterCopy = 10_000 } = {}) {
  try {
    // Plain bytes, not copyFile: that also copies the file's attributes,
    // which the small file system of a bootloader drive refuses.
    await fs.promises.writeFile(path.join(drive, name), data)
  } catch (error) {
    if (await goesAway(drive, afterError)) return
    throw error
  }
  if (!(await goesAway(drive, afterCopy))) {
    throw new Error('The firmware was copied, but the board did not take it: it is still in update mode. Unplug it, bring it into update mode again and try once more.')
  }
}

module.exports = { putFirmware, reachable }
