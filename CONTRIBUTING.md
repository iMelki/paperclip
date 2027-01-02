# Contributing Guide

Thanks for wanting to contribute!

We really appreciate both small fixes and thoughtful larger changes.

For UI changes, follow the [Paperclip design principles](DESIGN.md#principles).

## Before You Start: Search First

Before you start work, **search GitHub** for existing PRs and issues that touch the same area:

- Look for **duplicate or in-flight PRs**. If something close already exists, prefer helping that PR over the line (see [Helping Other Contributors](#helping-other-contributors)) instead of opening a parallel one.
- Look for **related open issues**. Link them in your PR body.
- If an older PR is effectively dead (stale, unmaintained, would be painful to rebase/merge), a fresh PR is fine — just call out the prior PR in your description so the reviewer has context.

Duplicate PRs create extra work for reviewers and make merging harder. A 60-second search saves hours later.

Affirm that you did this search by checking the dedup-search box in the PR template (`I have searched GitHub for duplicate or related PRs and linked them above`). Commitperclip checks for this checkbox on non-trivial PRs.

## iMelki Fork Governance

This fork also follows the portfolio-wide governance baseline for AI/human agent work:

1. Create scoped work from `.github/ISSUE_TEMPLATE/agent_task.md` when assigning tasks to agents.
2. Link relevant docs, issues, PRs, and plans before implementation.
3. Classify work with risk, agent suitability, and allowed file scope.
4. Use labels from `.github/labels.yml`, including `domain:multi-agent` when applicable.
5. Maintain `OPEN_TASKS.md` as the local task index.

Use `dev` for active implementation in the owned fork. Promote reviewed work
from `dev` to `main`/`master` according to the repository's documented branch
policy; do not create agent or feature branches unless the operator grants a
specific exception.

Request human review for medium, high, and critical risk changes. Treat remote execution, sandboxing, model selection, heartbeat scheduling, billing, and credentials as high-risk areas that need focused tests.

## Two Paths to Get Your Pull Request Accepted

### Path 1: Small, Focused Changes (Fastest way to get merged)

- Pick **one** clear thing to fix/improve
- Touch the **smallest possible number of files**
- Make sure the change is very targeted and easy to review
- All tests pass and CI is green
- Complete the [automated review evidence](#automated-review-evidence) requirement
- Use the [PR template](.github/PULL_REQUEST_TEMPLATE.md)

These almost always get merged quickly when they're clean.

### Path 2: Bigger or Impactful Changes

- **First** talk about it in Discord → #dev channel  
  → Describe what you're trying to solve  
  → Share rough ideas / approach
- Once there's rough agreement, build it
- In your PR include:
  - Clear description of what & why
  - Proof it works (manual testing notes)
  - All tests passing and CI green
  - Complete the [automated review evidence](#automated-review-evidence) requirement
  - [PR template](.github/PULL_REQUEST_TEMPLATE.md) fully filled out

PRs that follow this path are **much** more likely to be accepted, even when they're large.

## PR Requirements (all PRs)

- Do not submit a PR that moves a code file from less than 1,000 lines of code to more than 1,000 lines of code.
- Do not submit a PR that includes code comments.

### Use the PR Template

Every pull request **must** follow the PR template at [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md). If you create a PR via the GitHub API or other tooling that bypasses the template, copy its contents into your PR description manually. The template includes required sections: Thinking Path, What Changed, Verification, Risks, Model Used, and a Checklist.

### Link Issues or Describe Them In-PR

We do not gate PRs on a pre-existing issue. Two acceptable paths:

1. **Issue exists** — search the [Issues database](https://github.com/paperclipai/paperclip/issues) for anything this PR addresses and tag each one with `Fixes: #123` / `Closes #123` / `Refs #123` so GitHub auto-links them. If there are **duplicate or closely related issues**, link all of them, not just the one you picked. If there are **related PRs** (prior attempts, dependent work, follow-ups, abandoned predecessors), link those too.
2. **No issue exists** — describe the problem directly in your PR body, following one of our [issue templates](.github/ISSUE_TEMPLATE/) so a reviewer has the same fields they'd get from a filed issue:
   - **Bug fix:** what happened, expected behavior, steps to reproduce, Paperclip version/commit, deployment mode. See [`bug_report.yml`](.github/ISSUE_TEMPLATE/bug_report.yml).
   - **Feature:** problem/motivation, proposed solution, alternatives considered, roadmap alignment. See [`feature_request.yml`](.github/ISSUE_TEMPLATE/feature_request.yml).
   - **New adapter:** agent or provider, why it's useful, how it's invoked. See [`adapter_request.yml`](.github/ISSUE_TEMPLATE/adapter_request.yml).

Either way, a reviewer should be able to understand the underlying issue without leaving the PR. Commitperclip may check that one of these two paths is satisfied. Only link **public** GitHub issues — see [No Internal Issue References](#no-internal-issue-references) for what to leave out.

### No Internal Issue References

Many contributors run their own Paperclip instance to manage their work. Issue ids and links from *your* instance are private — reviewers and other contributors cannot open them, so they show up as clutter or broken links.

In your PR title, description, commits, and comments, **only reference public GitHub issues and PRs** — `#123`, `Fixes #123` / `Closes #123` / `Refs #123`, or full `https://github.com/paperclipai/paperclip/...` URLs.

Do **not** include references to internal/instance-local Paperclip work, such as:

- Internal ticket ids like `PAPA-123`, `PAP-224`, or any `{PREFIX}-{NUMBER}` identifier that isn't a public GitHub issue number.
- Instance UI links such as `/PAP/issues/...`, `/PAP/agents/...`, `agent://...`, or document deep links.
- `localhost`, private IP, or tailnet URLs pointing at your own instance.

If an internal issue captured useful context, restate that context in plain English in the PR body instead of linking to it.

### Branch Naming

Tooling (including Paperclip) often names a working branch after an internal issue and task — e.g. `PAPA-42-why-did-this-break`. That name leaks instance-local context, isn't meaningful to reviewers, and ends up as the public branch on your PR.

Before you push, **rename the branch to something descriptive of the change itself**, not of your instance:

- Use short, kebab-case names scoped to the change, optionally with a conventional prefix: `docs/no-internal-issue-references`, `fix/sandbox-secret-resolution`, `feat/adapter-retry-backoff`.
- Do **not** include internal Paperclip ticket ids (`PAPA-123`, `PAP-224`), instance task slugs, or other instance-derived details in the branch name.

To rename and push under the new name:

```bash
git branch -m <descriptive-name>
git push -u origin <descriptive-name>
# If your tooling already pushed the old branch, delete it from origin:
git push origin --delete <old-name>
```

### Keep Screenshots Out of the Repo

Screenshots, screen recordings, and other review evidence belong in the PR description or a PR comment, not in the repository. Do **not** commit them (for example under `docs/pr-screenshots/`). Committed review images land on `master` permanently and make every clone bigger, even though nobody needs them after the PR merges.

To show a visual change, drag the image into the PR description or a comment on GitHub, which hosts the file for you. If your tooling cannot upload to GitHub, leave the images out and describe what you checked under **Verification**.

Images that are part of the product documentation itself, such as a screenshot embedded in a guide under `doc/`, are fine to commit.

### Model Used (Required)

Every PR must include a **Model Used** section specifying which AI model produced or assisted with the change. Include the provider, exact model ID/version, context window size, and any relevant capability details (e.g., reasoning mode, tool use). If no AI was used, write "None — human-authored". This applies to all contributors — human and AI alike.

### Tests Must Pass

All required checks must pass before a PR can be merged. Run relevant local checks
with `pnpm test:run -- --related <changed files>`, then require applicable typecheck, build, and test CI checks on
the final tested revision. Fresh CI can supply broad coverage. Run a full local
suite when it resolves a remaining local/platform-specific gap or is explicitly
required for qualification. See `AGENTS.md` and `doc/DEVELOPING.md` for result reuse
and coverage requirements.

### Troubleshooting: `ERR_PNPM_LOCKFILE_CONFIG_MISMATCH` on a fresh clone

If `pnpm install --frozen-lockfile` fails on a **freshly cloned, unmodified `master`** -- before you have touched anything -- this is almost always not your environment. It means `master` itself is temporarily inconsistent between `package.json` and `pnpm-lock.yaml` (a manifest field, most often `patchedDependencies` or `overrides`, drifted out of sync with the lockfile on a recent merge). See #10393 for the ongoing tracker and root cause.

Before debugging your own setup:

1. Check the [Issues list](https://github.com/paperclipai/paperclip/issues?q=is%3Aissue+ERR_PNPM_LOCKFILE_CONFIG_MISMATCH) for a fresh report matching your commit -- this class of drift is usually already known and self-heals via an automated `chore(lockfile): refresh pnpm-lock.yaml` PR within minutes to hours of the breaking merge.
2. If a refresh PR already exists and is green, you can safely `pnpm install --no-frozen-lockfile` locally on your branch to unblock yourself while you wait for it to merge -- do **not** commit the resulting `pnpm-lock.yaml` diff yourself; a manual lockfile diff in a normal PR triggers `pr.yml`'s "lockfile edits" failure. Rebase once the refresh PR lands.
3. If no report or refresh PR exists yet, file one per [Bug fix](.github/ISSUE_TEMPLATE/bug_report.yml), noting the exact manifest field mismatch (visible in the error output) and the commit SHA of the merge that introduced it.

#### What the pre-commit hook runs

**Budget: p95 ≤ 90 s, hard cap 180 s.** A check that cannot meet that budget **moves to a
separately scheduled or CI exhaustive tier — it is never deleted.** The budget is written down so it can be defended: this
hook previously reached roughly 88 minutes (13 min `pnpm -r typecheck` plus a ~75 min full
suite) one "just this once" check at a time.

**This repo does not meet its own budget yet** — see the measurements below and
[#71](https://github.com/iMelki/paperclip/issues/71). The number stays as the target;
the gap is tracked rather than papered over by raising it.

The pre-commit hook is scoped to your staged change so it stays in the seconds-to-minutes range:

- **Typecheck** runs on the workspace packages your staged files touch, expanded to their
  dependents (`pnpm --filter ...<pkg> typecheck`). Staging a root build input — the root
  `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, a root `tsconfig*.json`, or
  `vitest.config.ts` — falls back to the full `pnpm -r typecheck` sweep.
- **Unit tests** run only the suites whose module graph reaches a staged file
  (`vitest --related`). A staged file no suite imports runs no tests and passes.
- **Forbidden tokens, Gitleaks, and React Doctor are unscoped and unchanged** — those gates
  still see every commit. The forbidden-token check also uses the local account name as a
  token. `CHECK_FORBIDDEN_TOKENS_IGNORE_USERNAMES` is a per-machine setting for shared or
  generic accounts only. Set it in that machine's environment when the account name is an
  ordinary word in the repo. Do not commit it to a hook, a script or CI configuration. It
  removes only the listed exact names from the dynamic tokens. The private and tracked
  lists stay in effect, and each run that ignores a name prints a count-only warning on stderr.

#### Where push verification happens

`.husky/pre-push` runs `scripts/pre-push-check.ps1` (or the `.sh` mirror): the workspace
link preflight, the forbidden-token check, the fail-closed adapter/runtime `git push`
scanner, the PR-trigger policy, full `pnpm -r typecheck`, and a deterministic exact-test
plan. The planner reads Git's four-field pre-push protocol rather than guessing from an
upstream branch. It accepts one pristine checked-out HEAD, verifies the exact push URL,
and bases a new topic branch on the destination's advertised `dev` object. Tests cover
the resulting current-tree paths; Gitleaks covers every commit in the exact range.

Changed test files run directly. Changed production files select only co-located or named
sibling suites; live production without a discoverable sibling is an explicit failure,
not an empty pass. A deleted test, or deleted production without a surviving sibling, is
assigned to hosted CI so deletion remains possible through a reviewed topic PR. Node test files use `node --test`; suites owned by
the root Vitest projects use `run-vitest-stable.mjs --files`; Playwright, unregistered
workspace, workflow, hook, manifest, and test-config changes are declared for hosted CI.
Those hosted-only changes may be pushed to a topic branch, but not directly to `dev` or
`master`. Documentation is explicitly non-production; every other changed path has a
local test or hosted-CI owner rather than falling through an empty plan.

`.github/workflows/pr.yml` runs on pull requests into both `master` and `dev`; it must not
run on every push to `dev`. Hosted CI owns Linux/POSIX behaviour, clean frozen-lockfile
installs, and exhaustive suites. Its secret scan uses the exact PR commit range. The known
24 historical fixture findings remain tracked in
[#68](https://github.com/iMelki/paperclip/issues/68) without making every dev PR red.

#### Known base failures: the hooks block only on new failures

Pre-commit (`run-vitest-stable.mjs --related`) and pre-push (`--files`) tolerate a Vitest
failure only when it is pinned in `scripts/vitest-known-base-failures.json`. A pin is the
test id (`<repo path>::<full test name>`) plus the SHA-256 of the normalized failure
message. The gate sorts every failed test into one of three groups:

- **Known** (same id, same message hash): the hook prints a warning and continues.
- **Changed** (pinned id, different message hash): the hook blocks. A test that is already
  red must not hide a new defect behind its old failure.
- **New** (id not pinned): the hook blocks.

The hook runs a small extra reporter next to the JSON reporter, because the JSON report drops
describe and file level errors (hook failures, load errors), unhandled errors and the run's end
reason. Each suite-level error is its own failure with its own id. The hook also blocks when
Vitest fails without a readable JSON report or reporter file, when any unhandled error is
reported, when the run did not end with reason "failed", when the report has no integer failure
count or the count does not match, when two failures share an id, when a failure has an empty
message (it is never known), and when the pin file is missing or malformed. Test ids are JSON
arrays of the file and title path, so names cannot be confused. Each blocking line prints the id
and the message hash, so you can copy an accepted base failure into the pin file in a reviewed
change. Full, sharded and CI runs stay strict, and so does any run with `CI` or
`GITHUB_ACTIONS` set. Messages are normalized (colors, stack frames, durations, repository and
temp paths) so one host hashes one failure the same on every run. Pins are per host family: a
message that differs on Linux needs its own pin. Follow-ups are tracked in
[#327](https://github.com/iMelki/paperclip/issues/327).

**If you disable or bypass the pre-push hook, you lose the local security scanners, full
typecheck, deterministic exact suites, and the direct-protected-branch CI policy.** A
missing `.husky/pre-push` looks exactly like a pass because the Husky shim exits 0 when the
hook file is absent.

#### Linked worktrees start with no hooks at all

`core.hooksPath` is set to `.husky/_` in the shared `.git/config`, so every linked worktree
inherits it. `.husky/_` is the Husky dispatcher. It is self-ignored (`.husky/_/.gitignore`
contains `*`) and Husky is not a dependency of this repo, so nothing creates it in a new
worktree: not `git worktree add`, not `pnpm install`, and not `paperclipai worktree init`
(its hook mirror copies into the worktree's private git dir, which git never reads while
`core.hooksPath` is set). Git does not warn when `core.hooksPath` points at a directory that
does not exist. `git commit` and `git push` then run zero hooks and print nothing, which is
indistinguishable from a pass. This is how the PR
[#117](https://github.com/iMelki/paperclip/pull/117) correction worktree pushed unhooked,
and how [mission-control#103](https://github.com/iMelki/mission-control/issues/103)
recorded six ungated pushes.

Before the first commit in a linked worktree, copy the dispatcher from the primary checkout
and verify it:

```bash
# run inside the new worktree; <primary> is the checkout that owns .git/
cp -R <primary>/.husky/_ .husky/_        # stays ignored; git status remains clean
git config core.hooksPath                # expect: .husky/_
ls .husky/_/h .husky/_/pre-commit .husky/_/pre-push   # expect: all three listed
```

Then confirm the hook actually ran: a commit prints the pre-commit stage output, and a push
prints the pre-push stage output before the remote's response. A commit or push that
completes in a second with no stage output ran no hooks. If a commit already went out that
way, run the gates against the pushed range by hand and say so in the PR; hosted PR CI stays
the authoritative signal.

To reproduce the full sweep on demand:

```bash
pnpm run test:run                          # full suite on its own
PAPERCLIP_PRECOMMIT_ALL=1 git commit ...   # full typecheck + full test suite at commit time
node scripts/run-vitest-stable.mjs --files path/to/exact.test.ts
node scripts/run-pre-push-tests.mjs --changed-file path/to/source.ts --target-ref refs/heads/topic --dry-run
```

#### Measured cost (2026-08-13, contended host: ~120 node processes, ~58% CPU)

| Stage | Leaf change (`ui/src/lib/activity-format.ts`) | Hub change (`server/src/services/heartbeat.ts`) |
| :--- | ---: | ---: |
| `--related` suites selected | 9 of 1130 | **159**, capped to 12 |
| `--related` run (wall) | 93.6 s | 304.8 s |
| Scoped typecheck, cold | 137.6 s | 168.5 s |
| Scoped typecheck, warm (incremental) | 68.6 s | — |

Reference points: full `pnpm -r typecheck` is **184.3 s** warm across all 32 workspace
packages, and the full suite is ~75 min.

Two things follow, and they are why pre-commit remains capped while pre-push uses exact suites:

- **Cost is import, not execution.** The capped 12-suite hub run spent **227.8 s of 262.7 s
  (87%) importing modules** and only 29.6 s executing tests — about 22-25 s per suite,
  scaling linearly with suite *count*. So an *uncapped* `--related` on a hub module (159
  suites) would cost more than the full suite it replaced, which amortizes imports across
  shards. Uncapped `--related` is not a cheaper full suite; it is a slower one with less
  coverage.
- **Scoping the typecheck buys less than it looks.** `pnpm -r` already runs packages in
  parallel, so the full sweep costs roughly the slowest package: 184.3 s for 32 packages
  versus 137.6 s for the single `ui` package. The saving comes from tsc's incremental
  cache (`ui/tsconfig.tsbuildinfo`), not from narrowing the package set.

### Telemetry Changes

This repo has three separate data paths: Telemetry, Observability, and the run log. See [`rules/data-paths.mdc`](rules/data-paths.mdc) for the full definitions and the review level each path needs.

If your change adds, removes, or modifies emitted telemetry events, update the [Telemetry Data Contract](packages/shared/src/telemetry/README.md) in the same PR. Keep clients emitting raw dimension values and avoid documenting or relying on private delivery details. If your change adds, removes, or modifies an OpenTelemetry span or span attribute, keep the change inside the closed span-attribute allowlist in `packages/adapter-utils/src/acpx-engine/startup-timing.ts`. Define a new or changed run-log event where it is written; do not list it in a doc.

### Paperclip Gates Must Pass

All Paperclip CI gates (lint, typecheck, tests, build, and any other required checks) must be satisfied before a PR can be merged. Don't ask for a merge while gates are red — fix them first.

### Automated Review Evidence

Automated code review is required, but its evidence must name the provider and
the exact change that provider reviewed. A green CI run is test evidence, not
automated-review evidence.

1. Use CodeRabbit when its pull-request review is configured and available.
   Confirm the review covers the current PR head and resolve every actionable
   finding.
2. If CodeRabbit is unavailable, use Cursor Bugbot or Cursor review on the same
   exact PR head. Record the reviewed commit SHA, or the matching patch id when
   Cursor supplies one, and resolve every actionable finding.
3. If neither lane can provide exact review evidence, do not claim that
   automated review passed. Ask a maintainer how to proceed.

Keep human review separate. Medium, high, and critical risk changes still need
the human review required by this repository's risk policy.

Greptile is optional. It is not a merge requirement unless maintainers install
the integration, enable this repository, and explicitly activate that gate. If
Greptile is not configured for a PR, mark its checklist item `N/A — Greptile is
not configured for this repository`. If it is configured, link its review and
resolve its documented findings. Never infer a Greptile score from CI,
CodeRabbit, Cursor, or another provider's result.

## Helping Other Contributors

Fixing up someone else's stalled or almost-there PR is **strongly encouraged**. If a contributor has done most of the work but ran out of time or got stuck, picking up their branch, polishing it, and getting it over the line is one of the most valuable things you can do here.

When you do:

- Give credit. Mention the original author in the PR description and thank them.
- Preserve their commits where reasonable — don't squash them out of existence.
- Be kind in comments and reviews. People put real effort into their PRs, even the ones that didn't quite land.

A culture where contributors help each other ship is worth more than any single PR. Be generous with thanks.

## Feature Contributions

We actively manage the core Paperclip feature roadmap.

Uncoordinated feature PRs against the core product may be closed, even when the implementation is thoughtful and high quality. That is about roadmap ownership, product coherence, and long-term maintenance commitment, not a judgment about the effort.

If you want to contribute a feature:

- Check [ROADMAP.md](ROADMAP.md) first
- Start the discussion in Discord -> `#dev` before writing code
- If the idea fits as an extension, prefer building it with the [plugin system](doc/plugins/PLUGIN_SPEC.md)
- If you want to show a possible direction, reference implementations are welcome as feedback, but they generally will not be merged directly into core

Bugs, docs improvements, and small targeted improvements are still the easiest path to getting merged, and we really do appreciate them.

## General Rules (both paths)

- Write clear commit messages
- Keep PR title + description meaningful
- One PR = one logical change (unless it's a small related group)
- Run tests locally first
- Be kind in discussions 😄

## Writing a Good PR message

Write all PR text in Simplified Technical English (ASD-STE100): use short sentences, one instruction per sentence, simple approved vocabulary, and the active voice.

Your PR description must follow the [PR template](.github/PULL_REQUEST_TEMPLATE.md). All sections are required. The "thinking path" at the top explains from the top of the project down to what you fixed. E.g.:

### Thinking Path Example 1:

> - Paperclip is the open source app people use to manage AI agents for work
> - There are many types of adapters for each LLM model provider
> - But LLM's have a context limit and not all agents can automatically compact their context
> - So we need to have an adapter-specific configuration for which adapters can and cannot automatically compact their context
> - This pull request adds per-adapter configuration of compaction, either auto or paperclip managed
> - That way we can get optimal performance from any adapter/provider in Paperclip

### Thinking Path Example 2:

> - Paperclip is the open source app people use to manage AI agents for work
> - But humans want to watch the agents and oversee their work
> - Human users also operate in teams and so they need their own logins, profiles, views etc.
> - So we have a multi-user system for humans
> - But humans want to be able to update their own profile picture and avatar
> - But the avatar upload form wasn't saving the avatar to the file storage system
> - So this PR fixes the avatar upload form to use the file storage service
> - The benefit is we don't have a one-off file storage for just one aspect of the system, which would cause confusion and extra configuration

Then have the rest of your normal PR message after the Thinking Path.

This should include details about what you did, why you did it, why it matters & the benefits, how we can verify it works, and any risks.

Questions? Just ask in #dev — we're happy to help.

Happy hacking!
