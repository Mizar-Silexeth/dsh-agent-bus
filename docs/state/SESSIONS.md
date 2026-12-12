# Sessions

## 2026-12-02

- Owner corrected the initial design: traffic shortage is a short-term temporary condition, not a standing Policy. The owner explicitly approved implementing Relay / Notice / Policy.
- Inspected DSH 0.2.2-rc.5 runtime contracts and source.
- Completed prior-art pass; see `docs/PRIOR_ART.md`.
- Implementation started in this workspace.
- Independent review found one schema blocker and multiple major lifecycle, authorization, cancellation, timer, and persistence issues.
- Applied review fixes; 26 tests pass, `npm run verify` passes, and DSH's own JSON Schema validator accepts both Relay tools.
- Installed `@local/dsh-agent-bus` 0.1.0 into the web profile. Plugin Manager first reported restart-required, but the live loader now shows `include:dsh-agent-bus` enabled and active.
- Runtime smoke PASS: fresh subagent `agent-bus-runtime-smoke` called `relay_sessions({ limit: 5 })` and received 5 Sessions.
- Runtime E2E PASS: `relay-root-inject` delivered `RELAY_E2E_TOKEN_20261202_root` to the root ordinary Session with `delivery=inject`; root received it and durable audit shows accepted.
- Runtime E2E exposed and fixed missing-parent lock creation; added regression coverage.
- Runtime E2E confirmed cold subagent Sessions belong to subagent routing; Relay now excludes them and reports use of `send_message`.
- Fixed `relay_sessions` full-corpus history replay: titles now come from Session-list projections, metadata filtering precedes truncation, default-scope discovery performs no per-Session log reads, workspace cwd reads stop at the requested limit, and the tool has a 30-second timeout. `npm run verify` passes 30 tests.
- Production Notice/Policy command E2E PASS: Notice published and expired after 5 seconds; Policy published and later cleared; final state has no active Notice/Policy and no test token. See `docs/NOTICE_POLICY_E2E.md`.
- Published clean public package `dsh-agent-bus` v0.1.1 to https://github.com/Mizar-Silexeth/dsh-agent-bus with BSD-3-Clause license and Release asset `dsh-agent-bus-0.1.1.tgz`. Release SHA-256 verified: `74285fd8500fc45b6804b771521ddee4a914dadcbb75902d6d7d504ccb94c9d9`.
- Runtime smoke PASS: fresh subagent `relay-sessions-smoke` called `relay_sessions({ limit: 10 })` once, received 10 ordinary Sessions, observed no `origin="subagent"` rows, and reported no hang or retry.

## 2026-12-06

- Owner reported that many Sessions habitually send large amounts of junk Relay messages to other Sessions and required the behavior to be eliminated.
- Durable evidence confirmed an acknowledgement loop: one pair exchanged 83 messages, with 10 in the worst five-minute window; 80 of 200 recent request ids were ack/stop/status-like.
- Root cause traced to wake-up delivery plus user-message rendering and request-id-only idempotency.
- Added v0.2.0 mechanical guards, default inject, cold-inject block, cross-delivery dedupe, rate/inject budgets, pair and cycle cooldowns, persisted silence, sender-scoped request fingerprints, atomic reservation, and degraded-state fail-closed behavior.
- Independent review FAIL findings were addressed; remaining crash window is documented as uncertain-redelivery blocked rather than silently double-sent.
- Local test suite expanded from 30 to 57 tests; final runtime/HMR acceptance is recorded after verification.
