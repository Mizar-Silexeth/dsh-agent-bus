# Research

See `docs/PRIOR_ART.md` for external prior art.

DSH anchors:

- `Agent.send/followup/steer/inject`: `docs/subsystems/core.zh.md` in the DSH source checkout.
- `agent-message` source: `packages/subagent/subagent/src/continuation-messages.ts`.
- Dynamic prompt context: `docs/subsystems/system-prompt.zh.md`.
- `sessionController.prompt` source attribution: `packages/api/session-controller/src/index.ts`.
- Session discovery and title reads: `ctx.sessionQuery.listSessions`, `readTitleSnapshots`.
- 2026-12-06 incident evidence: `~/.dsh/agent-bus/default-state.json` retained 200 Relay receipts; 199 accepted, 80 ack/stop/status-like ids, one pair 83 bidirectional messages, worst pair window 10/5m, one crash-resume burst 42/5m.
- Root cause path: `relay_message` → `Agent.followup/steer` → `createRelayMessage` renders `role:'user'` → target model treats it as a conversational turn → new tool call id bypasses old idempotency → peer wakes again.
