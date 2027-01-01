# `@conductable/channel-feishu`

Feishu / Lark human channel adapter plugin for conductable (`R06`, `AUTH-02`, `E04-feishu`; ADR-0013 Amendment A, owner decision D315).

## Responsibilities

- **Single adapter for Feishu & Lark**: serves `open.feishu.cn` (`domain: 'feishu'`, default) and `open.larksuite.com` (`domain: 'lark'`) with allowlisted official API origins.
- **Ingress (`IngressVerifierV1`)**: registers a single-use, memory-only `channelIdentity` assertion verifier on `conductableAccessV1`, scoped strictly to canonical `feishu:<appId>:<openId>` endpoint references (`ou_*` only; `oc_*` chat IDs, `om_*` message IDs, and `on_*` union IDs are rejected).
- **Event intake**: defaults to outbound long-connection (`websocket`) mode; optional `http` webhook mode mandates both `Encrypt Key` and `Verification Token`, enforcing encrypted envelopes, constant-time `X-Lark-Signature` checks, `±300s` timestamp freshness, full-window fail-closed nonce replay protection, AES-256-CBC decryption, and constant-time Verification Token validation.
- **Delivery (`EndpointTransportV1`)**: registers `id: 'feishu'` on `conductableMessagingV1`, validating `<appId>:<openId>` on `EndpointAddressV1.accountId` before I/O or reconciliation, managing `tenant_access_token` in memory only, persisting `(delivery_id, endpoint_ref)` correlations and monotonic cursor watermarks in profile-scoped SQLite (`ADR-0005`), and scrubbing all four secrets (`appSecret`, `verificationToken`, `encryptKey`, `tenantAccessToken`) from errors, receipts, forwarded payloads, and SQLite rows.
