# Agent bus

Relay / Notice / Policy for DeepSeek Harness.

## What it does

- **Relay**: one Agent sends an addressed message to another independent ordinary Session. Subagent-tree messaging continues to use `send_message`. Relay defaults to non-waking `inject` and applies anti-spam guards before delivery.
- **Notice**: the owner publishes temporary global context with a mandatory TTL. It does not wake idle Agents.
- **Policy**: the owner explicitly publishes a standing global constraint. It does not wake idle Agents and remains until cleared.

The plugin never decides whether a condition is temporary or permanent. The owner chooses the channel.

## Owner commands

```text
/notice 30m 主人的流量不足，避免非必要下载和大文件获取；不要改变当前任务目标，保障质量。
/notice list
/notice clear <notice-id>
/notice clear all

/policy 只使用本地缓存，除非任务主线确需联网。
/policy list
/policy clear

/agentbus status
/agentbus help
```

`/notice` requires an explicit duration: `30s`, `15m`, `2h`, or `7d` (maximum 30 days).

## Agent tools

- `relay_sessions`: list candidate target Sessions with ids, titles, working directories, and live state.
- `relay_message`: send to an exact Session id.
- `relay_ack`: record a structured acknowledgement/decision without waking or resuming the target.

`relay_message` delivery modes:

- `inject` (default): context for a live target's next step; does not wake or resume the target.
- `queue`: ordinary follow-up turn; wakes an idle target and may resume a cold target.
- `steer`: nearest-step steering; wakes an idle target and may resume a cold target.

Relay messages carry `agent-message` / `relay` source metadata and the sender Session id.

## Anti-spam guards

Relay is not a chat channel. The plugin mechanically enforces these rules before delivery:

- Pure acknowledgements such as `收到`, `OK`, and `已停止` are blocked and audited; use `relay_ack` for structured acknowledgements or decisions.
- The same normalized content from one sender to one target is blocked inside `duplicateWindowMs`, even if the model changes `request_id`, tool call id, punctuation, or delivery mode.
- Per-sender, per-pair, and global sliding-window limits stop burst traffic while preserving normal multi-target recovery fan-out.
- Rapid alternating pair traffic enters a short cooldown; repeated directed multi-hop cycles are blocked without rejecting the first fan-in result.
- A delivered stop/silence directive mutes the reverse direction for `silenceMs` and has its own emergency budget.
- `inject` has per-target count and character budgets; cold targets are not resumed for `inject`.
- Explicit `request_id` values are sender-scoped and reject payload conflicts.
- Guard admission and pending reservation commit atomically; pending reservations consume budgets; corrupt or disappeared state fails closed.

Blocked calls return `accepted:false` with a stable `reason` and write a `relay.blocked` audit event. They do not wake the target.

## Storage

Default state file: `$DSH_PROFILE_DIR/agent-bus-state.json` when the profile directory is available; otherwise `$DSH_HOME/agent-bus/<profile>-state.json` (falling back to `~/.dsh/agent-bus/<profile>-state.json`).

Writes are atomic, serialized with a cross-process lock, and keep a `.bak` before replacement. Corrupt state is moved to a `.corrupt-*` file before the plugin starts clean.

## Configuration

```yaml
enabled: true
relayScope: all          # all | workspace
maxNoticeChars: 4000
maxPolicyChars: 8000
maxRelayChars: 16000
maxSessions: 50
maxRelays: 200
defaultDelivery: inject
maxRelaysPerWindow: 80
maxPairRelaysPerWindow: 30
maxGlobalRelaysPerWindow: 600
maxInjectsPerTargetWindow: 32
maxInjectCharsPerTargetWindow: 128000
injectWindowMs: 300000
relayWindowMs: 300000
duplicateWindowMs: 600000
loopThreshold: 20
loopWindowMs: 600000
loopCooldownMs: 120000
maxCycleHops: 4
cycleRepeatThreshold: 2
maxSilencesPerWindow: 3
maxPairSilencesPerWindow: 2
maxGlobalSilencesPerWindow: 10
silenceWindowMs: 300000
silenceMs: 1800000
maxAcksPerWindow: 20
ackWindowMs: 300000
allowPureAcknowledgements: false
maxActiveNotices: 20
maxNoticeContextChars: 16000
```

## Verification

```bash
npm test
npm run check
npm run verify
```

## Limits

- v0.2.0 is Host-only; it adds slash commands and Agent tools, not a custom panel.
- Notice and Policy are global in this profile.
- Relay receipt history is bounded by `maxRelays` (minimum 200 so short-window guards retain evidence).
- The plugin does not send OS notifications and does not inspect network usage.
- Relay provides at-most-once delivery in normal operation; a stale pending receipt blocks uncertain redelivery inside the duplicate window instead of silently sending again.
