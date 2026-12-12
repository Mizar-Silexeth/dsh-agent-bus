# Notice / Policy production command E2E

Purpose: create real slash-command records in the live DSH profile, then verify prompt-provider state and audit events.

Safety:

- Notice uses a 5-second TTL and a unique test token.
- Policy is cleared immediately after verification.
- No Agent is intentionally woken.
- Browser control was rejected, so the owner runs the commands manually; the agent verifies the durable records.

## Steps

1. Publish a short Notice:

```text
/notice 5s AGENT_BUS_NOTICE_E2E_20261203
```

2. Wait at least 6 seconds, then list:

```text
/notice list
```

Expected: no active Notice.

3. Publish a test Policy:

```text
/policy AGENT_BUS_POLICY_E2E_20261203
```

4. Read it back:

```text
/policy list
```

Expected: the test Policy is active.

5. Clear it:

```text
/policy clear
```

6. Read it back again:

```text
/policy list
```

Expected: no active Policy.

## Evidence to verify

In `~/.dsh/agent-bus/default-state.json`:

- `notice.published` event exists.
- `notice.expired` event exists after TTL.
- `policy.published` event exists.
- `policy.cleared` event exists.
- Final `notices=[]` and `policy=null`.

Optional prompt-provider check:

- While the Notice is active, a fresh Agent should receive a runtime-context snapshot containing `AGENT_BUS_NOTICE_E2E_20261203`.
- While the Policy is active, a fresh Agent's system prompt should contain `AGENT_BUS_POLICY_E2E_20261203`.
- After clearing/expiry, a fresh Agent should see neither token.

## Actual production result (2026-12-03)

- `notice.published` at `2026-12-03T15:24:30.378Z`, id `notice-49c9c0f9-5f56-4303-8606-60c13f850610`.
- `notice.expired` at `2026-12-03T15:24:35.381Z`, about 5 seconds later.
- `policy.published` at `2026-12-03T15:24:54.948Z`, id `policy-ae54ba9b-3546-4bd7-b5ec-febf379f8ab4`.
- `policy.cleared` at `2026-12-03T15:40:24.350Z` for the same Policy id.
- Final state: `notices=[]`, `policy=null`, `testTokenActive=false`.
- Plugin row `include:dsh-agent-bus` remained enabled and active.
- `npm run verify`: 30 tests passed; package metadata PASS.
