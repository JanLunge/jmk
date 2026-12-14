// Open the files someone picked as a keyboard: a file this configurator
// saved, a pog.json from POG v1 (KMK), or a QMK keyboard with its keymap.

import { parseDefinition, type Definition } from '../definition'
import { fromPog1, isPog1 } from './pog1'
import { fromQmk, isConfigH, isQmkKeymapJson, mergeKeyboards, parseConfigH, parseKeymapC, qmkKeyboardOf, type QmkKeyboard, type QmkKeymap } from './qmk'

export interface OpenedKeyboard {
  definition: Definition
  /** Where it came from when it is not a file of this configurator: "QMK", "POG v1 (KMK)". */
  source?: string
  /** What did not come along, in sentences. */
  notes: string[]
}

export interface PickedFile {
  name: string
  text: string
}

/** What the file pickers take. */
export const KEYBOARD_FILES = '.json,.c,.h,application/json,text/x-c'

/** The files a person picked, read into one keyboard. */
export async function openKeyboardFiles(files: FileList | File[]): Promise<OpenedKeyboard> {
  const picked = await Promise.all([...files].map(async (file) => ({ name: file.name, text: await file.text() })))
  return readKeyboardFiles(picked)
}

export function readKeyboardFiles(files: PickedFile[]): OpenedKeyboard {
  if (!files.length) throw new Error('No file was picked.')
  const boards: QmkKeyboard[] = []
  const configs: QmkKeyboard[] = []
  let keymap: QmkKeymap | undefined
  for (const file of files) {
    let data: unknown
    try {
      data = JSON.parse(file.text)
    } catch {
      if (/keymaps\s*\[/.test(file.text)) {
        keymap = parseKeymapC(file.text)
        continue
      }
      if (isConfigH(file.text)) {
        configs.push(parseConfigH(file.text))
        continue
      }
      throw new Error(`${file.name} is neither JSON nor a QMK keymap.c or config.h.`)
    }
    if (data && typeof data === 'object' && 'schema' in data && 'halves' in data) {
      if (files.length > 1) throw new Error(`${file.name} is a keyboard file of this app; open it on its own.`)
      return { definition: parseDefinition(file.text), notes: [] }
    }
    if (isPog1(data)) {
      if (files.length > 1) throw new Error(`${file.name} is a pog.json from POG v1; open it on its own.`)
      return fromPog1(data)
    }
    if (isQmkKeymapJson(data)) {
      keymap = data
      continue
    }
    const board = qmkKeyboardOf(data)
    if (board) {
      // A parent folder's info.json first, the keyboard's own keyboard.json over it, as QMK reads them.
      if (/info\.json$/i.test(file.name)) boards.unshift(board)
      else boards.push(board)
      continue
    }
    throw new Error(`${file.name} is not a keyboard file this app knows: not one of its own, not a pog.json, not a QMK keyboard or keymap.`)
  }
  if (!boards.length) {
    const name = keymap?.keyboard ? ` (keyboards/${keymap.keyboard} in QMK)` : ''
    throw new Error(`A keymap alone has no wiring. Pick the keyboard's keyboard.json or info.json${name} together with it.`)
  }
  // config.h comes last: QMK reads it over what the data files say.
  return fromQmk(mergeKeyboards([...boards, ...configs]), keymap)
}
