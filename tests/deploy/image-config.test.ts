/**
 * Facts about the production image and compose file that broke a deployment once and are cheap to
 * keep true: the worker must be able to write the directory the file email provider writes to, and
 * the build context must not carry local backups or state.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (f: string) => readFileSync(join(process.cwd(), f), "utf8");

describe("production image and compose", () => {
  it("creates the outbox owned by the worker user, in the worker stage", () => {
    const dockerfile = read("Dockerfile");
    const worker = dockerfile.slice(dockerfile.indexOf("AS worker"));
    expect(worker).toMatch(/mkdir -p \/app\/outbox\s*&&\s*chown worker:nodejs \/app\/outbox/);
    // Ownership must be set before the process drops to that user.
    expect(worker.indexOf("chown worker:nodejs /app/outbox")).toBeLessThan(worker.indexOf("USER worker"));
  });

  it("mounts a persistent outbox on every worker", () => {
    const compose = read("docker-compose.prod.yml");
    expect(compose).toMatch(/x-worker:[\s\S]*?volumes:\s*\r?\n(?:\s*#[^\n]*\n)*\s*- outbox:\/app\/outbox/);
    expect(compose).toMatch(/^volumes:\s*\r?\n\s*outbox:/m);
  });

  it("keeps backups, outbox and local tooling out of the build context", () => {
    const ignore = read(".dockerignore").split(/\r?\n/);
    for (const entry of [".env", ".git", ".backup-*", "backups-copy", ".claude", "outbox"]) {
      expect(ignore, entry).toContain(entry);
    }
  });
});
