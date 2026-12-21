# Keyboard Identification Report

Generated from `app/src/lib/keyboards.json` by `app/scripts/keyboards/report.ts`.

- **Left / Right / Total**: minimum keys pressed in row-by-row, left-to-right order until `matchKnown` narrows to a single settled keyboard (`Total` follows one way of pressing them, not the fewest there can be: keys on the left half until it is settled, then keys on the right half until that is too, after which the setup offers to skip the rest; `-` = one-piece keyboard; `never` = does not uniquely settle on that side alone).
- **Reference controllers**: `rp2040_ce` (Elite-Pi / Helios) for `promicro`/`elite_c`, `rp2040-zero` for `zero`, `pico` for `pico`, `xiao-rp2040` for `xiao`, and native chip pins for on-board MCUs.

| Keyboard                              | Name                 | Socket   |  Left | Right | Total | Keys | % of Keys | Notes                                 |
| ------------------------------------- | -------------------- | -------- | ----: | ----: | ----: | ---: | --------: | ------------------------------------- |
| crkbd/rev1:split_3x5_3                | Corne                | promicro |     4 |     6 |     7 |   36 |     19.4% |                                       |
| crkbd/rev1:split_3x6_3                | Corne                | promicro |     5 |     6 |     8 |   42 |     19.0% |                                       |
| ferris/sweep                          | Ferris sweep         | promicro |    11 |    14 |    25 |   34 |     73.5% |                                       |
| keebio/iris/rev2                      | Iris Rev. 2          | promicro |    19 |    19 |    24 |   56 |     42.9% |                                       |
| keebio/levinson/rev3                  | Levinson Rev. 3      | promicro |     4 |     7 |    11 |   48 |     22.9% |                                       |
| keebio/nyquist/rev2                   | Nyquist Rev. 2       | promicro |     5 |     6 |     8 |   60 |     13.3% |                                       |
| lets_split/rev2                       | Lets Split v2        | promicro |    19 |    19 |    24 |   48 |     50.0% |                                       |
| lily58/rev1                           | Lily58               | promicro |    25 | never |    30 |   58 |     51.7% | right: ties sofle/rev1, sofle/keyhive |
| sofle/rev1                            | Sofle                | promicro |    25 | never |    30 |   60 |     50.0% | right: ties sofle/keyhive             |
| sofle/keyhive                         | Sofle                | elite_c  |    25 | never |    30 |   60 |     50.0% | right: ties sofle/rev1                |
| splitkb/aurora/corne/rev1             | Aurora Corne rev1    | elite_c  |     5 |     1 |     6 |   42 |     14.3% |                                       |
| splitkb/aurora/lily58/rev1            | Aurora Lily58 rev1   | elite_c  |     3 |     6 |     9 |   58 |     15.5% |                                       |
| splitkb/aurora/sofle_v2/rev1          | Aurora Sofle v2 rev1 | elite_c  |    13 |    13 |    26 |   60 |     43.3% |                                       |
| splitkb/aurora/sweep/rev1             | Aurora Sweep rev1    | elite_c  |     5 |     6 |    11 |   34 |     32.4% |                                       |
| splitkb/kyria/rev3                    | Kyria rev3           | elite_c  |     5 |     6 |    11 |   50 |     22.0% |                                       |
| silakka54                             | silakka54            | zero     |     1 |     1 |     2 |   54 |      3.7% |                                       |
| cheapino                              | Cheapino             | zero     |     1 |     - |     1 |   36 |      2.8% |                                       |
| cheapino2                             | Cheapino v2          | zero     |     1 |     - |     1 |   36 |      2.8% |                                       |
| beekeeb/piantor:split_3x6_3           | piantor              | pico     | never |     6 |    22 |   42 |     52.4% | left: ties piantoruv44                |
| beekeeb/piantor:split_3x5_3           | piantor              | pico     |     2 |     6 |     3 |   36 |      8.3% |                                       |
| janus                                 | Janus                | xiao     |     1 |     1 |     2 |   34 |      5.9% |                                       |
| cannonkeys/bastiontkl                 | BastionTKL           | rp2040   |     1 |     - |     1 |   87 |      1.1% |                                       |
| crkbd/rev4_1/standard:split_3x5_3     | Corne v4             | rp2040   |     6 |     6 |     7 |   36 |     19.4% |                                       |
| crkbd/rev4_1/standard:split_3x6_3     | Corne v4             | rp2040   |     7 |     6 |     8 |   42 |     19.0% |                                       |
| crkbd/rev4_1/standard:split_3x5_3_ex2 | Corne v4             | rp2040   |     6 |     7 |     7 |   40 |     17.5% |                                       |
| crkbd/rev4_1/standard:split_3x6_3_ex2 | Corne v4             | rp2040   |     7 |     7 |     8 |   46 |     17.4% |                                       |
| keebio/iris/rev8                      | Iris Rev. 8          | rp2040   |     1 |     1 |     2 |   56 |      3.6% |                                       |
| keebio/nyquist/rev5:ortho_5x12        | Nyquist Rev. 5       | rp2040   |    25 |    25 |    26 |   60 |     43.3% |                                       |
| keebio/nyquist/rev5:ortho_4x12        | Nyquist Rev. 5       | rp2040   | never | never | never |   48 |     never | ties keebio/nyquist/rev5:ortho_5x12   |
| moergo/glove80                        | Glove80              | nrf52840 |     1 |     1 |     2 |   80 |      2.5% |                                       |
| a_dux                                 | Architeuthis dux     | promicro |     7 |     9 |    16 |   34 |     47.1% |                                       |
| piantoruv44                           | PIANTORUV44          | pico     |    22 |     3 |    23 |   44 |     52.3% |                                       |
| sofle_pico                            | Sofle Pico           | pico     |     1 |     1 |     2 |   60 |      3.3% |                                       |
| 1upkeyboards/pi60:60_ansi             | pi60                 | rp2040   |    28 |     - |    28 |   61 |     45.9% |                                       |
| 1upkeyboards/pi60:60_hhkb             | pi60                 | rp2040   |    15 |     - |    15 |   60 |     25.0% |                                       |
| 1upkeyboards/pi60:60_iso              | pi60                 | rp2040   |    28 |     - |    28 |   62 |     45.2% |                                       |
| alko/cantordeon                       | Cantordeon           | rp2040   |     4 |     7 |     5 |   44 |     11.4% |                                       |
| boardsource/unicorne                  | Unicorne             | rp2040   |     1 |     1 |     2 |   42 |      4.8% |                                       |
| cbkbd/acai                            | Acai                 | rp2040   |     1 |     - |     1 |   40 |      2.5% |                                       |
| controllerworks/mini36                | mini36               | rp2040   |     1 |     6 |     2 |   36 |      5.6% |                                       |
| controllerworks/mini42                | mini42               | rp2040   |     3 |     6 |     4 |   42 |      9.5% |                                       |
| dztech/tofu/jr/v1                     | TOFU_JR              | rp2040   |     1 |     - |     1 |   68 |      1.5% |                                       |
| hlb/hyperbolas/hyp_s:tkl_ansi         | hyperbolas           | rp2040   |    47 |     - |    47 |   87 |     54.0% |                                       |
| hlb/hyperbolas/hyp_s:tkl_iso          | hyperbolas           | rp2040   |    47 |     - |    47 |   88 |     53.4% |                                       |
| keebart/sofle_choc_pro                | sofle_choc_pro       | rp2040   |     1 |     1 |     2 |   60 |      3.3% |                                       |
| keycapsss/3w6_2040                    | 3w6_2040             | rp2040   |     1 |     1 |     2 |   36 |      5.6% |                                       |
| kiserdesigns/madeline                 | Madeline             | rp2040   |     1 |     - |     1 |   36 |      2.8% |                                       |
| sawnsprojects/re65                    | RE65                 | rp2040   |     1 |     - |     1 |   67 |      1.5% |                                       |
| takayoshiotake/harmony_42             | Harmony 42           | rp2040   |     1 |     - |     1 |   42 |      2.4% |                                       |
| cannonkeys/bastion60:60_ansi          | Bastion60            | rp2040   |    28 |     - |    28 |   61 |     45.9% |                                       |
| cannonkeys/bastion60:60_hhkb          | Bastion60            | rp2040   |    15 |     - |    15 |   60 |     25.0% |                                       |
| cannonkeys/bastion60:60_iso           | Bastion60            | rp2040   |    28 |     - |    28 |   62 |     45.2% |                                       |
| dztech/tofu60:60_ansi                 | TOFU60               | rp2040   |    28 |     - |    28 |   61 |     45.9% |                                       |
| dztech/tofu60:60_hhkb                 | TOFU60               | rp2040   |    15 |     - |    15 |   60 |     25.0% |                                       |
| dztech/tofu60:60_iso                  | TOFU60               | rp2040   |    28 |     - |    28 |   62 |     45.2% |                                       |

Summary: 54/55 keyboards uniquely identified in wizard order (avg 24.6% of keys, max 47 keys).
