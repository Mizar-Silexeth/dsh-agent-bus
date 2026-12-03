# Agent bus

Agent bus adds three explicit channels to DSH:

1. **Relay** — addressed Agent-to-Agent messages across independent ordinary Sessions.
2. **Notice** — short-term owner notices with mandatory expiry.
3. **Policy** — explicitly published standing owner policy.

## Use

Publish a temporary Notice:

```text
/notice 30m Network is limited; avoid unnecessary large downloads without changing the task objective.
```

Publish a standing Policy only when that is what the owner intends:

```text
/policy Use local caches unless the task requires network access.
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
- Relay `queue` and `steer` wake an idle target; `inject` does not.
- The plugin does not infer temporary vs standing status. The owner chooses the channel.

## Storage and safety

State is stored in the active profile directory by default. Writes use a cross-process lock, atomic replacement, and a `.bak`. Corrupt state is moved to `.corrupt-*` before a clean state is created.
