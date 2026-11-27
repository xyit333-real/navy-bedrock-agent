# @bedboo/realm-ai

Autonomous Cloud-LLM Minecraft Bedrock Realm companion built on `bedboo` + `@bedboo/agent`.

## What it does
- **Connects directly to your Minecraft Bedrock Realm** using Microsoft/Xbox Live auth (`prismarine-realms` + cached token in `.auth-cache/`), or optionally to a `Be.D.D.` real client (`TRANSPORT=bedd`) or local BDS (`HOST=127.0.0.1`).
- **Plays survival autonomously when idle**: checks in on join before starting autonomous tasks, gathers wood, crafts full iron gear & utility tools (pickaxe, sword, axe, shovel, hoe, shield, armor), mines coal/iron/diamonds, places torches in dark areas (`AUTO_LIGHT`), files dump-chest drops (`AUTO_SORT_DUMP`), hunts & cooks food, fights off hostiles, sleeps at night, and recovers its dropped items after death.
- **Follows natural-language commands in Realm chat**: immediately interrupts whatever idle task it's doing when addressed (e.g. `BedbooAI come here`, `BedbooAI follow me`, `BedbooAI mine 10 iron`, `BedbooAI sort the chests in here`, `BedbooAI flatten this area`, `BedbooAI breed the cows`, `BedbooAI light up this cave`, `BedbooAI build a house`, `BedbooAI stop`).
- **Hybrid Quartermaster storage management**: sorts disorganized chest rooms using an 11-category taxonomy + `Blocks`/`Items` super-bucketing, respects read-only signs unless authorized, deduplicates Bedrock double chests, and files copper/dump chest items into categorized storage.
- **Supports Gemini, OpenAI, or Claude** (with a built-in fallback command parser + survival planner if `LLM_API_KEY` is blank).

## Setup

1. Copy `.env.example` to `.env`:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Edit `.env`:
   - Set `LLM_PROVIDER` (`gemini`, `openai`, or `anthropic`) and `LLM_API_KEY`.
   - Optionally set `REALM_NAME` (or `REALM_ID` / `REALM_INVITE`). If left blank, it lists your Realms and picks the first open one.
   - Make sure the bot's Microsoft account has been **invited to and accepted** the Realm invite, and `BEDROCK_VERSION` matches your Realm's Bedrock protocol family (`1.26.60` by default).
3. Start the bot from `packages/realm-ai` (or the repo root):
   ```powershell
   pnpm --filter @bedboo/realm-ai start
   ```
4. On first run, open the `https://www.microsoft.com/link` URL printed in the terminal and sign in with your **bot's** Microsoft account. The token is cached in `.auth-cache/` for future runs.

## Notes
- If your Bedrock Realm pushes an update or exhibits packet/movement quirks in headless mode, set `TRANSPORT=bedd` in `.env` and launch a background client with [Be.D.D.](https://github.com/LiteLDev/BeDD) so `bedboo` drives a real Bedrock client instead.
