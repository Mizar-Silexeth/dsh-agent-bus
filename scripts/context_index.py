#!/usr/bin/env python3
"""Print a compact view of the agent-bus project ledger."""

from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
STATE = ROOT / "docs" / "state"


def read(name: str) -> str:
    path = STATE / name
    return path.read_text(encoding="utf-8") if path.exists() else "(missing)\n"


def main() -> int:
    full = "--full" in sys.argv
    print("== STATE ==")
    print(read("STATE.md").strip())
    print("\n== RECENT DECISIONS ==")
    decisions = read("DECISIONS.md").splitlines()
    starts = [index for index, line in enumerate(decisions) if line.startswith("## D-")]
    selected = starts[-5:] if not full else starts
    for position, start in enumerate(selected):
        end = selected[position + 1] if position + 1 < len(selected) else len(decisions)
        print("\n".join(decisions[start:end]).strip())
        print()
    print("== SESSIONS ==")
    print(read("SESSIONS.md").strip())
    if full:
        print("\n== RESEARCH ==")
        print(read("RESEARCH.md").strip())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
