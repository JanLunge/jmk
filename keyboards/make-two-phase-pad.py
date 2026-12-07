#!/usr/bin/env python3
"""Writes two-phase-pad.jmk.json: an eight-key pad that types in two presses.

Six keys sit in two columns of three, with SPC and DEL below them. Each of the six
carries six small legends laid out like the six keys themselves. The first press
picks a key's set of legends, the second press types the one in that key's spot:
top left then top right is G, top left twice is N (the green legend on each key is
the one typed by pressing it twice).

The first press is a one-shot layer (protocol 32): layer 1 to 6 is on for the next key only.
SPC and DEL fall through on those layers, so they still work after a first press
and use it up. Each key is wired to a pin of its own (GP2 to GP9), as on the
"Two-phase pad" virtual keyboard in POG.
"""
import json, pathlib

PINS = list(range(2, 10))
UNIT = 100

# The six legends of each key, in its own spots: top left, top right, middle left,
# middle right, bottom left, bottom right. Key order is the same.
LEGENDS = [
    "N G D V . '",
    'P A J L , ?',
    'K Q I B C Z',
    '! Y R E X S',
    ': - U M O F',
    '( ) ; H W T',
]

# HID usages; a tuple is (usage, shifted).
CHAR = {**{chr(ord('A') + i): (4 + i, False) for i in range(26)},
        '.': (0x37, False), ',': (0x36, False), "'": (0x34, False), ';': (0x33, False), '-': (0x2D, False),
        '?': (0x38, True), '!': (0x1E, True), ':': (0x33, True), '(': (0x26, True), ')': (0x27, True)}
SHIFT = 2
SPACE, BACKSPACE = 0x2C, 0x2A


def types(char):
    usage, shifted = CHAR[char]
    return {'Basic': {'ModKey': {'mods': SHIFT, 'key': usage}}} if shifted else {'Basic': {'Key': usage}}


base = [{'Basic': {'OneShotLayer': cluster + 1}} for cluster in range(6)]
base += [{'Basic': {'Key': SPACE}}, {'Basic': {'Key': BACKSPACE}}]
layers = [base] + [[types(char) for char in legends.split()] + ['Transparent', 'Transparent'] for legends in LEGENDS]

layout = [{'x': (pos % 2) * UNIT, 'y': (pos // 2) * UNIT, 'w': UNIT, 'h': UNIT, 'r': 0} for pos in range(8)]

definition = {
    'schema': 1,
    'name': 'Two-phase pad',
    'controller': 'generic',
    'mcu': 'Rp2040',
    'halves': [{'hardware': {
        'matrix': {'Direct': {'pins': PINS, 'active_high': False}},
        'reserved_pins': [],
        'debounce_ms': 5,
        'encoders': [],
        'split': 'None',
    }}],
    'layout': layout,
    'keymap': {
        'layers': layers,
        'profiles': [{'flavor': 'Balanced', 'tapping_term_ms': 200, 'require_prior_idle_ms': 0}] * 4,
        'combos': [],
        'macros': [[] for _ in range(16)],
    },
}
out = pathlib.Path(__file__).with_name('two-phase-pad.jmk.json')
out.write_text(json.dumps(definition, indent=1) + '\n')
print('wrote', out)
