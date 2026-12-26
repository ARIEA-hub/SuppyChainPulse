/**
 * The published page is the one thing outsiders see, so it is held to a few checkable rules:
 * every local link and anchor resolves, every page declares a language and a title, nothing loads
 * from another host, and nothing private or secret-shaped is in it.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SITE = join(process.cwd(), "site");
const pages = readdirSync(SITE).filter((f) => f.endsWith(".html"));
const read = (f: string) => readFileSync(join(SITE, f), "utf8");

describe("published site", () => {
  it("has the pages Pages needs", () => {
    expect(pages).toContain("index.html");
    expect(pages).toContain("404.html");
    expect(existsSync(join(SITE, ".nojekyll"))).toBe(true);
  });

  it.each(pages)("%s declares language, title and viewport", (page) => {
    const html = read(page);
    expect(html).toMatch(/<html lang="[a-z-]+"/);
    expect(html).toMatch(/<title>[^<]{5,}<\/title>/);
    expect(html).toMatch(/name="viewport"/);
  });

  it("has exactly one h1 on the home page, and unique ids", () => {
    const html = read("index.html");
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("resolves every in-page anchor and local file link", () => {
    const html = read("index.html");
    const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    for (const [, href] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      if (href.startsWith("#")) expect(ids.has(href.slice(1)), `anchor ${href}`).toBe(true);
      else if (!/^https?:|^mailto:/.test(href)) expect(existsSync(join(SITE, href)), `file ${href}`).toBe(true);
    }
  });

  it("loads nothing from another host and runs no script", () => {
    for (const page of pages) {
      const html = read(page);
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/(?:src|href)="https?:\/\/(?!ariea-hub\.github\.io)/);
    }
    expect(read("style.css")).not.toMatch(/url\(\s*["']?https?:|@import/i);
  });

  it("contains no email address, key or credential-shaped text", () => {
    for (const file of [...pages, "style.css"]) {
      const text = read(file);
      expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
      expect(text).not.toMatch(/sk-[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{12,}|password\s*[:=]|token\s*=/i);
    }
  });

  it("makes no claim it cannot back up", () => {
    const html = read("index.html").toLowerCase();
    for (const banned of ["testimonial", "trusted by", "customers include", "soc 2", "guarantee", "pricing"]) {
      expect(html, banned).not.toContain(banned);
    }
  });

  it("uses a visible focus style and respects reduced motion", () => {
    const css = read("style.css");
    expect(css).toContain(":focus-visible");
    expect(css).toContain("prefers-reduced-motion");
  });
});
