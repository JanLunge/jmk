# Keyboard Identification Report

Generated from `app/src/lib/keyboards.json` by `app/scripts/keyboard-report.ts`.

- **Left / Right / Total**: minimum keys pressed in row-by-row, left-to-right order until `matchKnown` narrows to a single settled keyboard (`Total` presses left half then right half; `-` = one-piece keyboard; `never` = does not uniquely settle on that side alone).
- **Reference controllers**: `rp2040_ce` (Elite-Pi / Helios) for `promicro`/`elite_c`, `rp2040-zero` for `zero`, `pico` for `pico`, `xiao-rp2040` for `xiao`, and native chip pins for on-board MCUs.

| Keyboard                              | Name                 | Socket   |  Left | Right | Total | Keys | % of Keys | Notes                                 |
| ------------------------------------- | -------------------- | -------- | ----: | ----: | ----: | ---: | --------: | ------------------------------------- |
| crkbd/rev1:split_3x5_3                | Corne                | promicro |     4 |     6 |     4 |   36 |     11.1% |                                       |
| crkbd/rev1:split_3x6_3                | Corne                | promicro |     5 |     6 |     5 |   42 |     11.9% |                                       |
| ferris/sweep                          | Ferris sweep         | promicro |    11 |    14 |    11 |   34 |     32.4% |                                       |
| keebio/iris/rev2                      | Iris Rev. 2          | promicro |    19 |    19 |    19 |   56 |     33.9% |                                       |
| keebio/levinson/rev3                  | Levinson Rev. 3      | promicro |     4 |     7 |     4 |   48 |      8.3% |                                       |
| keebio/nyquist/rev2                   | Nyquist Rev. 2       | promicro |     5 |     6 |     5 |   60 |      8.3% |                                       |
| lets_split/rev2                       | Lets Split v2        | promicro |    19 |    19 |    19 |   48 |     39.6% |                                       |
| lily58/rev1                           | Lily58               | promicro |    25 | never |    25 |   58 |     43.1% | right: ties sofle/rev1, sofle/keyhive |
| sofle/rev1                            | Sofle                | promicro |    25 | never |    25 |   60 |     41.7% | right: ties sofle/keyhive             |
| sofle/keyhive                         | Sofle                | elite_c  |    25 | never |    25 |   60 |     41.7% | right: ties sofle/rev1                |
| splitkb/aurora/corne/rev1             | Aurora Corne rev1    | elite_c  |     5 | never |     5 |   42 |     11.9% | right: controller/side unsettled      |
| splitkb/aurora/lily58/rev1            | Aurora Lily58 rev1   | elite_c  |     3 | never |     3 |   58 |      5.2% | right: controller/side unsettled      |
| splitkb/aurora/sofle_v2/rev1          | Aurora Sofle v2 rev1 | elite_c  |    13 |    13 |    13 |   60 |     21.7% |                                       |
| splitkb/aurora/sweep/rev1             | Aurora Sweep rev1    | elite_c  |     5 |     6 |     5 |   34 |     14.7% |                                       |
| splitkb/kyria/rev3                    | Kyria rev3           | elite_c  |     5 |     6 |     5 |   50 |     10.0% |                                       |
| silakka54                             | silakka54            | zero     |     1 |     1 |     1 |   54 |      1.9% |                                       |
| cheapino                              | Cheapino             | zero     |     1 |     - |     1 |   36 |      2.8% |                                       |
| cheapino2                             | Cheapino v2          | zero     |     1 |     - |     1 |   36 |      2.8% |                                       |
| beekeeb/piantor:split_3x6_3           | piantor              | pico     |     1 |     6 |     1 |   42 |      2.4% |                                       |
| beekeeb/piantor:split_3x5_3           | piantor              | pico     |     1 |     6 |     1 |   36 |      2.8% |                                       |
| janus                                 | Janus                | xiao     |     1 |     1 |     1 |   34 |      2.9% |                                       |
| cannonkeys/bastiontkl                 | BastionTKL           | rp2040   |     1 |     - |     1 |   87 |      1.1% |                                       |
| crkbd/rev4_1/standard:split_3x5_3     | Corne v4             | rp2040   |     6 |     6 |     6 |   36 |     16.7% |                                       |
| crkbd/rev4_1/standard:split_3x6_3     | Corne v4             | rp2040   |     7 |     6 |     7 |   42 |     16.7% |                                       |
| crkbd/rev4_1/standard:split_3x5_3_ex2 | Corne v4             | rp2040   |     6 |     7 |     6 |   40 |     15.0% |                                       |
| crkbd/rev4_1/standard:split_3x6_3_ex2 | Corne v4             | rp2040   |     7 |     7 |     7 |   46 |     15.2% |                                       |
| keebio/iris/rev8                      | Iris Rev. 8          | rp2040   |     1 |     1 |     1 |   56 |      1.8% |                                       |
| keebio/nyquist/rev5:ortho_5x12        | Nyquist Rev. 5       | rp2040   |    25 |    25 |    25 |   60 |     41.7% |                                       |
| keebio/nyquist/rev5:ortho_4x12        | Nyquist Rev. 5       | rp2040   | never | never | never |   48 |     never | ties keebio/nyquist/rev5:ortho_5x12   |
| glove80                               | Glove80              | nrf52840 |     1 |     1 |     1 |   80 |      1.3% |                                       |

Summary: 29/30 keyboards uniquely identified in wizard order (avg 15.9% of keys, max 25 keys).
