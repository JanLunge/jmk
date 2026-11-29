import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const uf2 = createRequire(import.meta.url)('../../electron/uf2.cjs')

const GLOVE80_LEFT = `UF2 Bootloader 0.6.4-11-gdb8be9f-dirty lib/nrfx (v2.0.0)
Model: Glove80 v1 LH
Board-ID: Glove80-LH-revH
Date: Jan  1 1980
SoftDevice: S140 6.1.1
`
// As a nice!nano clone's bootloader 0.6.0 writes it, with "version".
const NICE_NANO = `UF2 Bootloader 0.6.0 lib/nrfx (v2.0.0) lib/tinyusb (0.10.1-41-gdf0cda2d) lib/uf2 (remotes/origin/configupdate-9-gadbb8c7)
Model: nice!nano
Board-ID: nRF52840-nicenano
SoftDevice: S140 version 6.1.1
Date: Jun 19 2021
`
const XIAO = `UF2 Bootloader 0.6.2
Model: Seeed XIAO nRF52840
Board-ID: Seeed_XIAO_nRF52840
SoftDevice: S140 7.3.0
`
const BARE = `UF2 Bootloader 0.6.4
Model: Adafruit Feather nRF52840 Express
Board-ID: nRF52840-Feather-revD
SoftDevice: not found
`

/** A UF2 file of two blocks for `start`, with Adafruit's family number. */
function image(start: number): Buffer {
  const data = Buffer.alloc(1024)
  for (let block = 0; block < 2; block++) {
    const at = block * 512
    data.writeUInt32LE(0x0a324655, at)
    data.writeUInt32LE(0x9e5d5157, at + 4)
    data.writeUInt32LE(0x2000, at + 8)
    data.writeUInt32LE(start + block * 256, at + 12)
    data.writeUInt32LE(256, at + 16)
    data.writeUInt32LE(block, at + 20)
    data.writeUInt32LE(2, at + 24)
    data.writeUInt32LE(0xada52840, at + 28)
    data.writeUInt32LE(0x0ab16f30, at + 508)
  }
  return data
}

describe('nRF52840 firmware placement', () => {
  it('puts a Glove80 half behind its S140 6.1.1 with its own family number', () => {
    const info = uf2.readInfo(GLOVE80_LEFT)
    expect(uf2.isNrf52840(info)).toBe(true)
    expect(uf2.nrfPlan(info)).toEqual({ file: 'jmk-nrf52840-s140v6.uf2', family: 0x9807b007, start: 0x26000 })
    expect(uf2.nrfPlan(uf2.readInfo(GLOVE80_LEFT.replace(/LH/g, 'RH'))).family).toBe(0x9808b007)
  })

  it('keeps the SoftDevice on other boards too, with Adafruit’s family number', () => {
    expect(uf2.nrfPlan(uf2.readInfo(NICE_NANO))).toEqual({ file: 'jmk-nrf52840-s140v6.uf2', family: 0xada52840, start: 0x26000 })
    expect(uf2.nrfPlan(uf2.readInfo(XIAO))).toEqual({ file: 'jmk-nrf52840-s140v7.uf2', family: 0xada52840, start: 0x27000 })
  })

  it('starts at 0x1000 where no SoftDevice is left, as on a board that already runs JMK', () => {
    expect(uf2.nrfPlan(uf2.readInfo(BARE))).toEqual({ file: 'jmk-nrf52840.uf2', family: 0xada52840, start: 0x1000 })
    expect(uf2.nrfPlan(uf2.readInfo(NICE_NANO.replace('S140 version 6.1.1', 'not found'))).start).toBe(0x1000)
  })

  it('overwrites a SoftDevice it has no image for, except on a Glove80, which refuses', () => {
    expect(uf2.nrfPlan(uf2.readInfo(NICE_NANO.replace('S140 version 6.1.1', 'S113 version 7.2.0'))).start).toBe(0x1000)
    expect(uf2.nrfPlan(uf2.readInfo(GLOVE80_LEFT.replace('6.1.1', '7.3.0'))).start).toBe(0x27000)
    expect(uf2.nrfPlan(uf2.readInfo(GLOVE80_LEFT.replace('S140 6.1.1', 'S113 7.2.0'))).error).toMatch(/S113 7.2.0/)
  })

  it('marks every block with the family number and leaves the rest alone', () => {
    const before = image(0x26000)
    const after = uf2.restamp(before, 0x9808b007)
    expect(uf2.firstAddress(after)).toBe(0x26000)
    for (const at of [0, 512]) {
      expect(after.readUInt32LE(at + 28)).toBe(0x9808b007)
      expect(after.readUInt32LE(at + 8) & 0x2000).toBe(0x2000)
      expect(after.subarray(at + 32, at + 512)).toEqual(before.subarray(at + 32, at + 512))
    }
    expect(before.readUInt32LE(28)).toBe(0xada52840)
    expect(() => uf2.restamp(Buffer.alloc(512), 0x9808b007)).toThrow(/UF2/)
  })
})
