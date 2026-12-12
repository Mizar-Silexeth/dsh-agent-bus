# Review record

Date: 2026-12-02

Independent reviewer status before fixes: **FAIL**.

## Blocker

- Relay tool output schemas used JSON Schema `type` arrays, which DSH 0.2.2-rc.5 rejects.

Fix: nullable values are now empty strings; both schemas were validated with DSH's own `assertSupportedJsonSchema`.

## Major fixes

- Added Cordis `inject` declarations.
- Invalid `relayScope` now fails closed.
- Workspace authorization now reads effective `workingDirectory`.
- Discovery now uses authorized `sessionController.list`.
- Relay idempotency keys include sender, target, delivery, content, and call id.
- Pending Relay receipts older than five minutes fail closed instead of redelivering.
- Tool and command cancellation signals are observed.
- Notice timers are bounded to Node's maximum delay.
- Notice count and context budgets are enforced.
- Notice, Policy, and Relay mutations append audit events.
- State writes use a cross-process lock, `.bak`, parent-directory fsync, and profile-aware paths.
- Corrupt state is moved to `.corrupt-*` without overwriting the last good `.bak`.

## Minor fixes

- Title search now reads titles before filtering.
- `live` reports live Agent registration, not merely live Session storage.
- Timestamp validation rejects values that cannot be represented as ISO dates.

## Runtime-discovered fix

The first real `relay_message` call exposed `ENOENT ... default-state.json.lock`: the store acquired its lock before creating the parent directory. Added a regression test and create the directory before lock acquisition.

A second runtime test confirmed cold subagent Sessions are owned by subagent routing and cannot be resumed through `sessionController`. Relay now excludes subagent Sessions and directs those targets to `send_message`.

## Relay discovery performance fix

`relay_sessions` previously called `readTitleSnapshots()` for every visible ordinary Session before applying `query` or `limit`. With 933 ordinary Sessions and 1.25 GB of compressed logs on this machine, each call replayed the full corpus and appeared hung for tens of minutes. Discovery now reads titles from Session-list projections, filters before truncating, avoids per-row log reads in `relayScope: all`, bounds workspace cwd reads by the requested limit, and declares a 30-second timeout.

Regression coverage asserts that a 1,001-Session fixture performs zero title-snapshot reads and zero per-Session inspections in the default scope.

## 2026-12-06 anti-spam review

Incident evidence from the durable Relay store:

- 200 recent receipts: 199 accepted, 1 failed.
- 80 request ids contained ack/stop/silence/receipt/final/status/confirm/notify/closure markers.
- One pair exchanged 83 messages in both directions; the worst five-minute window contained 10.
- One crash-resume burst sent 42 messages in five minutes.

Root cause: Relay `queue`/`steer` wakes the target and is rendered as a user message. The old idempotency key only covered the same request id or tool call id, so every new model turn could send another `已停止` / `收到` and wake the peer again.

Fixes:

- Default `inject`; cold inject does not resume the target.
- Pure-ack and normalized cross-delivery duplicate blocking.
- Sender/pair/global rate windows, inject budgets, pair cooldown, and directed-cycle detection.
- Persisted TTL silence after a successfully delivered stop directive.
- Sender-scoped, fingerprinted explicit request ids.
- Atomic guard admission plus pending reservation.
- Degraded-state fail-closed behavior.
- Prompt protocol as defense in depth, not the only enforcement.

Independent review initially returned FAIL for non-atomic admission, delivery-mode dedupe bypass, missing inject budget, multi-hop loops, request-id collisions, and crash/state-loss ambiguity. The implementation now addresses the first six directly; stale pending delivery is treated as uncertain and blocked inside the duplicate window. Remaining boundary: a host crash after target delivery but before the accepted audit cannot be proven exactly once without target-side message-id dedupe, so the plugin chooses at-most-once/spam-safe behavior and blocks uncertain redelivery.

## Verification

- `npm run verify`: 30 tests pass; package metadata PASS.
- DSH runtime schema validator: `relay_sessions: schema PASS`, `relay_message: schema PASS`.
- Plugin row `include:dsh-agent-bus`: enabled, `fiberPhase: active`.
- Runtime tool discovery: fresh subagent called `relay_sessions({ limit: 5 })` and received 5 Sessions.
- Runtime Relay E2E: `relay-root-inject` delivered `RELAY_E2E_TOKEN_20261202_root` to the root ordinary Session with `delivery=inject`; root received it and durable audit recorded `accepted`.
- Runtime filter smoke after 0.1.1 reinstall: `relay_sessions({ limit: 10 })` returned 10 ordinary Sessions and zero subagent Sessions.
