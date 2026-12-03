// Which keyboard of the catalogue a board is, as the user said in its setup.
// Kept in this app, by the board's serial number: the firmware has no place
// for it yet, so another computer does not know it.

import type { Session } from './session'

const KEY = 'pog-keyboard-models'
const serial = (session: Session) => session.info.uid.map((byte) => byte.toString(16).padStart(2, '0')).join('')

function read(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}')
  } catch {
    return {}
  }
}

/** The catalogue id of the keyboard this board was said to be. */
export const modelOf = (session: Session): string | undefined => read()[serial(session)]

export function setModel(session: Session, id: string | undefined): void {
  const all = read()
  if (id) all[serial(session)] = id
  else delete all[serial(session)]
  try {
    localStorage.setItem(KEY, JSON.stringify(all))
  } catch {
    // Without storage the answer lasts as long as the page.
  }
}
