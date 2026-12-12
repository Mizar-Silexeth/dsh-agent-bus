# State

## Current phase

PASS — v0.2.0 anti-spam guards implemented and locally verified; live HMR/runtime verification pending final acceptance.

## Goal handoff

The session objective is fully achieved. The agent must not call `update_goal` under the active goal-tool policy; the owner should mark the goal complete in the UI to stop automatic continuation rounds.

## Frozen scope

- Host-only DSH bundle.
- Tools: `relay_sessions`, `relay_message`.
- Owner commands: `/notice`, `/policy`, `/agentbus`.
- Notice: mandatory TTL, global, no wake.
- Policy: global, explicit, no wake, persists until cleared.
- Relay: independent Sessions, source `agent-message` / `relay`, inject by default; explicit queue/steer.
- Anti-spam: pure-ack block, cross-delivery duplicate block, sender/pair/global rate windows, pair loop cooldown, directed-cycle block, inject budgets, TTL silence, sender-scoped fingerprinted request ids.
- Persistence: atomic JSON store; guard admission and pending reservation share one transaction; corrupt state fails closed.
- No client UI, HTTP endpoint, or external dependency in v0.2.0.

## Acceptance anchors

- `npm test` exits 0 with 57 Node tests passing.
- `npm run check` exits 0.
- `bash scripts/verify.sh` prints PASS and verifies package/patch/resources.
- DSH 0.2.2-rc.5 `assertSupportedJsonSchema` accepts both Relay tool schemas.
- `relay_sessions` uses Session-list title projections instead of replaying every Session log, filters before truncating, avoids per-row log reads in `relayScope: all`, bounds workspace cwd reads by the requested limit, and declares a 30-second tool timeout.
- Plugin row `include:dsh-agent-bus` is enabled and `fiberPhase: active`.
- Composed profile config contains the `dsh-agent-bus` row.
- Runtime Relay discovery smoke: a fresh subagent saw and called `relay_sessions({ limit: 5 })` successfully and received 5 Sessions.
- Runtime Relay E2E PASS: `relay-root-inject` sent `RELAY_E2E_TOKEN_20261202_root` with `delivery=inject`; the root session received it via Relay, and the durable state file recorded `status=accepted` plus `relay.accepted`.
- Runtime-discovered lock bug fixed: missing state parent directories are created before lock acquisition.
- Relay now excludes subagent Sessions; those remain on `send_message`.
- Negative controls: Notice cannot be published without TTL; Relay rejects self-target; invalid `relayScope` fails closed; aborted operations do not deliver or publish; Policy cannot be cleared by an Agent tool because no such tool exists.

## Review fixes applied

- Replaced unsupported JSON Schema `type` arrays.
- Added Cordis `inject` declarations.
- Made invalid `relayScope` fail closed.
- Switched workspace authorization to effective `workingDirectory`.
- Switched Session discovery to authorized `sessionController.list`.
- Added cross-sender-safe Relay idempotency keys and stale pending handling.
- Added cancellation checks, bounded Notice timers, Notice budgets, audit events, cross-process state locking, profile-aware state paths, parent-directory fsync, and corrupt-state preservation.
- Default Relay delivery is `inject`; cold inject is blocked without `resolveAgent`.
- Pure acknowledgements and normalized duplicates are blocked before delivery and audited.
- Duplicate fingerprints ignore delivery mode and include pending/uncertain rows.
- Per-sender, per-pair, global, and inject-target budgets are enforced.
- Pair loop cooldown and directed multi-hop cycle detection are enforced.
- Stop directives activate persisted reverse-direction silence only after successful delivery.
- Explicit request ids are sender-scoped and fingerprinted; conflicts fail without delivery.
- Guard admission and pending reservation are atomic; concurrent duplicate stress delivers once.
- Corrupt state marks the store degraded and Relay fails closed.
