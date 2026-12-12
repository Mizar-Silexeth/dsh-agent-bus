# Rollback

## Disable

In Plugins, disable `Agent bus` (`@local/dsh-agent-bus`). This removes the commands, tools, and prompt providers while leaving the state file intact.

## Remove bundle

Use Plugin Manager to remove `@local/dsh-agent-bus`. The workspace source remains at:

`<local-workspace>/dsh-agent-bus`

## State

Default state lives under the active profile directory as `agent-bus-state.json`, with fallback `$DSH_HOME/agent-bus/<profile>-state.json`. v0.2.0 reads v0.1.x state and adds optional silence/guard fields without discarding notices, policy, or receipts. Before removing or resetting it, copy it to a backup location. The store also keeps `.bak` and `.corrupt-*` files when applicable.

## Reinstall

Install the local directory again with Plugin Manager, or point a bundle install at:

`<local-workspace>/dsh-agent-bus`
