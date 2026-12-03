# dsh-agent-bus

Relay / Notice / Policy channels for DeepSeek Harness.

## What it does

- **Relay**: addressed Agent-to-Agent messages between independent ordinary Sessions.
- **Notice**: short-term owner notices with mandatory expiry. Does not wake idle Agents.
- **Policy**: explicitly published standing owner policy. Does not wake idle Agents and remains until cleared.

The plugin never decides whether a condition is temporary or permanent. The owner chooses the channel.

## Install

Download `dsh-agent-bus-0.1.1.tgz` from the [Releases page](https://github.com/Mizar-Silexeth/dsh-agent-bus/releases), then install it through DSH Plugins or:

```bash
dsh plugin --profile web add ./dsh-agent-bus-0.1.1.tgz
```

For development, install the repository directory directly:

```bash
dsh plugin --profile web add /path/to/dsh-agent-bus
```

## Owner commands

```text
/notice 30m Network is limited; avoid large unnecessary downloads without changing the task objective.
/notice list
/notice clear <notice-id>
/notice clear all

/policy Use local caches unless the task requires network access.
/policy list
/policy clear

/agentbus status
/agentbus help
```

`/notice` requires an explicit duration: `30s`, `15m`, `2h`, or `7d` (maximum 30 days).

## Agent tools

- `relay_sessions`: list candidate target Sessions with ids, titles, working directories, and live Agent state.
- `relay_message`: send to an exact Session id.

`relay_message` delivery modes:

- `queue`: ordinary follow-up turn; wakes an idle target.
- `steer`: nearest-step steering; wakes an idle target.
- `inject`: context for the target's next step; does not wake an idle target.

Relay messages carry `agent-message` / `relay` source metadata and the sender Session id. Subagent-tree messaging continues to use `send_message`.

## Configuration

```yaml
enabled: true
relayScope: all          # all | workspace
maxNoticeChars: 4000
maxPolicyChars: 8000
maxRelayChars: 16000
maxSessions: 50
maxRelays: 200
maxActiveNotices: 20
maxNoticeContextChars: 16000
```

## Storage

The default state file follows `DSH_PROFILE_DIR` when available, then `DSH_HOME` plus profile name, falling back to `~/.dsh/agent-bus/<profile>-state.json`.

Writes are atomic, serialized with a cross-process lock, and keep a `.bak` before replacement. Corrupt state is moved to a `.corrupt-*` file before the plugin starts clean.

## Verification

```bash
npm test
npm run check
npm run verify
```

## License

BSD-3-Clause. See [LICENSE](LICENSE).
