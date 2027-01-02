import dns, { lookup as namedLookup } from "node:dns";
import { lookup as namedPromiseLookup } from "node:dns/promises";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refuseReservedNames } from "./reserved-names.js";

describe("refuseReservedNames", () => {
  // Stands in for a machine whose resolver has an address for every name.
  const everyName = vi.fn((_name: string, _options: unknown, callback: (error: null, address: string, family: number) => void) =>
    callback(null, "198.18.0.7", 4));
  const original = { lookup: dns.lookup, promise: dns.promises.lookup };
  let undo: () => void;

  beforeEach(() => {
    dns.lookup = everyName as unknown as typeof dns.lookup;
    dns.promises.lookup = (async () => ({ address: "198.18.0.7", family: 4 })) as unknown as typeof dns.promises.lookup;
    undo = refuseReservedNames();
  });
  afterEach(() => {
    undo();
    dns.lookup = original.lookup;
    dns.promises.lookup = original.promise;
  });

  it.each(["paperclip.fixture.test", "qa-nonexistent.invalid", "mail.example", "TEST", "host.test."])("finds nothing for %s", async (name) => {
    const missing = { code: "ENOTFOUND", syscall: "getaddrinfo", hostname: name };
    await expect(namedPromiseLookup(name)).rejects.toMatchObject(missing);
    await expect(new Promise((resolve, reject) => namedLookup(name, { all: true }, (error, found) => error ? reject(error) : resolve(found))))
      .rejects.toMatchObject(missing);
    expect(everyName).not.toHaveBeenCalled();
  });

  it.each(["example.com", "latest.dev", "contest", "test.internal"])("leaves %s to the machine's resolver", async (name) => {
    await expect(namedPromiseLookup(name)).resolves.toMatchObject({ address: "198.18.0.7" });
    await expect(promisify(dns.lookup)(name, {})).resolves.toBeDefined();
  });

  it("puts the resolver back", async () => {
    undo();
    await expect(namedPromiseLookup("paperclip.fixture.test")).resolves.toMatchObject({ address: "198.18.0.7" });
  });
});
