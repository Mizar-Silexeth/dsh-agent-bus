# Project context ledger

Read in this order:

1. `STATE.md` — current status and next action.
2. `DECISIONS.md` — why the design is this way.
3. `SESSIONS.md` — who did what and the result.
4. `RESEARCH.md` — prior-art and DSH source anchors.

Update rules:

- Update `STATE.md` at module start, delivery, or blockage.
- Append to `DECISIONS.md`; never rewrite a rejected decision out of history.
- Add one `SESSIONS.md` row per work session.
- Put external research in `docs/PRIOR_ART.md` and link it from `RESEARCH.md`.

Run `python3 scripts/context_index.py` for a one-page view.
