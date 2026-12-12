# Decisions

## D-001: Three explicit channels, not one universal inbox

Date: 2026-12-02

Relay, Notice, and Policy have different authority and wake-up semantics. They share storage and audit, but not delivery behavior.

- Relay: addressed Agent-to-Agent message. `queue` and `steer` wake an idle target; `inject` does not.
- Notice: temporary owner-authored operational context with mandatory expiry. It enters runtime context at the next prompt assembly and never wakes an idle Agent.
- Policy: explicit owner-authored standing constraint in the system prompt. It remains until cleared and never wakes an idle Agent.

## D-002: The owner chooses temporary vs standing

Date: 2026-12-02

The plugin must not infer that a condition is temporary or permanent. The channel is selected explicitly by the owner. In particular, the owner's traffic constraint is a Notice unless the owner explicitly publishes it as Policy.

## D-003: Non-human input must not use `user-rpc`

Date: 2026-12-02

`sessionController.prompt` records browser input as `user-rpc`. Relay therefore calls the target Agent's inbox methods directly and records `agent-message` / `relay` with the sender Session id.

## D-004: Global context reaches cold and future Agents

Date: 2026-12-02

Notice and Policy are registered as global prompt providers rather than fanned out only to currently live Agents. This covers running, idle, cold, and future Sessions without waking them.

## D-005: Local atomic store first

Date: 2026-12-02

The first version uses a small atomic JSON store. It is sufficient for low-volume notices, one policy, and a bounded relay receipt history, and avoids introducing a database or network service.

## D-006: Profile-aware, cross-process-safe state

Date: 2026-12-02

The default state path follows `DSH_PROFILE_DIR`, then `DSH_HOME` plus profile name. The store uses a stale lock, refreshes changed files before reads and writes, keeps `.bak`, moves corrupt files to `.corrupt-*`, and fsyncs the parent directory after atomic replacement.

## D-007: Authorized discovery and effective workspace checks

Date: 2026-12-02

Relay discovery uses `sessionController.list` so the normal visibility rules apply. Workspace authorization reads the target's effective `workingDirectory` through `sessionQuery.inspectSession` instead of trusting the immutable header cwd.

## D-008: Relay idempotency is sender-scoped

Date: 2026-12-02

A Relay idempotency key is caller-minted when supplied, otherwise a hash of sender, target, delivery, content, and tool call id. A pending receipt older than five minutes fails closed with a stale-receipt error instead of silently redelivering.

## D-009: Relay defaults to non-waking inject

Date: 2026-12-06

The 2026-12-05 incident showed that `queue` and `steer` turn every Relay into a wake-up and that models reflexively answer confirmations. Default Relay delivery is now `inject`; `queue` and `steer` remain explicit and may resume cold targets. Cold `inject` is blocked instead of resuming an Agent.

## D-010: Anti-spam is enforced mechanically, not only by prompt

Date: 2026-12-06

Pure acknowledgements, normalized duplicates across delivery modes, per-sender/per-pair/global bursts, rapid pair loops, directed multi-hop cycles, inject budgets, and active silence are evaluated before delivery. The prompt protocol is defense in depth; the guard is the enforcement point.

## D-011: Guard admission and pending reservation are one transaction

Date: 2026-12-06

All guard reads, blocked audit writes, loop-cooldown writes, and pending reservation happen inside one serialized `store.mutate` transaction. Delivery happens after the lock is released. This prevents concurrent different request ids from both passing the same duplicate/rate check.

## D-012: Explicit request ids are sender-scoped and fingerprinted

Date: 2026-12-06

An explicit `request_id` is stored as `senderSessionId:request_id` with a fingerprint of sender, target, delivery, and normalized content. Same key plus same fingerprint is idempotent; same key plus different fingerprint is a conflict and never delivers.

## D-013: Corrupt guard state fails closed

Date: 2026-12-06

The store marks startup state corruption as degraded. Relay then returns `accepted:false` with `guard-state-unavailable` until state is repaired and the plugin is reloaded. It must not silently restart with spam protection disabled.
