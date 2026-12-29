import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as generated from "./generated-profiles.js";

const manifest = JSON.parse(readFileSync(new URL("../../../acpx-profiles.json", import.meta.url), "utf8")) as {
  profiles: Record<string, { commandDigest: string }>;
};

describe("generated ACPX profiles", () => {
  it("carry the release manifest's executable fingerprints", () => {
    const source = JSON.stringify(generated);
    for (const profile of Object.values(manifest.profiles)) expect(source).toContain(profile.commandDigest);
  });

  it("name the installed Codex ACP executable, which this repository patches", () => {
    const manifestPath = createRequire(import.meta.url).resolve("@agentclientprotocol/codex-acp/package.json");
    const installed = JSON.parse(readFileSync(manifestPath, "utf8")) as { bin: Record<string, string> };
    const executable = readFileSync(resolve(dirname(manifestPath), installed.bin["codex-acp"]!));
    expect(manifest.profiles.codex!.commandDigest).toBe(`sha256:${createHash("sha256").update(executable).digest("hex")}`);
  });
});
