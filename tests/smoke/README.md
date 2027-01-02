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

- **Isolated test DSH profile home**: set `CONDUCTABLE_TEST_DSH_HOME` to a dedicated isolated test
  home (never your personal `~/.dsh`).
- **Bot / app accounts**:
  - **Telegram**: a **dedicated** test bot (`botToken`, `botId`) added to a dedicated test group
    (`groupChatId`), plus a registered human test user ID (`expectedHumanUserId`, numeric). Do not
    share this bot with another consumer: `getUpdates` advances the bot's update offset and would
    consume updates intended for other listeners.
  - **Discord**: a dedicated test bot (`botToken`, `appId`) with Message Content / Read Message
    History in a dedicated test channel (`channelId`), plus a registered human snowflake
    (`expectedHumanUserId`).
  - **Feishu / Lark**: a dedicated custom app (企业自建应用) with Bot capability (`domain`: `'feishu'`
    or `'lark'`, `appId`, `appSecret`, optional `verificationToken`/`encryptKey`) added to a test
    group (`groupChatId`, `oc_*`), plus a registered human `open_id` (`expectedHumanOpenId`, `ou_*`).

### 2. Provision the mode-`0600` profile credential file

Create `<CONDUCTABLE_TEST_DSH_HOME>/data/profiles/web/conductable-channels/credentials.json` with
mode `0600` (group/world-readable files are refused; bot tokens and app secrets are **never** read
from environment variables or CLI arguments):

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
    "verificationToken": "<verification-token>",
    "encryptKey": "<encrypt-key>",
    "groupChatId": "<oc_...>",
    "expectedHumanOpenId": "<ou_...>"
  }
}
```

```bash
chmod 600 "$CONDUCTABLE_TEST_DSH_HOME/data/profiles/web/conductable-channels/credentials.json"
```

### 3. Run the live smoke

```bash
CONDUCTABLE_TEST_DSH_HOME=/path/to/isolated-test-dsh-home pnpm test:smoke:channels
```

- **Without credentials**: exits `3` (`NOT_VERIFIED`), sets `credentialsPresent: false`, makes zero
  network calls, and writes `NOT_VERIFIED` manifests for both `E04-channels` and `E04-feishu`.
- **With credentials**: posts one challenge prompt to each configured test group, waits up to 120 s
  for the registered human to **reply directly to that prompt message** with the per-run challenge
  token, verifies the canonical sender identity binding (`telegram:*`, `discord:*`, `feishu:*`),
  runs a post-run canary scan across all emitted evidence files, and writes redacted manifests
  under `artifacts/evidence/E04-channels/` and `artifacts/evidence/E04-feishu/`. This connectivity
  smoke records `liveConnectivity` observations and leaves aggregate `E04-channels` / `E04-feishu`
  as `NOT_VERIFIED` (or `FAIL` on any platform/canary error) until full adapter-routed two-human
  acceptance runs.
