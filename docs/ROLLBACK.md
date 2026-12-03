# Rollback

## Disable

In DSH Plugins, disable `dsh-agent-bus`. This removes the commands, tools, and prompt providers while leaving the state file intact.

## Remove bundle

Use DSH Plugin Manager to remove `dsh-agent-bus`.

## State

The default state lives under the active profile directory. Before removing or resetting it, copy it to a backup location. The store also keeps `.bak` and `.corrupt-*` files when applicable.

## Reinstall

Install the local repository directory or the Release tgz again with DSH Plugin Manager.
