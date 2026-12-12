# Agent bus

Agent bus adds three explicit channels to DSH:

1. **Relay** — addressed Agent-to-Agent messages across independent Sessions.
2. **Notice** — short-term owner notices with mandatory expiry.
3. **Policy** — explicitly published standing owner policy.

## Use

Publish a temporary Notice:

```text
/notice 30m 主人的流量不足，避免非必要下载和大文件获取；不要改变当前任务目标，保障质量。
```

Publish a standing Policy only when that is what the owner intends:

```text
/policy 只使用本地缓存，除非任务主线确需联网。
```

Inspect state:

```text
/agentbus status
```

Agents can discover targets with `relay_sessions` and send with `relay_message`.

## Important behavior

- Notice and Policy never wake an idle Agent.
- Notice expires automatically and is removed from active context.
- Policy remains until `/policy clear`.
- Relay defaults to `inject`, which only adds context to a live target and never resumes a cold Agent.
- Relay `queue` and `steer` wake an idle target and must be selected deliberately.
- Pure acknowledgements, duplicate content, burst rates, pair loops, repeated multi-hop cycles, and silenced directions are blocked before delivery.
- `relay_ack` provides a structured, non-waking acknowledgement/decision channel with idempotency and conflict detection.
- Blocked attempts return `accepted:false` with a reason and are audited as `relay.blocked`.
- The plugin does not infer temporary vs standing status. The owner chooses the channel.

## Storage and safety

State is stored in the active profile directory by default. Writes use a cross-process lock, atomic replacement, and a `.bak`. Guard admission and pending reservation commit in the same serialized transaction. Corrupt state is moved to `.corrupt-*`; Relay then fails closed until the state is repaired and the plugin is reloaded.
