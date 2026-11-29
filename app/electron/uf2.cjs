// Which firmware file goes onto an nRF52840 bootloader drive, and with
// which UF2 family number. Plain functions, so the tests can run them
// without Electron.
//
// The Adafruit nRF52 bootloader, and the ones built from it (the Glove80's),
// say on their drive which SoftDevice sits in flash. JMK does not use it.
// Adafruit's own bootloader lets the image overwrite it, from 0x1000 on;
// that is how JMK runs on the nice!nano and the XIAO nRF52840. The
// Glove80's starts the firmware behind it and keeps it, so there the image
// has to start where the SoftDevice ends (firmware/nrf52840/build.rs).
// Placing images behind the SoftDevice on other boards would work the same,
// but only the Glove80 has run that way so far. No bootloader lets a file
// overwrite itself; a wrongly placed image just does not start, and the
// bootloader can be opened again.

/** UF2 family numbers: Adafruit's for the nRF52840, MoErgo's for the Glove80's halves. */
const FAMILY = {
  nrf52840: 0xada52840,
  glove80Left: 0x9807b007,
  glove80Right: 0x9808b007,
}

/** The firmware file for each place the image can start. */
const FILES = {
  bare: 'jmk-nrf52840.uf2',
  s140v6: 'jmk-nrf52840-s140v6.uf2',
  s140v7: 'jmk-nrf52840-s140v7.uf2',
}

/** The fields of an INFO_UF2.TXT. */
function readInfo(text) {
  const field = (name) => (text.match(new RegExp(`^${name}:\\s*(.+)$`, 'm')) || [])[1]?.trim() || ''
  return { model: field('Model'), boardId: field('Board-ID'), softDevice: field('SoftDevice') }
}

/** A bootloader for an nRF52840: one that says so, or a Glove80's, which names only the keyboard. */
function isNrf52840(info) {
  const says = `${info.boardId} ${info.model}`
  return /nRF52840/i.test(says) || /^Glove80/i.test(info.boardId)
}

/**
 * The file and family number for this drive, or why JMK cannot go there.
 * `info` is what readInfo gave.
 */
function nrfPlan(info) {
  const family = /^Glove80-LH/i.test(info.boardId)
    ? FAMILY.glove80Left
    : /^Glove80-RH/i.test(info.boardId)
      ? FAMILY.glove80Right
      : FAMILY.nrf52840
  const sd = info.softDevice
  if (family === FAMILY.nrf52840 || !sd || /not found|none/i.test(sd)) return { file: FILES.bare, family, start: 0x1000 }
  const version = /S140\s+(\d+)\.(\d+)/i.exec(sd)
  if (version && version[1] === '6' && version[2] === '1') return { file: FILES.s140v6, family, start: 0x26000 }
  if (version && version[1] === '7') return { file: FILES.s140v7, family, start: 0x27000 }
  return { error: `This board's bootloader keeps a SoftDevice JMK has no image for (${sd}).` }
}

const BLOCK = 512
const MAGIC_START0 = 0x0a324655
const FLAG_FAMILY = 0x2000

/** A copy of a UF2 file with every block marked for `family`. */
function restamp(data, family) {
  const out = Buffer.from(data)
  for (let at = 0; at + BLOCK <= out.length; at += BLOCK) {
    if (out.readUInt32LE(at) !== MAGIC_START0) throw new Error('Not a UF2 file.')
    out.writeUInt32LE(out.readUInt32LE(at + 8) | FLAG_FAMILY, at + 8)
    out.writeUInt32LE(family >>> 0, at + 28)
  }
  return out
}

/** The address the image's first block is for. */
const firstAddress = (data) => Buffer.from(data).readUInt32LE(12)

module.exports = { FAMILY, FILES, readInfo, isNrf52840, nrfPlan, restamp, firstAddress }
