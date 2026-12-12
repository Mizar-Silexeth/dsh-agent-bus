# Prior art: Relay / Notice / Policy agent bus

Date: 2026-12-02

## Requirement words

- agent-to-agent message bus
- cross-session relay
- broadcast notification
- temporary notice with expiry
- persistent operator policy
- inbox queue vs steer vs inject
- audit receipt

## Candidates

### 1. `kriszmac4/hermes-multi-agent-system`

- repo: https://github.com/kriszmac4/hermes-multi-agent-system
- license: no LICENSE found at repository root (`main/LICENSE` and `master/LICENSE` both 404) → unusable for code
- maintenance: Atom feed updated 2026-06-08
- size: GitHub API returned 403 in this environment; star count unverified
- borrowable design: `agent_message_bus/__init__.py` has explicit message status (`pending → delivered → read → done/failed`), priority, timestamps, and history cleanup
- risks: no license; Python/SQLite/Telegram/Discord-specific; status model is task-oriented rather than DSH inbox-oriented
- decision: **reject for code**, keep only the audit/status idea

### 2. `yakub268/claude-multi-agent-bridge`

- repo: https://github.com/yakub268/claude-multi-agent-bridge
- license: MIT (`master/LICENSE`)
- maintenance: Atom feed updated 2026-02-25
- size: GitHub API returned 403 in this environment; star count unverified
- borrowable design: `server.py` implements addressed send, `all` broadcast, append-only SQLite history, per-client queues, replay since a sequence, and separate transport from persistence
- risks: Flask/SSE/browser-extension stack; no DSH session identity, no role/source semantics, no queue/steer/inject distinction
- decision: **adapt the separation of transport, persistence, and audit**, not the implementation

### 3. `19839001234/multi-agent-system`

- repo: https://github.com/19839001234/multi-agent-system
- license: MIT (README and repository license declaration)
- maintenance: Atom feed updated 2026-09-30
- size: small Python project; GitHub API returned 403 in this environment
- borrowable design: `src/communication/bus.py` has a minimal `send/subscribe/unsubscribe/history` shape
- risks: in-memory subscriber queues only; no durable receipt, expiry, authorization, or DSH integration
- decision: **reimplement**, because the DSH Agent inbox already provides stronger delivery semantics

## Decision

Reimplement a narrow DSH-native bus:

- Relay uses DSH `Agent.followup / steer / inject` and the existing `agent-message` + `relay` source vocabulary.
- Notice is a temporary, expiring runtime-context contribution and never wakes an idle Agent.
- Policy is an explicitly published dynamic system-prompt section and never wakes an idle Agent.
- A small atomic JSON store keeps notices, policy, and relay receipts across restarts.
- No HTTP server, SSE, browser extension, external database, or new agent runtime is introduced.

## Anti-spam guard prior art

Date: 2026-12-06

Requirement words: `idempotency key`, `content fingerprint deduplication`, `sliding window rate limit`, `circuit breaker`, `acknowledgement loop suppression`, `pending outbox reservation`.

Candidates inspected:

1. Local `dsh-session-navigation-host/src/attention.js` — deduplicates attention events by a stable key inside a 5-second window and lets a later epoch reuse the same message. Borrowable design: time-bounded dedupe with an explicit epoch boundary. Decision: **adapt** the window boundary, not the attention-specific payload.
2. Local `free-gateway-suite/packages/gateway/src/index.js` — enforces RPM limits before dispatch and returns structured rate-limit errors. Borrowable design: reject before side effects, with a stable machine-readable reason. Decision: **adapt** the pre-dispatch gate; no gateway dependency.
3. Local `dsh-connect-doubao-plus-pi-ai-1.3/src/doubao-upstream.ts` — uses cooldown/circuit-breaker state after repeated upstream failures. Borrowable design: cooldown belongs to the failing route/pair, not to every caller. Decision: **adapt** pair-scoped cooldown; no provider-specific code.
4. Standard atomic outbox/idempotent-consumer pattern — persist a pending reservation before side effects, then persist completion; consumers dedupe by message id. Decision: **reimplement** the narrow reservation half inside the existing JSON store because DSH Relay has exactly one host-side dispatch point and no external broker.

Decision: reimplement a small deterministic guard module with no new dependency. It combines normalized content fingerprints, sender/target/global windows, pair and directed-cycle detection, TTL silence, and atomic pending reservation. The existing Relay receipt log remains the audit surface.

Rejected for code: introducing a general workflow engine, external database, or new network service for a single-host tool would add more failure modes than it removes.

## Rejected alternatives

- Do not use `sessionController.prompt`: it records `user-rpc`, which would misattribute non-human input as the owner.
- Do not use `@session` references: they are read-only snapshots, not message delivery.
- Do not route Notice through `followup` or `steer`: that wakes or steers Agents and defeats the temporary-notice semantics.
- Do not let Agents publish Policy: only owner-authored slash commands may create or clear it.
