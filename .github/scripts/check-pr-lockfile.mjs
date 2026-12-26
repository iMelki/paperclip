#!/usr/bin/env node
/**
 * check-pr-lockfile.mjs
 * Advisory check that lock content was not edited by hand. `pr-trusted.yml` enforces the
 * same rule with `lockfile-trust.mjs`, which also verifies Dependabot commit signatures.
 * Export: checkLockfile(files, prAuthor, prBranch, prBase) → { passed, failures }
 */
import { fileURLToPath } from 'node:url';
import { DEPENDABOT_LOGIN, isRefreshPrAuthor, LOCKFILES, REFRESH_BRANCH, REPORT_LOCK_FILES } from './lockfile-trust.mjs';

export function checkLockfile(files, prAuthor, prBranch, prBase = '') {
  const changed = files.map(f => f.filename);
  const lockfilesChanged = changed.filter(f => LOCKFILES.includes(f));
  const proofChanged = changed.filter(f => REPORT_LOCK_FILES.includes(f));
  if (lockfilesChanged.length === 0 && proofChanged.length === 0) return { passed: true, failures: [] };

  // Fork: the refresh workflow can also target a non-default base and then uses
  // `chore/refresh-lockfile-<base>`; it must match the PR's own base exactly.
  const isRefreshBranch = prBranch === REFRESH_BRANCH ||
    (prBase !== '' && prBranch === `${REFRESH_BRANCH}-${prBase}`);
  if (isRefreshPrAuthor(prAuthor) && isRefreshBranch) return { passed: true, failures: [] };
  if (prAuthor === DEPENDABOT_LOGIN && proofChanged.length === 0) return { passed: true, failures: [] };

  const edited = [...lockfilesChanged, ...proofChanged].map(f => `\`${f}\``).join(', ');
  return {
    passed: false,
    failures: [
      `You have changes to ${edited} — \`pr.yml\` will hard-fail this PR because only the lockfile refresh workflow and Dependabot may change lock content. ` +
      'To fix: run `pnpm install` locally, exclude the lockfile from your commit, push again. ' +
      'Use the Refresh Lockfile workflow with the ref and base inputs set to the target branch.',
    ],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = JSON.parse(process.env.PR_FILES ?? '[]');
  const result = checkLockfile(
    files, process.env.PR_AUTHOR ?? '', process.env.PR_BRANCH ?? '', process.env.PR_BASE_REF ?? ''
  );
  console.log(JSON.stringify(result));
  process.exit(result.passed ? 0 : 1);
}
