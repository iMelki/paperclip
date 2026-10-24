# Project #12 live readback — 2026-10-24

Private operational receipt for the local Asimtop Paperclip instance. No GitHub
issue, comment, pull request, repository, or project record was changed.

## Confirmed state

- Paperclip health returned HTTP 200 with authenticated/private exposure,
  bootstrap ready, and host commit `dae17fd2bab0344b32ccb3bfada8e569d3cf2d20`.
- The Windows scheduled task `Paperclip Factory - Start once at sign-in` is
  enabled and currently running. Its trigger is a Windows logon trigger and its
  action is the windowless process host with the Paperclip startup manifest. It
  starts Paperclip at sign-in; it has no retry trigger, so it is not a
  crash-restart watchdog. The HTTP health result confirms the app is serving on
  the established port 5113.
- GitHub Sync plugin `0.17.6` reports ready. Its worker was running with zero
  pending RPCs when the Status view was read.
- The saved OAuth binding is `@iMelki` account `6186395` for the personal GitHub
  Project #12 board. Loading the saved board association returned “Saved board
  association loaded”; the selected Paperclip destination is Asimtop / MemSys.
- Two separate full board previews each read all 511 items: 310 open issues and
  201 skipped closed/non-importable items. Both previews reported all 310 open
  issues already present in Paperclip, zero missing items, and zero conflicts.
  The second preview returned the same totals as the first.
- The UI describes these previews as read-only comparisons that do not change
  tasks or GitHub records and do not request agent runs. No import was submitted:
  there were zero missing items, and the current company routing settings make a
  write-based test unnecessary and riskier than the no-op readback.
- The existing repository mapping remains `iMelki/memsys` → MemSys. The current
  token-permission panel reports only `Checks: write` missing for that mapping;
  this was not changed. The GitHub Sync tool profile is not bound to agents,
  which is intentionally unchanged to avoid agent execution.
- Four focused host scheduler suites passed twice, 36 tests per pass, against
  the clean live-source checkout at `dae17fd2bab0344b32ccb3bfada8e569d3cf2d20`.
  Logs are in `C:\Dev\paperclip-private-evidence-20261024\`:
  `project12-host-unit-pass1-fixed.stdout.log` and
  `project12-host-unit-pass2.stdout.log`; both stderr logs are empty. One first
  test invocation failed before collection because it used the repository root
  instead of the server test root; the corrected invocation passed. The tests
  use synthetic database/worker fakes and did not contact GitHub or run agents.
- The Windows `Paperclip Factory - Start once at sign-in` task was read back as
  enabled/running, with a logon trigger and `WindowlessProcessHost.exe` action.
  It starts the app at sign-in; it is not a crash-restart watchdog.

## Gaps and limits

- The successful repeated checks were board previews, not write/import runs.
  They establish a stable complete listing and zero missing/conflicting open
  issues, but do not claim that two imports were executed.
- Asimtop’s saved repository cadence is 15 minutes, but the Paperclip UI still
  reports the host scheduler paused for all companies. Automatic scheduled sync
  is therefore not proven active. Enabling the global scheduler could affect
  jobs for other companies; it was not enabled.
- Because the startup task only starts the app at sign-in and the host scheduler
  is paused, the present setup does not resume scheduled sync or queued agents
  after reboot. Do not add a watchdog or change scheduler scope as an implicit
  repair.
- The latest repository sync shown in the app remains dated 2026-10-23 08:15. It
  reports 344 issues skipped as already synced and zero errors; this is stale
  evidence, not a new sync performed today.
- The GitHub permission panel still flags missing `Checks: write`, and the
  Founding Product Engineer has no applicable GitHub plugin tool profile. These
  are separate access/configuration issues; neither was changed here.

## Scheduler reconciliation — 2026-10-24 13:44 +03

- The native Project-board job record is `active` on a five-minute cron, but
  its `lastRunAt` is job-wide and does not prove an Asimtop run. The
  company-scoped run-history endpoint is the authoritative per-company evidence.
- Asimtop's exact schedule-grant readback reports `expired` and `enabled: false`.
  Its retained scope is Asimtop / MemSys / personal GitHub Project #12,
  `maxItems: 20`, `importOnly: true`, and `noDispatch: true`; it expired at
  `2026-10-24T06:18:31.826Z`. The latest Asimtop scheduled run in its scoped
  history is `2026-10-24T06:15:17Z`: succeeded, created 0, reused 0, preserved
  20, with progress 200/310 and 110 pending. This is bounded board verification
  progress; the two fresh previews independently show all 310 open issues
  already present in Paperclip.
- The plugin configuration separately says the repository-sync host scheduler
  is paused for all companies. Its 15-minute cadence is only a saved preference;
  the latest repository sync remains stale at 2026-10-23 08:15. This is distinct
  from the native Project-board cron record and its expired project grant.
- Therefore automatic Project #12 processing is currently off for Asimtop, and
  automatic repository issue sync is also off. The active job record alone is
  not sufficient to claim either feature is running. No grant was renewed and
  no global scheduler was enabled because the visible UI offers no safe,
  Asimtop-only renewal control; global enablement could activate unrelated
  company jobs. The board schedule-grant API has an explicit user-scoped
  authorization route, but the installed UI does not expose it.
- No manual trigger/import, GitHub write, task creation, or agent dispatch was
  performed during this reconciliation.

## Next bounded actions

1. Add or expose a reviewed Asimtop-only Project #12 schedule-grant renewal
   flow, preserving the 20-item cap, import-only behavior, no-dispatch rule,
   binding checks, and expiry; verify it in the UI before creating a new grant.
2. Diagnose the task-status comparison failure in isolated tests before another
   board preview or import.
3. Decide whether to enable the host-wide repository scheduler only after
   accounting for every company job it may activate, or implement/prove a
   company-scoped scheduler gate first.
4. Keep any live import limited to a finite allowlist and verify actual task
   count, duplicate count, agent wake/run count, and GitHub write count after
   each run. Since this board currently reports zero missing open issues, do not
   import solely to manufacture a test mutation.
5. Continue Windows-native test qualification, backup/restore proof, and the
   private Paperclip repository audit in their existing owner lanes.
