import { expect, test } from 'vitest'
import { anyKeyboard } from '../../src/lib/anykeyboard'

test('the keyboard drawn for an unknown one has a place for the keys a computer names', () => {
  const board = anyKeyboard(false)
  expect(board.layout).toHaveLength(87)
  const codes = ['KeyA', 'KeyZ', 'Digit1', 'Digit0', 'Space', 'Enter', 'Backspace', 'Tab', 'Escape', 'F1', 'F12', 'ArrowUp', 'ShiftLeft', 'ShiftRight', 'ControlLeft', 'MetaLeft', 'AltRight', 'Delete', 'PageDown', 'Slash']
  const places = codes.map((code) => board.at(code))
  expect(places.every((pos) => pos !== undefined)).toBe(true)
  expect(new Set(places).size).toBe(codes.length)
  expect(board.types(0x2c)).toBe(board.at('Space'))
  expect(board.legend(board.at('KeyQ')!)?.main).toBe('Q')
})
