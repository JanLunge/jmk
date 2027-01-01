import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const { putFirmware } = createRequire(import.meta.url)('../../electron/copy.cjs')

describe('copying firmware onto a bootloader drive', () => {
  let drive: string
  beforeEach(() => void (drive = mkdtempSync(join(tmpdir(), 'pog-drive-'))))
  afterEach(() => rmSync(drive, { recursive: true, force: true }))
  const quick = { afterError: 300, afterCopy: 300 }

  it('is done once the board restarts and its drive goes away', async () => {
    const copied = putFirmware(drive, 'jmk.uf2', Buffer.from('firmware'), { ...quick, afterCopy: 5000 })
    await expect.poll(() => existsSync(join(drive, 'jmk.uf2')) && readFileSync(join(drive, 'jmk.uf2'), 'utf8')).toBe('firmware')
    rmSync(drive, { recursive: true })
    await expect(copied).resolves.toBeUndefined()
  })

  it('says so when the board ignores the file', async () => {
    await expect(putFirmware(drive, 'jmk.uf2', Buffer.from('not firmware'), quick)).rejects.toThrow('still in update mode')
  })

  it('passes a failed copy on while the drive is still there', async () => {
    await expect(putFirmware(drive, 'missing/jmk.uf2', Buffer.from('firmware'), quick)).rejects.toThrow('ENOENT')
  })

  it('takes a failed copy for done when the drive is gone', async () => {
    rmSync(drive, { recursive: true })
    await expect(putFirmware(drive, 'jmk.uf2', Buffer.from('firmware'), quick)).resolves.toBeUndefined()
  })
})
