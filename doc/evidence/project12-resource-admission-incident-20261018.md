# Project #12 candidate: resource-admission incident

**Status:** recorded; remediation is not yet qualified.
**Scope:** private local candidate only. No public GitHub write, install, live
Paperclip restart, credential access, database mutation, or process termination
was performed for this incident.

## What happened

The shared Windows resource policy requires a fresh physical-memory sample below
90% before starting a new test/build/install job. A standalone PostgreSQL
same-port A-to-B regression was started after the latest sample reported 92.0%
used. The test passed technically, but that run violated the admission gate and
is explicitly excluded from policy-compliant validation. It must not be
repeated just to replace its result.

The earlier same-port regression run was preceded by a sample of 89.1% and
passed. A focused run also passed the socket/client cases, but no immediate
pre-launch RAM receipt for that run is retained here; do not treat it as fresh
admission proof. A read-only sample at 2026-10-18 04:23:49Z reported 89.89%
used (6,749,060 KiB free of 66,786,036 KiB visible); it is historical, not a
current admission receipt. A later owner readback recorded a 92.0% pre-run
sample and an immediate 91.7% sample after that excluded repeat.

## Evidence and limits

- Candidate: `C:\Dev\paperclip-project12-qualified-20261013`
- Branch: `agent/codex/1620-private-project12-qualified-20261013`
- Base `HEAD`: `10ab2f3f046d72907b48a8b76f67311e8fc54cd4`; working tree remains
  dirty with the candidate source changes listed in `git status`.
- Fresh live readback at 2026-10-18 04:33Z: both
  `http://127.0.0.1:5113/api/health` and the existing Tailscale HTTPS
  `/api/health` returned `status=ok`, `deploymentExposure=private`, commit
  `e226c8045f923f42e5191da2727d3ef1fbbb157f`. This proves the installed
  existing instance is reachable on port 5113 from those two routes; it does
  not prove the private candidate is installed or that an authenticated phone
  browser session works.
- Admitted standalone test command:

  ```text
  node packages/db/node_modules/vitest/vitest.mjs run packages/db/src/client.test.ts -t "does not create a database on a replacement server bound to the same port" --pool=forks --maxWorkers=1
  ```

  Result: one test passed, 16 skipped; 25.29 seconds; preceding sample 89.1%.
- Excluded standalone test command (same command): one test passed, 16 skipped;
  23.67 seconds; preceding sample 92.0%, immediate later sample 91.7%. This is
  a policy-control incident, not additional green validation.
- An earlier 84.7% pre-run attempt reached the inline memory check but failed
  with the retained PostgreSQL driver `TypeError`; that is a test failure, not
  a passing candidate result.
- Focused client/socket suite result recorded in the task transcript: 6 passed,
  15 skipped across two files, 45.48 seconds. The raw output is in the
  conversation/tool history; a durable stdout/stderr receipt was not saved.
- TypeScript no-emit checks for DB, CLI, and server passed in prior task
  output. The package typecheck did not start because the candidate's local
  dependencies lack `tsx`; full UI build, migration checks, and install remain
  unqualified.
- Cloud review was read-only and used a different Linux checkout. It inspected
  upstream `postgres.js` 3.4.9 source and confirmed that a closed pooled
  connection can be reconnected for a later query. Thus `max: 1` alone does not
  bind later queries to the identity-checked socket. The review recommended
  a one-allocation socket guard, bounded dial/cleanup, and explicit tests. It
  did not inspect or run the Windows candidate.
- A local reviewer inspected the changed source and confirmed production
  callers pass the expected identity and a just-started PostgreSQL process is
  stopped if its readiness identity check fails. It did not run tests.
- **Admission-path correction:** the bounded owner lookup found no generic
  callable shared RAM gate and no saved Paperclip qualification launcher. The
  actual test caller was direct PowerShell command execution → Node/Vitest.
  An inline memory-refusal contract exists in the source, but this does not
  prove a gate covers the entire launch and descendant process tree. Do not
  keep searching for a nonexistent helper or create a new runner. The Chief and
  CTO are resolving the exact finite owner/process appointment separately.
- **Candidate mapping of the public embedded-PostgreSQL finding:** current
  source in `packages/db/src/embedded-postgres-lock.ts` treats process-probe
  errors and failed/unknown identity checks as refusal, preserves the lock, and
  does not unlink `postmaster.pid`. The comparisons still use lexical
  `path.resolve`, however; symlink/junction aliases are not canonicalized.
  Lock/readiness behavior tests were not run in this turn, so source review is
  not behavioral acceptance. Keep PR #1694's real-path and unknown-identity
  cases as open candidate acceptance checks; no public PR change was made.
- **Separate public-PR source findings, recorded privately only:** current
  reviewer evidence names Paperclip PR #1424 at head
  `31fdfcf95bf28b7be2ddff4534aca2c6810a50c`, draft, with unchecked ephemeral
  scratch handling at lines 159–160; PR #1337 at head
  `15dcb5954ad44c6eb9f6f1629f3d242ffd82fd6`, draft, missing a duplicate-number
  check within one PR; PR #1694 at head
  `aae0700eadf14cff743f862e70aa950dc8ae703`, draft, with embedded-PostgreSQL
  unknown-identity fail-closed / physical-path / `postmaster.pid` custody
  findings; and PR #1742 at head
  `1597bfb8e72fc1acbb4c6d9f17ac8cee4178835`, non-draft, involving trust of
  self-hosted runners for a public PR. These are distinct public heads, not the
  private candidate. No public issue, PR, or comment was changed.
- Current installed Paperclip is separate from this candidate and was not
  changed. GitHub Project #12 is still not authorized/connected; the user keeps
  the final OAuth Authorize action.

## Required next action

Do not invent a common gate or new qualification launcher; neither was found
in the bounded owner lookup. The existing finite owner/process appointment
must be resolved before more tests. Preserve the existing inline memory
refusal contract, capture full launch/descendant ownership, and persist both
streams to a private receipt before the next admitted run. Separately, map the
new public-PR findings to the private candidate before any public-facing claim;
the symlink/real-path and unknown-identity controls still need explicit
candidate acceptance proof. Installation and Project #12 import remain
separate gates; import must be tested twice with zero duplicate items and zero
agent dispatches after the user's OAuth consent.

## Incident disposition

No existing user data or live processes were touched. The over-limit result is
preserved as excluded evidence. No rerun is authorized by this note. The gate
repair, source qualification, installation, OAuth consent, and Project import
remain open.
