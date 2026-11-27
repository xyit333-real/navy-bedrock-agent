# navy

an autonomous minecraft bedrock realm companion bot (v1) built on [bedboo](https://github.com/liteldev/bedboo) and `@bedboo/agent`.

navy joins your minecraft bedrock realm (or local bedrock dedicated server), responds to natural-language chat commands through a cloud llm (gemini, openai, or anthropic) with a built-in local fallback parser, and plays survival autonomously when idle.

## what it does

- connects directly to minecraft bedrock realms via microsoft / xbox live auth (bedrock 1.26.40 – 1.26.60)
- follows chat commands in-game (come here, follow me, go mining, gather wood, sort chests, farm, guard, stop)
- strip mines with supply-chest restocking and automatic ore/gem deposits, auto-lighting dark tunnels with torches
- organizes storage rooms and dump chests by category while respecting chest signs and protecting gear
- plays survival autonomously when idle: gathers resources, crafts tools/armor, hunts and cooks food, fights hostiles, sleeps at night, and recovers gear after death
- protects player-built structures, manicured paths, and custom no-dig zones

## requirements

- node.js 24+ and pnpm
- a microsoft account invited to (and accepted on) your bedrock realm
- an api key for gemini, openai, or anthropic (optional; falls back to local command parsing without one)

## quick start

```sh
git clone https://github.com/xyit333-real/navy-bedrock-agent.git
cd navy-bedrock-agent
corepack enable
pnpm install
cp packages/realm-ai/.env.example packages/realm-ai/.env
```

open `packages/realm-ai/.env` and fill in your llm provider, api key, and optional realm name/id (if left blank, navy picks your first open realm).

start navy:

```sh
pnpm --filter @bedboo/realm-ai start
```

on first run, open the `https://www.microsoft.com/link` url shown in the terminal and sign in with the bot's microsoft account. auth tokens are cached locally in `packages/realm-ai/.auth-cache/`.

## tests

```sh
pnpm --filter @bedboo/realm-ai test
```

## workspace layout

- `packages/realm-ai` — navy's llm brain, chat router, memory, storage sorting, and survival skills
- `packages/agent` — core scripted survival agent skills and navigation
- `packages/bedboo` — mineflayer-compatible minecraft bedrock bot library
- `packages/bedrock-data` — bedrock protocol data overlays

## license & credits

built on [bedboo](https://github.com/liteldev/bedboo) and licensed under lgpl-3.0-only. minecraft is a trademark of mojang synergies ab; this project is not affiliated with mojang or microsoft.
