/**
 * Check a deployment's configuration, or start one.
 *
 *   npm run preflight                                     # check the current environment
 *   npm run preflight -- --init=.env.production --operator=Amit
 *
 * `--init` writes a new file from deploy/env.production.example with freshly generated secrets. It
 * never overwrites, and never prints a secret: read the file to get the sign-in token.
 *
 * Exit codes: 0 may start, 2 blocked.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { preflight } from "@/lib/deploy/preflight";

const flag = (name: string): string | undefined => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);

function init(path: string, operator: string): void {
  if (!/^[A-Za-z][A-Za-z0-9 ._-]{0,40}$/.test(operator)) throw new Error("--operator must be a plain name.");
  const secret = (): string => randomBytes(32).toString("base64url");
  const generated: Record<string, string> = {
    POSTGRES_PASSWORD: secret(),
    REDIS_PASSWORD: secret(),
    OPERATOR_SESSION_SECRET: secret(),
    OPERATOR_TOKENS: `${operator}:admin=${secret()}`,
    IDENTIFIER_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    OUTREACH_WEBHOOK_SECRET: secret(),
  };
  const filled = readFileSync("deploy/env.production.example", "utf8")
    .split(/\r?\n/)
    .map((line) => {
      const name = line.split("=")[0];
      return Object.hasOwn(generated, name) ? `${name}=${generated[name]}` : line;
    })
    .join("\n");
  // "wx": fail rather than replace a file that may hold the only copy of an encryption key.
  writeFileSync(path, filled, { flag: "wx", mode: 0o600 });
  console.log(`Wrote ${path}. Set DOMAIN, then keep a copy of IDENTIFIER_ENCRYPTION_KEY somewhere that is not this server.`);
}

const target = flag("init");
if (target !== undefined) {
  init(target, flag("operator") ?? "Operator");
} else {
  const findings = preflight(process.env);
  for (const finding of findings) console.log(`${finding.level.padEnd(8)} ${finding.setting} ${finding.message}`);
  const blockers = findings.filter((finding) => finding.level === "blocker").length;
  console.log(blockers === 0 ? "Preflight passed." : `Preflight blocked: ${blockers} setting(s) to fix.`);
  process.exitCode = blockers === 0 ? 0 : 2;
}
