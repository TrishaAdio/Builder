# mc-builder-bots

A swarm of Minecraft bots that build schematics on your server. Upload a `.schem`
in Telegram, teleport the bots to a clear field, type `.build` in chat, and they
scan the site, clear what is in the way, set up supply chests, stock them with
`/give`, and build.

Tested against a real Fabric **1.21.4** server with 3 bots.

## Requirements

- Node.js 18 or newer
- A Minecraft Java server, 1.21 to 1.21.11 (Fabric, Paper and vanilla all work,
  the bots only use the vanilla protocol)
- The bots must be **operators**: they use `/give`, `/setblock`, `/fill`, `/tp`
  and `/forceload`

## Setup

```bash
npm install
npm start
```

The first run asks for everything it needs:

- Telegram bot token from [@BotFather](https://t.me/BotFather) (input is hidden)
- Your numeric Telegram id, so nobody else can drive your bots. Leave it blank
  and the first person to send `/start` claims them.
- Server host, port and version
- How many bots, and their name prefix
- Placement mode and whether to use supply chests

Answers are written to `config.json` (mode `600`). Re-run the prompts with
`npm run reconfigure`.

Then op the bots on your server console:

```
op Builder1 Builder2 Builder3
```

### Non-interactive setup

Set environment variables instead and the prompts are skipped:

```
TELEGRAM_BOT_TOKEN, TELEGRAM_ADMINS, MC_HOST, MC_PORT, MC_VERSION,
MC_AUTH, MC_BOT_COUNT, MC_BOT_PREFIX
```

## Using it

**In Telegram**

| Command | Effect |
| --- | --- |
| send a `.schem` file | adds it to the library and selects it |
| `/schems` | list the library |
| `/use <name>` | select a schematic (partial names work) |
| `/del <name>` | delete one |
| `/bots` | who is online, and where |
| `/come <player>` | teleport the bots to a player |
| `/tp <x> <y> <z>` | teleport the bots to coordinates |
| `/build` | build at the lead bot's feet |
| `/build <x> <y> <z>` | build at coordinates |
| `/pause`, `/resume`, `/stop` | control a running build |
| `/status` | progress and settings |
| `/say <message>` | speak in game |

**In Minecraft chat**

`.build` `.build <name>` `.stop` `.pause` `.resume` `.status` `.come` `.use <name>` `.schems` `.where`

The schematic's lowest corner lands on the lead bot's feet and extends towards
+X and +Z, so stand where you want the corner.

## What a build actually does

1. **Validate** every blockstate in the schematic against your server's version,
   reporting anything unknown instead of silently building the wrong thing.
2. **Scan** the footprint plus a margin and headroom, listing real obstructions.
3. **Clear** them, either with `/fill` (default) or by having the bots mine each
   one (`clearMethod: "dig"`).
4. **Build the chest bank** just outside the site, sized to the shopping list.
5. **Stock it** by `/give`-ing each material to a bot which deposits it.
6. **Build** bottom-up, one Y layer at a time. Each layer is split into
   contiguous stripes so bots stay out of each other's way, and every bot
   finishes a layer before the next one starts.
7. **Verify** the result against the file and repair anything that did not land,
   so the finished build always matches the schematic.

## Supported formats

- Sponge `.schem` v1, v2 and v3 (what WorldEdit writes on 1.21)
- Legacy MCEdit `.schematic` (numeric ids, common building blocks only —
  unmapped ids are reported and skipped rather than guessed at)

Litematica `.litematic` is not supported; export to `.schem` first.

## Placement modes

| Mode | Behaviour |
| --- | --- |
| `survival` | **Real survival building.** Bots stay in survival the whole time, take materials out of the chests, stand on the structure and place blocks by hand, consuming them. Never switches to creative. |
| `hybrid` (default) | Bots fly in creative and place real blocks, with a `/setblock` pass correcting any rotation the placement got wrong. Fast and accurate. |
| `command` | Pure `/fill` and `/setblock`, merged into 3D cuboids. By far the fastest; bots still travel so you can watch them work. |

### Survival vs creative

Both are fully supported, and they make a real difference:

| | survival | hybrid (creative) |
| --- | --- | --- |
| gamemode | never leaves survival | creative, for flight |
| materials | taken from chests and **really consumed** | taken from chests, not depleted |
| movement | stands on the build, teleports to solid ground | flies / teleports anywhere |
| 83 block hut | 76 placed by hand, 24s | 81 placed by hand, 14s |

Survival cannot reach everything: a block with no solid ground within reach and
nothing to place against is counted as `unreachable`. By default those finish with
a command (`survivalFallback: "command"`); use `"skip"` to leave them out
instead and keep the build strictly hand-built.

Because a bot only has 36 inventory slots, a `hybrid` build automatically
switches to `command` when the schematic needs more than 30 distinct materials or
more than 5,000 blocks — otherwise it spends its time failing to restock. Choose
`survival` explicitly and that override never applies.

## Configuration

`config.json`, all fields optional:

```jsonc
{
  "build": {
    "placement": "hybrid",     // hybrid | survival | command
    "clearSite": true,
    "clearMethod": "fill",     // fill | dig
    "clearMargin": 1,          // extra blocks cleared around the footprint
    "headroom": 2,             // extra air kept above the build
    "useChests": true,
    "givePerStack": 64,
    "blockDelayMs": 120,       // pause between placements, per bot
    "commandDelayMs": 50,      // gap between commands, per bot
    "reach": 4,
    "placeAttempts": 2,        // reference faces tried before falling back
    "placeTimeoutMs": 1200,
    "flyTimeoutMs": 4000,
    "blockTimeoutMs": 9000,    // hard ceiling per block
    "maxBlocks": 250000,
    "fly": true
  }
}
```

Lower `blockDelayMs` to build faster. Raise `commandDelayMs` if your server
punishes command bursts (vanilla skips its chat spam kick for operators, which is
why the default is low).

## Tests

The repo includes a self-contained test rig.

```bash
# one-off: build a superflat Fabric test server with Builder1-8 pre-opped
bash scripts/setup-testserver.sh 1.21.4

# generate schematics in all three supported formats
node scripts/make-test-schem.js

# Telegram layer against a mock Bot API (no token, no server needed)
node scripts/probe-telegram.js

# full build against the local server, then re-read the world to confirm
bash scripts/run-live-test.sh

# in-game .build command routing
bash scripts/run-probe.sh scripts/probe-chat.js
```

`run-live-test.sh` boots the server, builds, and independently re-reads every
block to check it against the file. Useful knobs:

| variable | meaning |
| --- | --- |
| `MODE` | `survival`, `hybrid` or `command` |
| `BOT_COUNT` | how many bots to use |
| `SCHEM` | which file in `test-schematics/` to build |
| `BUILD_TIMEOUT_MS` | test budget for the build phase |
| `RESET_WORLD=0` | keep the world between runs |

It wipes the world by default, because player inventories and terrain otherwise
leak from one run into the next and quietly invalidate the results.

Measured on a real Fabric 1.21 server with 3 bots:

| schematic | blocks | result | time |
| --- | --- | --- | --- |
| 5x4x5 hut, survival | 83 | 83/83, 76 placed by hand | 24s |
| 28x27x27, 51 materials | 1,326 | 1,326/1,326 | 19s |
| 78x110x67, 166 materials | 30,883 | 30,882/30,883 | 7m 41s |
| 194x77x105, 34 materials | 127,547 | 127,547/127,547 | 11m 58s |

## Layout

```
src/
  index.js            entry point, startup prompts
  setup.js            interactive configuration
  config.js           config load/save/env overrides
  app.js              control layer, schematic library, in-game commands
  logger.js
  schematic/
    parse.js          .schem / .schematic -> palette + block array
    varint.js         Sponge varint packing
    blockstate.js     blockstate string parsing
    items.js          blockstate -> item, placement classification
    legacy.js         MCEdit numeric id table
  mc/
    bot.js            one bot: movement, placement, containers, commands
    swarm.js          all bots, chat command de-duplication
    site.js           bounds, scanning, clearing
    supply.js         chest bank, /give, deposit and withdraw
    builder.js        the build pipeline
    blocks.js         blockstate -> stateId for the server version
  telegram/bot.js     Telegram front end
scripts/              test rig and probes
```

## Troubleshooting

**Bots join but nothing builds.** They are probably not opped. `/give` and
`/setblock` both need permission level 2 or higher.

**"unknown block on this version".** The schematic came from a newer Minecraft
than the server. Those blocks are skipped; the rest still builds.

**Bots connect then immediately disconnect.** Version mismatch, or the server is
in online mode while `auth` is `offline`.

**Nothing happens when I type `.build`.** The bots read normal public chat. If a
plugin rewrites the chat format, the command may not be recognised — use the
Telegram `/build` instead.
