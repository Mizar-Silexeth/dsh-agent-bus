# Architecture

## Layers

```text
Owner command / Agent tool
  -> command or tool registry
  -> validation + authorization
  -> Relay target inbox OR Notice/Policy prompt provider
  -> Session log + audit event
```

## Relay

- Discovery uses the authorized Session list.
- Subagent Sessions are excluded; use `send_message` for subagent trees.
- Workspace scope reads the target's effective working directory.
- Messages carry `agent-message` / `relay` source metadata and the sender Session id.
- `queue` maps to `Agent.followup`.
- `steer` maps to `Agent.steer`.
- `inject` maps to `Agent.inject`.

## Notice

- Owner-only slash command.
- Mandatory TTL.
- Registered as a required runtime-context provider.
- Does not wake idle Agents.
- Expires automatically and writes `notice.expired`.

## Policy

- Owner-only slash command.
- Registered as a dynamic system-prompt section.
- Does not wake idle Agents.
- Remains until `/policy clear`.

## Persistence and audit

- Atomic JSON store with cross-process lock.
- `.bak` before replacement.
- `.corrupt-*` preservation for invalid state.
- Relay receipts: `pending`, `accepted`, `failed`.
- Audit events for Notice and Policy lifecycle changes.
