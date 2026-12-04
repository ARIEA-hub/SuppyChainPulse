/**
 * Guard for a real mistake: a test once passed vacuously because it swallowed its own insert error,
 * so a broken fixture looked like a green test.
 *
 * Capturing an error to assert on it (`.catch((error) => error)`) is fine. Throwing it away is not:
 * an empty catch block, or a catch that turns the error into nothing.
 *
 * This reads the test sources as text. It will not catch every way of ignoring an error; it catches
 * the shapes that caused the mistake and their obvious relatives.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const TESTS = join(__dirname, "..");
const SELF = "meta";

const SWALLOWS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "catch handler that discards the error", pattern: /\.catch\(\s*(?:async\s*)?(?:\([^()]*\)|\w+)\s*=>\s*(?:\{\s*\}|undefined\b|null\b|false\b|void 0)\s*,?\s*\)/ },
  { name: "empty catch block", pattern: /\bcatch\s*(?:\([^()]*\))?\s*\{(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*\}/ },
];

export function findSwallowed(source: string): string[] {
  return SWALLOWS.filter(({ pattern }) => pattern.test(source)).map(({ name }) => name);
}

function testSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === SELF ? [] : testSources(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("tests do not swallow errors", () => {
  it("the detector recognises the shapes it is meant to catch", () => {
    for (const bad of [
      "await pool.query(sql).catch(() => {});",
      "await pool.query(sql).catch(() => undefined);",
      "await insert().catch((error: unknown) => null);",
      "await insert().catch(e => false)",
      "try { await insert(); } catch {}",
      "try { await insert(); } catch (error) {\n  // fine to ignore\n}",
    ]) {
      expect(findSwallowed(bad), bad).not.toEqual([]);
    }
  });

  it("the detector leaves error capture and real handling alone", () => {
    for (const good of [
      "const failure = await run().catch((error: unknown) => error);",
      "try { await run(); } catch (error) { throw new Error(`setup failed: ${error}`); }",
      "await expect(run()).rejects.toThrow(/nope/);",
    ]) {
      expect(findSwallowed(good), good).toEqual([]);
    }
  });

  it("finds the test sources it is supposed to scan", () => {
    // Without this, a wrong directory would make the next test pass vacuously: the mistake itself.
    expect(testSources(TESTS).length).toBeGreaterThan(50);
  });

  it("no test file discards an error", () => {
    const offenders = testSources(TESTS).flatMap((path) =>
      findSwallowed(readFileSync(path, "utf8")).map((name) => `${relative(TESTS, path)}: ${name}`),
    );
    expect(offenders).toEqual([]);
  });
});
