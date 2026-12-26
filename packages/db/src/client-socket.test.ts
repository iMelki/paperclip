import net from "node:net";
import { describe, expect, it } from "vitest";
import { __createSingleSocketProviderForTests } from "./client.js";

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener address");
  return address.port;
}

async function close(server: net.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

describe("single-socket PostgreSQL identity provider", () => {
  it("refuses a second allocation after destroying its first socket", async () => {
    const accepted: net.Socket[] = [];
    const server = net.createServer((socket) => {
      accepted.push(socket);
      socket.on("error", () => {});
    });
    const port = await listen(server);
    const provider = __createSingleSocketProviderForTests(`postgres://127.0.0.1:${port}/postgres`);

    try {
      const first = await provider.provide();
      expect(first.connecting).toBe(false);
      expect(accepted).toHaveLength(1);
      provider.destroy();
      await expect(provider.provide()).rejects.toThrow("Refusing to reconnect");
      expect(accepted).toHaveLength(1);
    } finally {
      provider.destroy();
      accepted.forEach((socket) => socket.destroy());
      await close(server);
    }
  });

  it("refuses allocation after aborting before the first connection", async () => {
    const server = net.createServer();
    const port = await listen(server);
    const provider = __createSingleSocketProviderForTests(`postgres://127.0.0.1:${port}/postgres`);

    try {
      provider.destroy();
      await expect(provider.provide()).rejects.toThrow("Refusing to reconnect");
      expect(provider.isClosed()).toBe(true);
    } finally {
      provider.destroy();
      await close(server);
    }
  });

  it("refuses TLS URL options instead of losing the raw-socket close guard", () => {
    expect(() => __createSingleSocketProviderForTests(
      "postgres://127.0.0.1:5432/postgres?sslmode=require",
    )).toThrow("does not support TLS connection options");
  });

  it("refuses inherited PGSSL settings that could upgrade the guarded raw socket", () => {
    const previous = process.env.PGSSL;
    process.env.PGSSL = "require";
    try {
      expect(() => __createSingleSocketProviderForTests("postgres://127.0.0.1:5432/postgres"))
        .toThrow("does not support inherited PGSSL settings");
    } finally {
      if (previous === undefined) delete process.env.PGSSL;
      else process.env.PGSSL = previous;
    }
  });
});
