// One-shot driver for the temporary avatar orphan sweep
// (POST /extensions/v2/moderation/avatars/sweep). Mints a 60s moderator
// assertion the same way the site does and runs dry-run first, then live
// only with --live. Deleted along with the route after the live run.
//
//   API_BASE=https://api.fossbilling.net \
//   ASSERTION_SIGNING_SECRET=... MODERATOR_USER_ID=... \
//   node scripts/sweep-avatars.ts [--live] [--older-than-days N]
import { createHmac } from "node:crypto";

const [, , ...args] = process.argv;
const live = args.includes("--live");
const flagIndex = args.findIndex((arg) => arg === "--older-than-days");
const olderThanDaysArg =
  args.find((arg) => arg.startsWith("--older-than-days="))?.split("=")[1] ??
  (flagIndex >= 0 ? args[flagIndex + 1] : undefined);
const olderThanDays = olderThanDaysArg ? Number(olderThanDaysArg) : 7;

const apiBase = process.env.API_BASE;
const secret = process.env.ASSERTION_SIGNING_SECRET;
const sub = process.env.MODERATOR_USER_ID;
if (!apiBase || !secret || !sub) {
  throw new Error(
    "Set API_BASE, ASSERTION_SIGNING_SECRET and MODERATOR_USER_ID"
  );
}
if (
  !Number.isInteger(olderThanDays) ||
  olderThanDays < 1 ||
  olderThanDays > 30
) {
  throw new Error("--older-than-days must be an integer from 1 to 30");
}

function base64url(input: string): string {
  return Buffer.from(input).toString("base64url");
}

function mintAssertion(): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({
      sub,
      iat: now,
      exp: now + 60,
      iss: "fossbilling-extensions",
      aud: "fossbilling-api/extensions-v2",
      purpose: "user-authentication",
      ver: 1
    })
  );
  const signature = createHmac("sha256", secret as string)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

interface SweepResult {
  dry_run: boolean;
  listed: number;
  referenced: number;
  orphans: string[];
  deleted: string[];
  failed: string[];
}

async function sweep(dryRun: boolean): Promise<SweepResult> {
  const response = await fetch(
    `${apiBase?.replace(/\/$/, "")}/extensions/v2/moderation/avatars/sweep`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${mintAssertion()}`
      },
      body: JSON.stringify({
        dry_run: dryRun,
        older_than_days: olderThanDays
      })
    }
  );
  const body = (await response.json().catch(() => null)) as unknown;
  if (!response.ok) {
    throw new Error(
      `Sweep ${dryRun ? "dry-run" : "live"} failed: ${response.status} ${JSON.stringify(body)}`
    );
  }
  return (body as { result: SweepResult }).result;
}

const dry = await sweep(true);
console.log(
  `dry-run: listed ${dry.listed}, referenced ${dry.referenced}, orphans ${dry.orphans.length}`
);
for (const key of dry.orphans) console.log(`  orphan ${key}`);
if (!live) {
  console.log("Pass --live to delete the keys above.");
} else if (dry.orphans.length === 0) {
  console.log("Nothing to delete.");
} else {
  const result = await sweep(false);
  console.log(
    `live: deleted ${result.deleted.length}, failed ${result.failed.length}`
  );
  for (const key of result.deleted) console.log(`  deleted ${key}`);
  for (const key of result.failed) console.log(`  FAILED ${key}`);
  if (result.failed.length > 0) process.exitCode = 1;
}
