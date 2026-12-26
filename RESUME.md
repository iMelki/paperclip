# Resume: Paperclip upstream sync, work copy of 2026-12-25

This branch is **unfinished**, and its commit and push checks were **skipped on purpose** (owner's decision, 2026-12-25, for this one push only). Do not merge it.

## Read this first
Pull request #339's branch, `sync/upstream-2026-12-24`, moved on separately. On 2026-12-26 another agent added 14 commits to it (`100c4cd86` to `d2ed33253`). That branch is ahead of this one on GitHub sign-in, the plugin scheduler, heartbeat recovery and the old heartbeat test file.
Continue on that branch, and take from here only what it lacks. Do not merge the two branches: they changed about 70 of the same files in different ways.

## What is on this branch
Base: `100c4cd86` (upstream `b32c9a6f8` merged into the fork's `dev` `2460754a1`).
1. `88e4b4d58` makes the husky hooks executable, so they run.
2. `aef81073b` lets the pull request policy accept the self-hosted `rf-paperclip` runner.
3. `c28b09801` push check: the exact `upstream-mirror` branch may be pushed without dev and without local tests, only while it equals upstream's current master. A push to an existing branch is tested for what it adds. Its 87 script tests passed.
4. The last commit holds all other work, not reviewed.

See the difference with: `git diff 100c4cd86 HEAD` and `git diff origin/sync/upstream-2026-12-24 HEAD`.

## Work here that pull request #339 did not have on 2026-12-26 (by comparing files)
- Cost imports: repeating the same import returns the original record (`server/src/services/costs.ts`, `routes/costs.ts`).
- Remote tools: size, timeout and redirect errors, and refusing secrets in fixed headers (`services/mcp-http.ts`, `remote-mcp-headers.ts`, `remote-http-endpoint-guard.ts`, `adapters/http/remote-fetch.ts`).
- Quota holds on retries (`services/heartbeat/retries.ts`, `scheduling.ts`, `services/provider-quota-reset.ts`) and the quota source in `packages/adapters/claude-local`.
- HTTP and process adapter limits and run context (`server/src/adapters/http/execute.ts`, `adapters/process/execute.ts`).
- "Keep every backup" (`services/database-backup-owner.ts`).
- Built-in agents and hire retries (`services/built-in-agents.ts`, `agent-hire-idempotency.ts`, `hire-approval-payload.ts`).
- Plugin access to approved local services (`services/plugin-host-services.ts`) and the fork's API list (`routes/openapi.ts`).
- Screens: onboarding agent-type warning, GitHub sign-in page and last-checked notice (`ui/src/components/OnboardingWizard.tsx`, `ui/src/pages/apps/GitHubOAuthConnect.tsx`, `app-detail/SetupPanel.tsx`).
- Database test files moved to the shared setup timeout.
- The mirror exception in commit 3.
Some of these may be covered there in another way. Check each one before copying it.

## Tests
Last full count of the 61 affected server files: 257 of 2982 failing (2026-12-25, before the latest fixes).
Rerun on 2026-12-26, only the 19 files the latest fixes touched: 15 failures.

| File in `server/src` | Failing |
|---|---|
| `__tests__/onboarding-seed-route.test.ts` | 4 |
| `__tests__/plugin-routes-authz.test.ts` | 2 |
| `__tests__/redact-sensitive.test.ts` | 2 |
| `services/heartbeat-stop-metadata.test.ts` | 2 |
| `__tests__/cost-event-ingestion.test.ts` | 1 |
| `__tests__/http-logger-wiring.test.ts` | 1 |
| `__tests__/server-startup-feedback-export.test.ts` | 1 |
| `__tests__/tool-gateway-remote-errors.test.ts` | 1 |
| `__tests__/tool-access-service.test.ts` | 1 |

Not rerun, still failing at the last run here: `heartbeat-process-recovery` 72, `plugin-scheduled-work` 38, `github-oauth-connection` 32, `instance-database-backups-routes` 13, `tool-gateway-github-oauth` 12, `github-oauth-project-read` 10, `budgets-unmeasured-usage` 9, and 1 to 4 each in about 12 more files.
The latest fixes are not type checked: that run stopped on unbuilt packages. The full server suite, the UI suite and the end-to-end tests were never run on this branch.

## Choices made where the fork and upstream differ
The fork's behaviour is kept. The larger ones: the fork's plugin scheduler, permission checks on by default for Codex agents, 4 hour limit when no run limit is set, paused agent setup, hire approvals that hide secrets. Costs, dashboard and tool access use upstream's structure with the fork's parts added. The full list is in the description of pull request #339.

## Running the checks
- Node 24.24, pnpm 9.15.4, Gitleaks 8.30.1, Rust 1.97.1 (`packages/paperclip-runner/rust-toolchain.toml`), and actionlint on the PATH.
- `pnpm install --frozen-lockfile`, then `git config core.hooksPath .husky`.
- Run them as a normal user. The built-in database refuses root.
- One file: `cd server && ./node_modules/.bin/vitest run src/__tests__/NAME.test.ts`. Types: `pnpm -r typecheck` from the root.
- Never use Docker on the owner's PC. Do not skip or weaken tests, and do not loosen a check, without the owner's yes.

## Next steps
1. Check out `sync/upstream-2026-12-24` and run its server tests to get a real count.
2. Go through the list above and copy over what is really missing, one area per commit, with the checks on.
3. Run the UI and full server suites on the self-hosted runner.
4. Get a review, then ask the owner before any merge.

## Open questions for the owner
- Which fork features to drop because upstream now covers them.
- Keep the fork's 4 hour run limit, or upstream's "no limit"? Two tests expect each.
