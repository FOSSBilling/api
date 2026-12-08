import { UUID_V7 } from "./db-fixtures";
import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:workers";
import { wrapD1WithHook } from "./db-interceptor";
import {
  setupExtensionsV2Tests,
  db,
  authHeaders,
  post,
  sampleCreate
} from "./harness";
import {
  insertUser,
  insertDeveloper,
  insertExtension,
  insertDeveloperClaim,
  getExtension,
  bumpDeveloperOwnership
} from "./db-fixtures";

// Hoisted so no v2 suite can make a real GitHub call. harness.ts applies the
// default "not found" behaviour in beforeEach and documents why.
vi.mock("../../../../src/lib/github-app", async () =>
  (await import("../../../mocks/octokit")).githubClientMock()
);

vi.mock("@octokit/request", async () =>
  (await import("../../../mocks/octokit")).octokitRequestMock()
);

setupExtensionsV2Tests();

const MXROUTE_ENV = {
  EXTENSIONS_EMAIL_PROVIDER: "mxroute",
  EXTENSIONS_EMAIL_FROM: "extensions@fossbilling.org",
  EXTENSIONS_EMAIL_SERVER: "tuesday.mxrouting.net",
  EXTENSIONS_EMAIL_USERNAME: "extensions@fossbilling.org",
  EXTENSIONS_EMAIL_PASSWORD: "secret"
};

type EmailEnvKey = keyof typeof MXROUTE_ENV;

function setEmailEnv(): void {
  for (const [key, value] of Object.entries(MXROUTE_ENV)) {
    (env as unknown as Record<string, unknown>)[key] = value;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of Object.keys(MXROUTE_ENV) as EmailEnvKey[]) {
    delete (env as unknown as Record<string, unknown>)[key];
  }
});

function stubSmtpApi(payload: unknown = { success: true, message: "sent" }) {
  const calls: Array<{ url: unknown; init: RequestInit }> = [];
  vi.stubGlobal("fetch", (async (url: unknown, init?: RequestInit) => {
    calls.push({ url, init: init as RequestInit });
    return new Response(JSON.stringify(payload), { status: 200 });
  }) as typeof fetch);
  return calls;
}

async function seedLiveExtension(): Promise<void> {
  await insertDeveloper(db, {
    identifier: "new-developer",
    type: "user",
    name: "New Developer",
    url: null,
    owner_user_id: "user-1",
    contact_email: "author@example.com"
  });
  await insertExtension(db, {
    identifier: "live-ext",
    developer_identifier: "new-developer"
  });
}

async function seedPendingClaim(): Promise<void> {
  await insertUser(db, { id: "mod-1", is_moderator: 1 });
  await insertUser(db, { id: "claimant-1", email: "claimant@example.com" });
  await insertDeveloper(db, {
    identifier: "legacy-dev",
    type: "user",
    name: "Legacy",
    url: null,
    owner_user_id: null
  });
  await insertDeveloperClaim(db, {
    id: "claim-1",
    developer_identifier: "legacy-dev",
    claimant_id: "claimant-1"
  });
}

describe("moderation notification emails", () => {
  it("emails the developer contact address on delist", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await seedLiveExtension();
    setEmailEnv();
    const calls = stubSmtpApi();

    const res = await post(
      "/extensions/v2/extensions/live-ext/delist",
      await authHeaders("mod-1"),
      { reason: "Upstream source removed" }
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      result: {
        id: expect.stringMatching(UUID_V7),
        identifier: "live-ext",
        status: "delisted",
        notified: true
      }
    });

    expect(calls).toHaveLength(1);
    expect(String(calls[0].url)).toBe("https://smtpapi.mxroute.com/");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({
      to: "author@example.com",
      from: "extensions@fossbilling.org"
    });
    expect(body.reply_to).toBeUndefined();
    expect(body.subject).toContain("live-ext");
    expect(body.body).toContain("Upstream source removed");
  });

  it("emails the author on relist with the moderator note", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await seedLiveExtension();
    await post(
      "/extensions/v2/extensions/live-ext/delist?notify=false",
      await authHeaders("mod-1"),
      { reason: "Upstream source removed" }
    );
    setEmailEnv();
    const calls = stubSmtpApi();

    const res = await post(
      "/extensions/v2/extensions/live-ext/relist",
      await authHeaders("mod-1"),
      { review_note: "Upstream is back" }
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      result: {
        id: expect.stringMatching(UUID_V7),
        identifier: "live-ext",
        status: "relisted",
        notified: true
      }
    });

    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({
      to: "author@example.com",
      from: "extensions@fossbilling.org"
    });
    expect(body.subject).toContain("live-ext");
    expect(body.body).toContain("Upstream is back");
  });

  // Moderation routes pass the raw URL param, and ids are matched
  // case-insensitively everywhere else - the recipient lookup must not
  // regress to a case-sensitive match or mixed-case ids silently skip
  // the notification.
  it("resolves the recipient for a mixed-case id in the URL", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await seedLiveExtension();
    setEmailEnv();
    const calls = stubSmtpApi();

    const res = await post(
      "/extensions/v2/extensions/LIVE-Ext/delist",
      await authHeaders("mod-1"),
      { reason: "Upstream source removed" }
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      result: { status: "delisted", notified: true }
    });
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.to).toBe("author@example.com");
  });

  it("sends ASCII-safe payloads for unicode moderator notes", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await seedLiveExtension();
    setEmailEnv();
    const calls = stubSmtpApi();

    const res = await post(
      "/extensions/v2/extensions/live-ext/delist",
      await authHeaders("mod-1"),
      { reason: "Upstream “gone” — domain lapsed" }
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      result: { notified: true }
    });
    const body = JSON.parse(String(calls[0].init.body));
    // MXroute declares payloads iso-8859-1: raw UTF-8 would render as
    // mojibake, so subjects stay ASCII and bodies use HTML entities.
    expect(body.subject).toMatch(/^[\u0020-\u007E]*$/);
    expect(body.body).toMatch(/^[\u0020-\u007E]*$/);
    // ASCII-safety alone would pass with the punctuation lost or replaced -
    // pin the actual entity encoding of the note.
    expect(body.body).toContain("&#8220;gone&#8221; &#8212;");
  });

  it("skips the email on ?notify=false without calling the provider", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await seedLiveExtension();
    setEmailEnv();
    const calls = stubSmtpApi();

    const res = await post(
      "/extensions/v2/extensions/live-ext/delist?notify=false",
      await authHeaders("mod-1"),
      { reason: "Upstream source removed" }
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      result: {
        id: expect.stringMatching(UUID_V7),
        identifier: "live-ext",
        status: "delisted",
        notified: false
      }
    });
    expect(calls).toHaveLength(0);
  });

  it("falls back to the owner account email when no contact email exists", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await insertUser(db, { id: "user-1", email: "owner@example.com" });
    await insertDeveloper(db, {
      identifier: "new-developer",
      type: "user",
      name: "New Developer",
      url: null,
      owner_user_id: "user-1"
    });
    await insertExtension(db, {
      identifier: "live-ext",
      developer_identifier: "new-developer"
    });
    setEmailEnv();
    const calls = stubSmtpApi();

    const res = await post(
      "/extensions/v2/extensions/live-ext/delist",
      await authHeaders("mod-1"),
      { reason: "Upstream source removed" }
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      result: { notified: true }
    });
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.to).toBe("owner@example.com");
  });

  it("still delists when the provider fails", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await seedLiveExtension();
    setEmailEnv();
    const calls = stubSmtpApi({
      success: false,
      message: "Invalid server specified."
    });

    const res = await post(
      "/extensions/v2/extensions/live-ext/delist",
      await authHeaders("mod-1"),
      { reason: "Upstream source removed" }
    );
    expect(res.status).toBe(200);
    // `notified` reports that a send was dispatched (recipient resolved,
    // provider call handed to waitUntil) - not that the provider accepted
    // it. The provider failure is visible only in logs; the delist itself
    // must still succeed.
    await expect(res.json()).resolves.toEqual({
      result: {
        id: expect.stringMatching(UUID_V7),
        identifier: "live-ext",
        status: "delisted",
        notified: true
      }
    });
    expect(calls).toHaveLength(1);
    expect((await getExtension(db, "live-ext"))?.delist_reason).toBe(
      "Upstream source removed"
    );
  });

  // The revision submitter and the owner start as the same account, so the
  // ownership is transferred before review: the email must follow the
  // current owner, not the original submitter.
  it("notifies the current owner on reject, not the original submitter", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await insertUser(db, { id: "user-1", email: "original@example.com" });
    await insertDeveloper(db, {
      identifier: "new-developer",
      type: "user",
      name: "New Developer",
      url: null,
      owner_user_id: "user-1"
    });
    const created = await post(
      "/extensions/v2/extensions",
      await authHeaders("user-1"),
      sampleCreate({ extensionId: "reject-me" })
    );
    expect(created.status).toBe(201);
    const { result } = (await created.json()) as {
      result: { id: string; identifier: string; revision_id: string };
    };
    await bumpDeveloperOwnership(db, "new-developer", "user-2");
    await insertUser(db, { id: "user-2", email: "current@example.com" });
    setEmailEnv();
    const calls = stubSmtpApi();

    const res = await post(
      `/extensions/v2/extensions/${result.identifier}/revisions/${result.revision_id}/reject`,
      await authHeaders("mod-1"),
      { review_note: "Needs a valid license URL" }
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      result: { status: "rejected", notified: true }
    });
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.to).toBe("current@example.com");
    expect(body.body).toContain("Needs a valid license URL");
  });

  it("notifies the claimant on claim approval", async () => {
    await seedPendingClaim();
    setEmailEnv();
    const calls = stubSmtpApi();

    const res = await post(
      "/extensions/v2/developers/claims/claim-1/approve",
      await authHeaders("mod-1")
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      result: { notified: true }
    });
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.to).toBe("claimant@example.com");
    expect(body.body).toContain("legacy-dev");
  });

  it("notifies the claimant with the reason on claim rejection", async () => {
    await seedPendingClaim();
    setEmailEnv();
    const calls = stubSmtpApi();

    const res = await post(
      "/extensions/v2/developers/claims/claim-1/reject",
      await authHeaders("mod-1"),
      { review_note: "Could not verify ownership" }
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      result: { notified: true }
    });
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.to).toBe("claimant@example.com");
    expect(body.body).toContain("legacy-dev");
    expect(body.body).toContain("Could not verify ownership");
  });

  it("reports notified:false when no address exists anywhere", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await insertDeveloper(db, {
      identifier: "new-developer",
      type: "user",
      name: "New Developer",
      url: null,
      owner_user_id: null
    });
    await insertExtension(db, {
      identifier: "live-ext",
      developer_identifier: "new-developer"
    });
    setEmailEnv();
    const calls = stubSmtpApi();

    const res = await post(
      "/extensions/v2/extensions/live-ext/delist",
      await authHeaders("mod-1"),
      { reason: "Upstream source removed" }
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      result: { notified: false }
    });
    expect(calls).toHaveLength(0);
  });

  it("skips recipient lookup and reports notified:false when email is disabled", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await seedLiveExtension();
    // No setEmailEnv(): no provider credentials in this test run.
    const calls = stubSmtpApi();
    const recipientReads: string[] = [];
    env.DB_EXTENSIONS = wrapD1WithHook(db, (sql) => {
      if (sql.includes('"contact_email"')) recipientReads.push(sql);
    });

    const res = await post(
      "/extensions/v2/extensions/live-ext/delist",
      await authHeaders("mod-1"),
      { reason: "Upstream source removed" }
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      result: { status: "delisted", notified: false }
    });
    expect(calls).toHaveLength(0);
    expect(recipientReads).toHaveLength(0);
  });

  // Raw fixture insert bypasses DeveloperInputSchema's email check the way a
  // legacy row predating it would: the value contains "@" but is not an
  // address, so resolution must fall through to the account email.
  it("ignores a malformed contact email and falls back to the account email", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await insertUser(db, { id: "user-1", email: "owner@example.com" });
    await insertDeveloper(db, {
      identifier: "new-developer",
      type: "user",
      name: "New Developer",
      url: null,
      owner_user_id: "user-1",
      contact_email: "The Owner <owner@example.com>"
    });
    await insertExtension(db, {
      identifier: "live-ext",
      developer_identifier: "new-developer"
    });
    setEmailEnv();
    const calls = stubSmtpApi();

    const res = await post(
      "/extensions/v2/extensions/live-ext/delist",
      await authHeaders("mod-1"),
      { reason: "Upstream source removed" }
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      result: { notified: true }
    });
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.to).toBe("owner@example.com");
  });

  it("drops a whitespace-only moderator note from the approval email", async () => {
    await insertUser(db, { id: "mod-1", is_moderator: 1 });
    await insertUser(db, { id: "user-1", email: "owner@example.com" });
    await insertDeveloper(db, {
      identifier: "new-developer",
      type: "user",
      name: "New Developer",
      url: null,
      owner_user_id: "user-1"
    });
    const created = await post(
      "/extensions/v2/extensions",
      await authHeaders("user-1"),
      sampleCreate({ extensionId: "approve-me" })
    );
    expect(created.status).toBe(201);
    const { result } = (await created.json()) as {
      result: { id: string; identifier: string; revision_id: string };
    };
    setEmailEnv();
    const calls = stubSmtpApi();

    const res = await post(
      `/extensions/v2/extensions/${result.identifier}/revisions/${result.revision_id}/approve`,
      await authHeaders("mod-1"),
      { review_note: "   " }
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      result: { status: "published", notified: true }
    });
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.body).not.toContain("Moderator note");
  });
});
