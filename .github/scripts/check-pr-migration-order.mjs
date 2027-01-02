#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MIGRATIONS_DIRECTORY = 'packages/db/src/migrations/';
const MIGRATION_FILE_PATTERN = /^packages\/db\/src\/migrations\/(\d{4})_[^/]+\.sql$/;

// Four upstream migrations from the 2026-12-24 upstream sync (#339). The fork
// had moved upstream's earlier files up by four, so its target branch already
// used these numbers. The owner let exactly these four files through on
// 2026-12-28. Databases are not affected, because the migrator finds applied
// migrations by their content and not by their number. Do not add to this list
// without the owner's approval.
export const ORDER_EXEMPT_MIGRATIONS = new Set([
  '0231_remove_app_connection_wide_includes',
  '0232_fixed_hannibal_king',
  '0233_living_dreaming_celestial',
  '0234_provider_trace_records',
].map((name) => `${MIGRATIONS_DIRECTORY}${name}.sql`));

// Upstream migrations from the 2026-12-24 upstream sync (#339) that the
// "safe while the previous release is still running" rule refuses. Upstream
// wrote them before it added the rule at 0468 and does not check them either.
// The rule serves a cloud that runs two releases at once. This fork runs one,
// so Paperclip has to be stopped while these are applied. The owner approved
// exactly these 116 files on 2026-12-29. Do not add to this list without the
// owner's approval.
// One plain name per line: quoted and comma separated, 0291's file name looks
// like a secret to the secret scan.
const compatibilityExemptNames = `
0231_remove_app_connection_wide_includes
0232_fixed_hannibal_king
0233_living_dreaming_celestial
0235_heartbeat_run_event_sequence_uniqueness
0236_remove_cheap_model_profiles
0239_sturdy_santa_claus
0244_organic_meltdown
0245_misty_nightshade
0247_even_moon_knight
0249_fast_silverclaw
0251_narrow_mastermind
0254_military_calypso
0255_previous_captain_america
0256_married_king_cobra
0257_bizarre_the_hunter
0258_typical_sauron
0259_tan_chat
0260_chat_interaction_wakeup_idempotency
0261_faulty_iceman
0262_lying_avengers
0263_nebulous_iron_lad
0264_cynical_hellcat
0265_chat_interaction_wakeup_provenance
0266_brave_living_mummy
0269_fearless_young_avengers
0270_harsh_queen_noir
0272_light_kate_bishop
0274_agent_chat
0275_easy_dragon_man
0276_hard_mandroid
0277_uneven_lady_deathstrike
0280_unique_genesis
0285_heavy_oracle
0288_glorious_jamie_braddock
0289_drop_user_keyboard_shortcuts
0290_browser_use_cloud
0291_conscious_secret_warriors
0294_chilly_marvel_apes
0298_connection_agent_instructions
0300_chunky_chamber
0306_familiar_titania
0307_cool_naoko
0309_loving_the_hood
0312_easy_eternity
0313_private_task_access
0314_private_task_draft_assets
0315_rapid_emma_frost
0316_premium_slayback
0317_messy_famine
0319_heavy_captain_midlands
0320_daily_onslaught
0322_reflective_kree
0324_long_franklin_storm
0325_aberrant_machine_man
0329_free_wolf_cub
0330_spooky_white_tiger
0331_panoramic_spyke
0333_normal_wild_pack
0334_rare_slipstream
0335_absurd_bulldozer
0336_big_crystal
0339_luxuriant_iron_monger
0340_open_warlock
0341_abnormal_bucky
0343_new_mentor
0344_wide_blue_marvel
0346_cloudy_whiplash
0347_flippant_imperial_guard
0348_agent_skill_runtime_hooks
0353_skinny_gamma_corps
0354_agent_connection_assignment_hooks
0355_agent_tool_definition_hooks
0356_agent_connector_access_hooks
0358_issue_assignment_status_version
0359_commentary_view_human_defaults
0360_retained_workspace_recovery_index
0361_mighty_dracula
0362_large_roughhouse
0363_steady_storm
0364_clear_maria_hill
0365_naive_shatterstar
0366_superb_adam_warlock
0367_noisy_lilandra
0369_late_logan
0370_flimsy_lord_tyger
0371_furry_red_shift
0372_mature_the_initiative
0374_rare_wolfpack
0375_short_mercury
0376_clear_committed_native_recovery_state
0377_clear_settled_native_run_process_identity
0378_environment_skill_runtime_hooks
0379_white_giant_girl
0396_tan_paladin
0415_zippy_zemo
0416_salty_domino
0419_slippery_impossible_man
0423_agent_config_read_defaults
0427_ordinary_xavin
0428_retained_admitted_project_sets
0433_workspace_defaults
0434_brave_leo
0435_premium_puff_adder
0437_workable_oracle
0440_flippant_the_leader
0443_native_warm_follow_up_default
0444_github_access_refresh_runtime_bookkeeping
0445_native_accepted_result_lease_index
0446_native_lease_holder
0450_petite_frightful_four
0452_secret_proposal_secret_cascade
0462_plugin_lifecycle_resource_cursors
0464_project_environment
0465_better_auth_account_identity
0466_drop_project_environment
0467_fair_human_torch
`;

export const COMPATIBILITY_EXEMPT_MIGRATIONS = new Set(
  compatibilityExemptNames.trim().split('\n').map((name) => `${MIGRATIONS_DIRECTORY}${name}.sql`),
);

function parseMigration(file) {
  const match = file.match(MIGRATION_FILE_PATTERN);
  return match ? { file, number: Number.parseInt(match[1], 10) } : null;
}

function formatMigrationNumber(number) {
  return String(number).padStart(4, '0');
}

export function checkMigrationOrder(baseMigrationFiles, prMigrationFiles) {
  const invalidFiles = [...baseMigrationFiles, ...prMigrationFiles]
    .filter((file) => !parseMigration(file));

  if (invalidFiles.length > 0) {
    return {
      passed: false,
      message: [
        'Migration SQL files must start with a 4-digit number:',
        ...invalidFiles.map((file) => `- ${file}`),
      ].join('\n'),
    };
  }

  if (prMigrationFiles.length === 0) {
    return { passed: true, message: 'No new migrations in this PR.' };
  }

  const baseMigrations = baseMigrationFiles.map(parseMigration);
  const prMigrations = prMigrationFiles.map(parseMigration);
  const latestBaseMigration = baseMigrations.reduce(
    (latest, migration) => migration.number > latest.number ? migration : latest,
    { file: '(none)', number: -1 },
  );
  const outOfOrder = prMigrations.filter(
    (migration) => migration.number <= latestBaseMigration.number
      && !ORDER_EXEMPT_MIGRATIONS.has(migration.file),
  );

  if (outOfOrder.length === 0) {
    return {
      passed: true,
      message: [
        `All new migrations follow ${latestBaseMigration.file}.`,
        ...prMigrationFiles
          .filter((file) => ORDER_EXEMPT_MIGRATIONS.has(file))
          .map((file) => `Exempt from the number order by the owner: ${file}`),
      ].join('\n'),
    };
  }

  const nextNumber = formatMigrationNumber(latestBaseMigration.number + 1);
  return {
    passed: false,
    message: [
      `The target branch already contains migrations through ${latestBaseMigration.file}.`,
      'This PR adds migration numbers that would be inserted into or collide with that history:',
      ...outOfOrder.map((migration) => `- ${migration.file}`),
      '',
      `Update from the target branch, then renumber this PR's migrations starting at ${nextNumber}`,
      'in their intended order. Keep each SQL filename, matching meta snapshot, and',
      'packages/db/src/migrations/meta/_journal.json entry aligned, then push again.',
      'Migration numbers are append-only and cannot reuse a number already present on the target branch.',
    ].join('\n'),
  };
}

/**
 * Judges whether the migrations a PR adds can be applied while the previous
 * release is still running. `unknown` or `requires_staging` without an
 * in-file override fails.
 */
export async function checkMigrationCompatibility(migrations, { priorMigrationSql, executorSource } = {}) {
  // Type-stripped by Node: the policy job runs before dependencies are installed.
  const { checkNewMigrationCompatibility, parseNonTransactionalMigrations } = await import(
    new URL('../../packages/db/src/migration-compatibility.ts', import.meta.url).href
  );
  // `executorSource` is the text of packages/db/src/client.ts. It names the
  // migrations that run outside a transaction, which CONCURRENTLY needs.
  const nonTransactionalMigrations = executorSource === undefined
    ? undefined
    : parseNonTransactionalMigrations(executorSource);
  if (nonTransactionalMigrations === null) {
    return {
      passed: false,
      errors: ['MIGRATIONS_WITH_TOP_LEVEL_STATEMENTS was not found in packages/db/src/client.ts, so CONCURRENTLY migrations cannot be checked.'],
      notices: [],
    };
  }
  const { passed, errors, notices } = checkNewMigrationCompatibility(migrations, {
    priorMigrationSql,
    nonTransactionalMigrations,
  });
  // Only the verdict about the running release is waived. Every other error, such
  // as CONCURRENTLY inside a transaction, still counts for an exempt file.
  const waived = errors.filter((error) => {
    const verdict = /^(\S+): (?:requires_staging\.|cannot tell whether this migration is safe)/.exec(error);
    return verdict !== null && COMPATIBILITY_EXEMPT_MIGRATIONS.has(verdict[1]);
  });
  const remaining = errors.filter((error) => !waived.includes(error));
  return {
    passed: passed || remaining.length === 0,
    errors: remaining,
    notices: waived.length === 0 ? notices : [
      ...notices,
      `${waived.length} older upstream migrations are exempt by the owner. Stop Paperclip while they are applied.`,
    ],
  };
}

function gitPaths(args) {
  return execFileSync('git', args, { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
}

function escapeWorkflowCommand(message) {
  return message
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
}

async function main() {
  const [baseSha, headSha] = process.argv.slice(2);
  const shaPattern = /^[0-9a-f]{40}$/i;
  if (!shaPattern.test(baseSha ?? '') || !shaPattern.test(headSha ?? '')) {
    console.error('Usage: check-pr-migration-order.mjs <40-character base SHA> <40-character head SHA>');
    process.exit(2);
  }

  const baseMigrationFiles = gitPaths([
    'ls-tree', '-r', '--name-only', '-z', baseSha, '--', MIGRATIONS_DIRECTORY,
  ]).filter((file) => file.endsWith('.sql'));
  const prMigrationFiles = gitPaths([
    'diff', '--name-only', '--diff-filter=A', '-z', `${baseSha}...${headSha}`, '--',
    MIGRATIONS_DIRECTORY,
  ]).filter((file) => file.endsWith('.sql'));
  const result = checkMigrationOrder(baseMigrationFiles, prMigrationFiles);

  if (!result.passed) {
    console.error(
      `::error title=Migration numbers must follow the target branch::${escapeWorkflowCommand(result.message)}`,
    );
    console.error(result.message);
    process.exit(1);
  }
  console.log(result.message);

  if (prMigrationFiles.length === 0) return;
  // The checkout is the merge of the PR into the target branch, so it holds
  // the target branch's migrations and the migrator source.
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const compatibility = await checkMigrationCompatibility(
    [...prMigrationFiles].sort().map((file) => ({
      fileName: file,
      sql: execFileSync('git', ['show', `${headSha}:${file}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }),
    })),
    {
      priorMigrationSql: [...baseMigrationFiles].sort()
        .filter((file) => existsSync(`${root}${file}`))
        .map((file) => readFileSync(`${root}${file}`, 'utf8')),
      executorSource: readFileSync(`${root}packages/db/src/client.ts`, 'utf8'),
    },
  );
  for (const notice of compatibility.notices) {
    console.log(`::notice title=Migration compatibility::${escapeWorkflowCommand(notice)}`);
    console.log(notice);
  }
  for (const error of compatibility.errors) {
    console.error(
      `::error title=Migration is not classified as safe under the running release::${escapeWorkflowCommand(error)}`,
    );
    console.error(error);
  }
  if (!compatibility.passed) process.exit(1);
  console.log('Every new migration is classified for application under the running release.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
