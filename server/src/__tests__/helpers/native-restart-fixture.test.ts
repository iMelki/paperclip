import { issues } from "@paperclipai/db";
import { inArray } from "drizzle-orm";
import { expect, it } from "vitest";
import { describeEmbeddedPostgres, nativeRestartFixture } from "./native-restart.js";

describeEmbeddedPostgres("native restart fixture", () => {
  const { seedRun } = nativeRestartFixture();

  it("seeds a run again for a test that starts a second time", async () => {
    const first = await seedRun("SECOND-TRY");
    const second = await seedRun("SECOND-TRY");
    const rows = await second.db.select({ id: issues.id, identifier: issues.identifier }).from(issues)
      .where(inArray(issues.id, [first.issueId, second.issueId]));
    expect(rows.map((row) => row.identifier).sort()).toEqual(["NRR-SECOND-TRY", "NRR-SECOND-TRY-TRY-2"]);
  });
});
