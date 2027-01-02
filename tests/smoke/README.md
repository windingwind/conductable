# Real smoke drivers

`pnpm test:smoke:<target>` runs `scripts/smoke.mjs <target>`, which loads `tests/smoke/<target>.mjs` and
writes `artifacts/evidence/<test>/<run>/manifest.json`. A missing driver records `NOT_VERIFIED`.

| Target | Test | Owner | Driver |
| --- | --- | --- | --- |
| `dsh` | PROV-01 | L4 | `tests/smoke/dsh.mjs` |
| `codex` | PROV-02 | L2 | `tests/smoke/codex.mjs` |
| `claude` | PROV-03 | L3 | `tests/smoke/claude.mjs` |
| `channels` | E04-channels, E04-feishu | L7 | `tests/smoke/channels.mjs` |

## Driver contract

```js
export const requirement = 'R01'
export const test = 'PROV-02'
/** @returns {Promise<{ status, expected, actual, versions?, environment?, trace?, sideEffects?, notes? }>} */
export async function run() { /* real host/provider run */ }
```

- Real only: drive the pinned DSH CLI / real provider in an isolated `DSH_HOME` under `artifacts/tmp/`
  (`tests/integration/support/`), never `~/.dsh`. A fake run is not a smoke result.
- `PASS` requires both `expected` and `actual`; record pinned versions in `versions` and redacted
  trace paths in `trace`.
- Unavailable credentials or host → return `BLOCKED` or `NOT_VERIFIED` with the reason in `notes`.
- Thrown errors become `FAIL` with only the error class and message recorded, so keep secrets and raw
  provider output out of error messages.

## Operator steps: `E04-channels` (Telegram, Discord) and `E04-feishu` (Feishu / Lark)

`pnpm test:smoke:channels` runs `tests/smoke/channels.mjs` and emits redacted manifests for both
`artifacts/evidence/E04-channels/<runId>/` and `artifacts/evidence/E04-feishu/<runId>/`.

### 1. Prerequisites

- **Isolated test DSH profile home**: pass `--dsh-home <path>` or set `CONDUCTABLE_TEST_DSH_HOME` to
  a dedicated isolated test home (neither the setup CLI nor the smoke runner falls back to `~/.dsh`).
- **Bot / app accounts**:
  - **Telegram**: a **dedicated** test bot (`botToken`, `botId`) with Group Privacy disabled
    (`/setprivacy` → Disable in BotFather; no group admin rights required) added to a dedicated test
    group (`groupChatId`), plus a registered human test user ID (`expectedHumanUserId`, numeric). Do
    not share this bot with another consumer: `getUpdates` advances the bot's update offset and would
    consume updates intended for other listeners.
  - **Discord**: a dedicated test bot (`botToken`, `appId`) with the `MESSAGE_CONTENT` privileged
    intent enabled and permissions **View Channels**, **Send Messages**, and **Read Message History**
    in a dedicated test channel (`channelId`), plus a registered human snowflake
    (`expectedHumanUserId`).
  - **Feishu / Lark**: a dedicated custom app (企业自建应用) with Bot capability (`domain`: `'feishu'`
    or `'lark'`, `appId`, `appSecret`) using **long-connection (WebSocket)** event delivery for
    `im.message.receive_v1` and only the minimal ADR-0013 §A.2 scopes (`im:message:send_as_bot`,
    `im:message.group_at_msg:readonly`, `im:message.p2p_msg:readonly`, `im:chat:readonly`; no
    chat-history read scope is required), added to a test group (`groupChatId`, `oc_*`), plus a
    registered human `open_id` (`expectedHumanOpenId`, `ou_*`).

### 2. Provision the mode-`0600` profile credential file

Use the interactive owner-run setup CLI from a real TTY (secrets are read with echo off and never
accepted from argv, env, or piped stdin; `--dsh-home <path>` or `CONDUCTABLE_TEST_DSH_HOME` is
required):

```bash
node tests/smoke/channel-credentials.mjs telegram --dsh-home "$CONDUCTABLE_TEST_DSH_HOME" --profile web
node tests/smoke/channel-credentials.mjs discord  --dsh-home "$CONDUCTABLE_TEST_DSH_HOME" --profile web
node tests/smoke/channel-credentials.mjs feishu   --dsh-home "$CONDUCTABLE_TEST_DSH_HOME" --profile web

# Verify which sections are complete without printing any values or secrets:
node tests/smoke/channel-credentials.mjs --check --dsh-home "$CONDUCTABLE_TEST_DSH_HOME" --profile web
```

Each invocation validates the credentials against the platform (`getMe`/`getUpdates` for Telegram,
`GET /users/@me` + `appId` match for Discord, `tenant_access_token` for Feishu) and atomically
merges only the chosen section into
`<dshHome>/data/profiles/<profile>/conductable-channels/credentials.json` (directory `0700`, file
`0600`).

The stored JSON schema (for reference; prefer the interactive CLI above):

```json
{
  "telegram": {
    "botToken": "<telegram-bot-token>",
    "botId": "<bot-id>",
    "groupChatId": "<numeric-group-chat-id>",
    "expectedHumanUserId": "<numeric-human-user-id>"
  },
  "discord": {
    "botToken": "<discord-bot-token>",
    "appId": "<discord-app-snowflake>",
    "channelId": "<discord-channel-snowflake>",
    "expectedHumanUserId": "<discord-user-snowflake>"
  },
  "feishu": {
    "domain": "feishu",
    "appId": "<cli_...>",
    "appSecret": "<app-secret>",
    "groupChatId": "<oc_...>",
    "expectedHumanOpenId": "<ou_...>"
  }
}
```

### 3. Run the live smoke

```bash
CONDUCTABLE_TEST_DSH_HOME=/path/to/isolated-test-dsh-home pnpm test:smoke:channels
```

- **Without credentials**: exits `3` (`NOT_VERIFIED`), sets `credentialsPresent: false`, makes zero
  network calls, and writes `NOT_VERIFIED` manifests for both `E04-channels` and `E04-feishu`.
- **With credentials**: posts one challenge prompt to each configured test group and waits up to
  120 s for the registered human to reply directly to that prompt message with the per-run challenge
  token:
  - **Telegram / Discord**: direct reply to the prompt message containing the challenge token.
  - **Feishu / Lark**: direct reply to the prompt message **that also `@`-mentions the bot** with
    the challenge token (received over the long-connection WebSocket `im.message.receive_v1` event;
    plain replies without `@`-mentioning the bot are not delivered under `group_at_msg:readonly`
    and will time out).
- Verifies the canonical sender identity binding (`telegram:*`, `discord:*`, `feishu:*`), runs a
  post-run canary scan across all emitted evidence files, and writes redacted manifests under
  `artifacts/evidence/E04-channels/` and `artifacts/evidence/E04-feishu/`. This connectivity smoke
  records `liveConnectivity` observations and leaves aggregate `E04-channels` / `E04-feishu` as
  `NOT_VERIFIED` (or `FAIL` on any platform/canary error) until full adapter-routed two-human
  acceptance runs.
