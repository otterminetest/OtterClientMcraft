# OtterClient v1.1.2

Source code for meteor-style ClickGUI for [mcraft.fun](https://mcraft.fun)

The built version is published here: https://greasyfork.org/en/scripts/608365-otterclient

<p align="center">
  <img src="https://greasyfork.s3.us-east-2.amazonaws.com/ajqms1qtbzo8f20xa390u1scqi2b" alt="OtterClient Preview 1" width="49%" />
  <img src="https://greasyfork.s3.us-east-2.amazonaws.com/yy3u8asub5v5bv3itdp9wc8gsg2w" alt="OtterClient Preview 2" width="49%" />
</p>

* **Controls**
  * <kbd>Left-Click</kbd>: toggle module
  * <kbd>Right-Click</kbd>: open module settings
  * <kbd>Drag</kbd> header: move panel or HUD
  * <kbd>Click</kbd> header: collapse panel
  * **Search**: filter by name or keyword
* **Default Binds** (rebindable per module)
  * <kbd>Right Shift</kbd>: ClickGUI
  * <kbd>R</kbd>: KillAura
  * <kbd>G</kbd>: Flight
  * <kbd>N</kbd>: NoFall
  * <kbd>J</kbd>: StorageESP
  * <kbd>B</kbd>: Freecam
  * <kbd>X</kbd>: Scaffold

## Features

### Modules

<details>
<summary><b>Combat</b></summary>

* **KillAura** (<kbd>R</kbd>): auto-attack nearby players; range, CPS, target priority (closest, lowest HP, crosshair), wall check, silent/client rotation, friend ignore list
</details>

<details>
<summary><b>Movement</b></summary>

* **Flight** (<kbd>G</kbd>): 3D survival flight (`b/s`), auto-disables in creative, level-hover anti-kick dip
* **NoClip**: client-side block collision strip, Flight or Physics mode (`b/s`)
* **NoFall** (<kbd>N</kbd>): ground-spoof fall damage cancel, Smart or Always mode
</details>

<details>
<summary><b>Render</b></summary>

* **BlockESP**: color-matched block outlines; comma list, `ores` preset, `*` wildcards (`*_ore`, `*shulker*`), crosshair Add picker
* **ChunkBorders**: vanilla <kbd>F3+G</kbd> `16x16` chunk and section grid
* **Freecam** (<kbd>B</kbd>): detached noclip camera (`b/s`), scroll-wheel speed, frozen body rotation, body box marker, reach interaction
* **Fullbright**: darkness boost; Adaptive (dark-only lift), Gamma, or Brightness multiplier
* **NoWeather**: suppress rain, snow, and thunder rendering
* **PlayerESP**: 3D/2D player boxes, distance, nametags, optional tracers
* **PortalTracker**: per-dimension visited Nether portal memory across reloads, mutes visited portals in `BlockESP`
* **ShulkerPeek**: `9x3` shulker contents tooltip on slot hover, native `mcraft.fun` atlas icons (pre-1.20.5 NBT + 1.20.5+ components)
* **StorageESP** (<kbd>J</kbd>): per-type colored outlines, distance labels, and tracers for chests, trapped/ender chests, barrels, shulkers, furnaces, hoppers, dispensers, brewing stands, pots, spawners, vaults, chest minecarts/boats
* **TunnelESP**: merged corridor boxes for player-dug `1x1` / `1x2` / `2x2` / `3x3` tunnels, highways, and stairs (filters natural caves)
* **Waypoints**: 3D world beacons, auto death markers, `.wp` manager
</details>

<details>
<summary><b>World</b></summary>

* **ChestCleaner**: auto-drop open container items; slot delay, drop order, auto-close, manual trigger
* **Scaffold** (<kbd>X</kbd>): auto-bridge underfoot + full-inventory stack refill
* **TopFill**: cap highest reachable surface columns with held block
* **UiUtils**: packet delay/de-sync, close without packet, save/restore GUI, slot JSON copy, in-inventory chat (<kbd>Enter</kbd> / <kbd>T</kbd> / <kbd>/</kbd>)
* **UnderFill**: fill reachable air underfoot and nearby
* **WindowFix**: native `176x166` canvas GUI for horses, llamas, chest boats, and custom containers + ridden <kbd>E</kbd> mount inventory
* **WorldScanner**: adaptive spiral chunk/base mapper, live 2D minimap, configurable `[X, Z]` origin, worker OPFS/IndexedDB spill, compressed 3D WebGL HTML viewer export
</details>

<details>
<summary><b>Misc</b></summary>

* **CmdCycler**: server command tab-harvester and batch runner (`.<cmd> next` / `.<cmd> all`)
</details>

<details>
<summary><b>HUD</b></summary>

* **ActiveModules**: draggable corner arraylist, live module metadata tags, Rainbow or static theme colors
* **Theme**: color presets, font size, window opacity, watermark toggle, layout reset
</details>

### Chat commands

* `.goto <x> [y] <z>` / `.goto <waypoint>`: non-stop autopilot flight to coordinates or waypoint
* `.tp <x> [y] <z>` / `.tp <waypoint>`: direct position packet teleport
* `.speed <1-100>`: set `Flight` and `.goto` speed (`b/s`)
* `.t <module>` / `.toggle <module>`: toggle module by name or keyword
* `.stop` / `.stopall`: stop `.goto`, `WorldScanner`, or `.all` command loop
* `.help`: command reference toast
* `.wp`
  * `add [name]` / `add <x> [y] <z>`: save waypoint at current spot or coordinates
  * `list`: list saved waypoints
  * `clear`: remove all waypoints
* `.<cmd>` (any server command, e.g. `warp`, `tpa`, `home`)
  * `next [start]` (or `.<cmd>next [start]`): cycle next tab-completed option (for example `.warpnext` to /warp to the next warp location. `.warpprev` also works.
  * `prev` (or `.<cmd>prev`): step back one option
  * `all [delay_s]` (or `.<cmd>all [delay_s]`): batch-run saved options at interval
  * `stop` (or `.<cmd>stop`): stop active `.all` loop
