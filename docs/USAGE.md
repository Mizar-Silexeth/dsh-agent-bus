# Usage

## Temporary Notice

```text
/notice 30m 主人的流量不足，避免非必要下载和大文件获取；不要改变当前任务目标，保障质量。
```

The duration is mandatory. Supported units: `s`, `m`, `h`, `d`; maximum 30 days.

```text
/notice list
/notice clear <notice-id>
/notice clear all
```

Notice enters global runtime context at the next prompt assembly. It does not wake idle Agents.

## Standing Policy

```text
/policy 只使用本地缓存，除非任务主线确需联网。
/policy list
/policy clear
```

Policy enters the system prompt at the next prompt assembly. It does not wake idle Agents and remains until cleared.

## Relay

Agents can call Relay for independent ordinary Sessions. Subagent-tree targets continue to use `send_message`.

```text
relay_sessions({ query: "Beta", limit: 10 })
relay_message({
  target_session_id: "session-...",
  message: "Please review the patch.",
  delivery: "queue",
  request_id: "review-2026-12-02-01"
})
```

Delivery modes:

- `inject` (default): next-step context for a live target; does not wake or resume it.
- `queue`: follow-up turn; wakes idle target and may resume a cold target.
- `steer`: nearest step; wakes idle target and may resume a cold target.

## Structured acknowledgements

Use `relay_ack` when a response is explicitly required. It records an auditable decision and injects compact context only into a live target; it never wakes or resumes a Session.

```text
relay_ack({
  target_session_id: "session-...",
  request_id: "review-2026-12-02-01",
  decision: "stopped",
  note: "Work is complete; no further action."
})
```

Decisions: `accepted`, `rejected`, `stopped`, `done`, `needs-info`. Repeating the same decision is idempotent; a different decision for the same request is a conflict.

## Relay etiquette and guards

- Do not send `收到`, `OK`, `已停止`, or other pure acknowledgements. They are blocked.
- Do not repeat the same normalized message with a new `request_id` or delivery mode. It is blocked as a duplicate.
- Use `inject` for context, `queue` only when the target must act, and `steer` only to interrupt incorrect in-flight behavior.
- A stop/silence directive is final for the reverse direction until its TTL expires.
- Blocked calls return `accepted:false` with `reason`; inspect `/agentbus status` for recent `relay.blocked` events.

## Status

```text
/agentbus status
/agentbus help
```
