import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (name: string) => readFileSync(path.join(repoRoot, ".github", "workflows", name), "utf8");
const jobsOf = (workflow: string) => Object.fromEntries(workflow.slice(workflow.indexOf("\njobs:\n")).split(/\n(?= {2}[a-z_-]+:\n)/).slice(1)
  .map((text) => [/^ {2}([a-z_-]+):/.exec(text)![1], text]));
const permissions = (job: string) =>
  [.../\n {4}permissions:\n((?: {6}.+\n)+)/.exec(job)![1].matchAll(/^ {6}([a-z-]+): (\w+)/gm)].map((match) => `${match[1]}: ${match[2]}`);
const steps = (job: string) => job.slice(job.indexOf("\n    steps:\n")).split(/\n(?= {6}- )/).slice(1);
const scripts = (text: string) => [...text.matchAll(/^( +)run: (\|\n((?:\1 {2,}.*\n|\n)+)|.+\n)/gm)].map((match) => match[3] ?? match[2]);
const registryWrite = /docker\/login-action|skopeo|imagetools create|actions\/attest|--push|push=true|cache-to/;

function expectPinnedAndExpressionFree(text: string) {
  const uses = [...text.matchAll(/^\s*(?:- )?uses: (\S+)/gm)].map((match) => match[1]);
  expect(uses.length).toBeGreaterThanOrEqual(3);
  for (const action of uses) expect(action).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
  const shell = scripts(text);
  expect(shell.length).toBeGreaterThanOrEqual(2);
  for (const script of shell) expect(script).not.toContain("${{");
}

const named = (job: string, name: string) => {
  const found = steps(job).filter((step) => step.startsWith(`      - name: ${name}\n`));
  expect(found, name).toHaveLength(1);
  return found[0];
};
const shell = (step: string) => scripts(`${step}\n`)[0].trimEnd();
const condition = (text: string, indent: number) => new RegExp(`^ {${indent}}if: (.+)$`, "m").exec(text)?.[1] ?? "";
function runStep(step: string, env: Record<string, string>, stubs: Record<string, string>) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "docker-runner-workflows-"));
  try {
    for (const [name, body] of Object.entries(stubs)) writeFileSync(path.join(directory, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    for (const file of ["output", "summary", "calls"]) writeFileSync(path.join(directory, file), "");
    const run = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", shell(step)], {
      cwd: directory,
      encoding: "utf8",
      env: {
        PATH: `${directory}${path.delimiter}${process.env.PATH}`, RUNNER_TEMP: directory, CALLS: path.join(directory, "calls"),
        GITHUB_OUTPUT: path.join(directory, "output"), GITHUB_STEP_SUMMARY: path.join(directory, "summary"), ...env,
      },
    });
    const text = (file: string) => readFileSync(path.join(directory, file), "utf8");
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, output: text("output"), calls: text("calls").trimEnd().split("\n").filter(Boolean) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
function outputs(text: string) {
  const values: Record<string, string> = {};
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const block = /^([a-z_]+)<<(.+)$/.exec(lines[index]);
    if (block) {
      const end = lines.indexOf(block[2], index + 1);
      values[block[1]] = lines.slice(index + 1, end).join("\n");
      index = end;
    } else if (lines[index].includes("=")) {
      values[lines[index].slice(0, lines[index].indexOf("="))] = lines[index].slice(lines[index].indexOf("=") + 1);
    }
  }
  return values;
}
function listInputs(step: string, source: string, resolved: Record<string, string>) {
  const rendered = `${step}\n`.replace(new RegExp(`\\$\\{\\{ ${source.replaceAll(".", "\\.")}\\.([a-z_]+) \\}\\}`, "g"), (_match, name: string) =>
    (resolved[name] ?? "").split("\n").join(`\n${" ".repeat(12)}`));
  const list = (input: string) => {
    const found = new RegExp(`^ {10}${input}: (?:\\|\\n((?: {12}.*\\n)+)|(.*)\\n)`, "m").exec(rendered);
    return (found?.[1] ?? found?.[2] ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  };
  return { buildArgs: list("build-args"), buildContexts: list("build-contexts"), labels: list("labels") };
}
const IMAGE = `ghcr.io/paperclipai/paperclip-runner@sha256:${"c".repeat(64)}`;
const INPUTS = "1".repeat(64);
const LABELS = `io.paperclip.runner.image=${IMAGE}\nio.paperclip.runner.inputs-digest=${INPUTS}`;
const BUILD_ARGS = `PAPERCLIP_RUNNER_EXPECT_INPUTS_DIGEST=${INPUTS}`;
const published = { mode: "published", inputs_digest: INPUTS, build_contexts: `runner-artifacts=docker-image://${IMAGE}`, labels: LABELS, build_args: BUILD_ARGS };
const canonical = "github.repository == 'paperclipai/paperclip' && github.repository_id == '1170821064'";
const VERIFY = "Verify the attestation of the Runner image";

describe("the merge-queue build's Runner image in docker-merge-group.yml", () => {
  const workflow = read("docker-merge-group.yml");
  const jobs = jobsOf(workflow);
  const resolver = jobs.runner_image;
  const buildJob = jobs.build;
  const buildInputs = (resolved: Record<string, string>) =>
    listInputs(named(buildJob, "Build image archive"), "needs.runner_image.outputs", resolved);
  const inlineBuild = {
    buildArgs: [
      "PAPERCLIP_BUILD_VERSION=${{ steps.build-version.outputs.version }}",
      "PAPERCLIP_BUILD_COMMIT=${{ github.sha }}",
      "PAPERCLIP_MACOS_RUNTIME_INPUTS_DIGEST=${{ needs.macos_runner_runtime.outputs.inputs_digest }}",
      "CLI_TOOLS_CACHE_EPOCH=${{ steps.tools-epoch.outputs.epoch }}",
    ],
    buildContexts: [],
    labels: ["${{ steps.meta.outputs.labels }}"],
  };

  it("gates resolution to canonical master merge groups when RUNNER_IMAGE_CONSUME_ENABLED is true and stays read-only", () => {
    expect(condition(resolver, 4)).toBe(
      `vars.RUNNER_IMAGE_CONSUME_ENABLED == 'true' && ${canonical} && github.event.merge_group.base_ref == 'refs/heads/master'`,
    );
    expect(permissions(resolver)).toEqual(["contents: read", "actions: read", "attestations: read"]);
    expect(resolver).toContain("\n    continue-on-error: true\n");
    expect(resolver).toContain("persist-credentials: false");
    expect(resolver).not.toMatch(/docker buildx|setup-buildx/);
    expect(resolver).not.toMatch(registryWrite);
    expectPinnedAndExpressionFree(resolver);
    // Non-blocking lookup in the merge queue: never passes --wait.
    expect(named(resolver, "Find the published Runner image of these inputs")).not.toContain("--wait");
  });

  it("hands build only attested published outputs and falls back cleanly on inline or failed attestation", () => {
    const declared = /\n {4}outputs:\n((?: {6}.+\n)+)/.exec(resolver)![1].trimEnd().split("\n").map((line) => line.trim());
    expect(declared).toEqual([
      "mode: ${{ steps.verify.outputs.mode || 'inline' }}",
      "inputs_digest: ${{ steps.verify.outputs.inputs_digest }}",
      "build_contexts: ${{ steps.verify.outputs.build_contexts }}",
      "labels: ${{ steps.verify.outputs.labels }}",
      "build_args: ${{ steps.verify.outputs.build_args }}",
    ]);

    const verify = named(resolver, VERIFY);
    expect(condition(verify, 8)).toBe("steps.resolve.outputs.mode == 'published'");
    const env = { IMAGE, INPUTS_DIGEST: INPUTS, LABELS, BUILD_ARGS, GH_TOKEN: "token-for-the-test" };
    const gh = (status: number) => ({ gh: `printf '%s\\n' "$*" >> "$CALLS"\nexit ${status}` });

    const verified = runStep(verify, env, gh(0));
    expect(verified.status, verified.stderr).toBe(0);
    expect(outputs(verified.output)).toEqual(published);
    expect(verified.stdout).not.toContain("::warning");

    for (const status of [1, 4]) {
      const refused = runStep(verify, env, gh(status));
      expect(refused.status, refused.stderr).toBe(1);
      expect(refused.output).toBe("");
      expect(refused.stdout).toContain("::warning title=Runner image not verified::");
    }

    expect(buildInputs({})).toEqual(inlineBuild);
    expect(buildInputs({ mode: "inline" })).toEqual(inlineBuild);
    expect(buildInputs(published)).toEqual({
      buildArgs: [...inlineBuild.buildArgs, BUILD_ARGS],
      buildContexts: [`runner-artifacts=docker-image://${IMAGE}`],
      labels: [...inlineBuild.labels, ...LABELS.split("\n")],
    });
  });

  it("records the attested Runner inputs digest for master promotion verification", () => {
    expect(condition(named(buildJob, "Refresh lockfile for Docker build context"), 8)).toBe("needs.runner_image.outputs.mode != 'published'");
    const record = named(buildJob, "Record the verified image");
    expect(record).toContain("RUNNER_INPUTS_DIGEST: ${{ needs.runner_image.outputs.inputs_digest }}");
    expect(record).toContain('--runner-inputs-digest "$RUNNER_INPUTS_DIGEST"');
  });
});

describe("the pull-request check of the application image's Runner path", () => {
  const workflow = read("docker-app-check.yml");
  const jobs = jobsOf(workflow);

  it("bounds every image build and exports nothing from it", () => {
    const building = steps(jobs.runner_path).filter((step) => step.includes("docker buildx build"));
    expect(building).toHaveLength(1);
    expect(building[0]).toMatch(/^ {8}timeout-minutes: \d+$/m);
    expect(building[0].match(/--output /g)).toEqual(["--output "]);
    expect(building[0]).toContain("--output type=cacheonly");
  });
});
