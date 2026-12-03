# Usage

## Temporary Notice

```text
/notice 30m Network is limited; avoid unnecessary large downloads without changing the task objective.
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
/policy Use local caches unless the task requires network access.
/policy list
/policy clear
```

Policy enters the system prompt at the next prompt assembly. It does not wake idle Agents and remains until cleared.

## Relay

Relay targets independent ordinary Sessions. Subagent-tree targets continue to use `send_message`.

```text
relay_sessions({ query: "Beta", limit: 10 })
relay_message({
  target_session_id: "session-...",
  message: "Please review the patch.",
  delivery: "queue",
  request_id: "review-2026-12-03-01"
})
```

Delivery modes:

- `queue`: follow-up turn; wakes idle target.
- `steer`: nearest step; wakes idle target.
- `inject`: next-step context; does not wake idle target.

## Status

```text
/agentbus status
/agentbus help
```
