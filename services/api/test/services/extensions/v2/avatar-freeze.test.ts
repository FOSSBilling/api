import { describe, it, expect, vi, afterEach } from "vitest";
import {
  developerAssetKey,
  isDeveloperAssetUrl,
  isOwnDeveloperAssetUrl,
  isTrustedAvatarUrl,
  normalizeTrustedAvatarUrl
} from "../../../../src/services/extensions/v2/avatars/trust";
import {
  classifyAvatarUrl,
  freezeAvatar,
  needsAvatarFreeze
} from "../../../../src/services/extensions/v2/avatars/freeze";

afterEach(() => {
  vi.unstubAllGlobals();
});

const GITHUB = "https://avatars.githubusercontent.com/u/9754650";
const CDN =
  "https://extensions-assets.fossbilling.net/developers/019a0000-0000-7000-8000-000000000001/avatars/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08.png";

describe("avatar trust table", () => {
  it("normalizes GitHub avatars to s=128, preserving v", () => {
    expect(normalizeTrustedAvatarUrl(`${GITHUB}?v=4`)).toBe(
      `${GITHUB}?s=128&v=4`
    );
    expect(normalizeTrustedAvatarUrl(`${GITHUB}?s=200&v=4`)).toBe(
      `${GITHUB}?s=128&v=4`
    );
    expect(normalizeTrustedAvatarUrl(GITHUB)).toBe(`${GITHUB}?s=128`);
  });

  it("rejects non-identity paths on the trusted host", () => {
    expect(
      normalizeTrustedAvatarUrl(
        "https://avatars.githubusercontent.com/other/path"
      )
    ).toBeUndefined();
  });

  it("treats user-controlled GitHub content as untrusted", () => {
    const raw =
      "https://raw.githubusercontent.com/paymos-dev/fossbilling-paymos/main/Paymos.png";
    expect(isTrustedAvatarUrl(raw)).toBe(false);
  });

  it("bounds the GitHub v token so stored URLs stay within limits", () => {
    expect(normalizeTrustedAvatarUrl(`${GITHUB}?v=4`)).toBe(
      `${GITHUB}?s=128&v=4`
    );
    // Overlong or hostile v values are dropped, keeping the identity URL.
    expect(normalizeTrustedAvatarUrl(`${GITHUB}?v=${"a".repeat(64)}`)).toBe(
      `${GITHUB}?s=128`
    );
    expect(normalizeTrustedAvatarUrl(`${GITHUB}?v=../../x`)).toBe(
      `${GITHUB}?s=128`
    );
  });

  it("recognizes frozen CDN avatars", () => {
    expect(isDeveloperAssetUrl(CDN)).toBe(true);
    expect(isDeveloperAssetUrl(CDN.replace(".png", ".avif"))).toBe(true);
    expect(isDeveloperAssetUrl(CDN.replace(".png", ".svg"))).toBe(true);
    expect(isDeveloperAssetUrl(`${CDN}?v=4`)).toBe(false);
  });

  it("derives storage keys only from frozen CDN avatars", () => {
    expect(developerAssetKey(CDN)).toBe(
      "developers/019a0000-0000-7000-8000-000000000001/avatars/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08.png"
    );
    expect(developerAssetKey(`${GITHUB}?v=4`)).toBeUndefined();
    expect(
      developerAssetKey("https://talkieon.com/icon-512.png")
    ).toBeUndefined();
    expect(developerAssetKey("not a url")).toBeUndefined();
  });

  it("scopes frozen keys to the profile they were frozen for", () => {
    const ownId = "019a0000-0000-7000-8000-000000000001";
    const foreign =
      "https://extensions-assets.fossbilling.net/developers/7f3a9c2e-4b1d-4a5e-9c8f-2e6d4b8a0c1e/avatars/abc.png";
    // Guard the fixture itself: a malformed UUID would only exercise the
    // invalid-input path and pass even if ownership checks were broken.
    expect(isDeveloperAssetUrl(foreign)).toBe(true);
    expect(isOwnDeveloperAssetUrl(CDN, ownId)).toBe(true);
    expect(isOwnDeveloperAssetUrl(foreign, ownId)).toBe(false);
    expect(isOwnDeveloperAssetUrl(`${GITHUB}?v=4`, ownId)).toBe(false);
    expect(isOwnDeveloperAssetUrl("not a url", ownId)).toBe(false);
  });
});

describe("needsAvatarFreeze", () => {
  const ownId = "019a0000-0000-7000-8000-000000000001";
  const foreign =
    "https://extensions-assets.fossbilling.net/developers/7f3a9c2e-4b1d-4a5e-9c8f-2e6d4b8a0c1e/avatars/abc.png";

  it("passes trusted and own-prefix CDN avatars, freezes the rest", () => {
    expect(needsAvatarFreeze(`${GITHUB}?v=4`, ownId)).toBe(false);
    expect(needsAvatarFreeze(CDN, ownId)).toBe(false);
    // Foreign CDN keys are re-frozen into the writer's prefix, never adopted.
    expect(needsAvatarFreeze(foreign, ownId)).toBe(true);
    expect(needsAvatarFreeze("https://talkieon.com/icon-512.png", ownId)).toBe(
      true
    );
    expect(needsAvatarFreeze(null, ownId)).toBe(false);
    expect(needsAvatarFreeze("  ", ownId)).toBe(false);
    // Creations own no prefix yet: every non-trusted URL freezes.
    expect(needsAvatarFreeze(CDN, null)).toBe(true);
    expect(needsAvatarFreeze(`${GITHUB}?v=4`, null)).toBe(false);
  });
});

describe("classifyAvatarUrl", () => {
  it("passes empty, trusted, and CDN through without I/O", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(classifyAvatarUrl(null)).toEqual({ status: "empty" });
    expect(classifyAvatarUrl("  ")).toEqual({ status: "empty" });
    expect(classifyAvatarUrl(`${GITHUB}?v=4`)).toEqual({
      status: "trusted",
      url: `${GITHUB}?s=128&v=4`
    });
    expect(classifyAvatarUrl(CDN)).toEqual({ status: "cdn", url: CDN });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("freezeAvatar", () => {
  const developerId = "019a0000-0000-7000-8000-000000000001";

  function pngBytes() {
    return new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  }

  it("freezes an image source to developers/<id>/avatars/<sha>.png", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(pngBytes(), {
          headers: { "content-type": "image/png" }
        })
      )
    );
    const put = vi.fn().mockResolvedValue(undefined);
    const images = {
      // AVIF output is ignored: nothing serves avatar AVIFs, so only the
      // PNG is stored.
      prepare: vi.fn().mockResolvedValue([
        { format: "png", bytes: pngBytes() },
        { format: "avif", bytes: pngBytes() }
      ])
    };
    const outcome = await freezeAvatar({
      source: "https://talkieon.com/icon-512.png",
      developerId,
      store: {
        put,
        get: vi.fn(),
        delete: vi.fn(),
        authorizeUpload: vi.fn(),
        head: vi.fn()
      } as never,
      images: images as never,
      publicBase: "https://extensions-assets.fossbilling.net"
    });
    expect(outcome.status).toBe("frozen");
    expect(put).toHaveBeenCalledOnce();
    // Raster freezes request PNG only: nothing serves avatar AVIFs.
    expect(images.prepare).toHaveBeenCalledWith(expect.any(Uint8Array), false, {
      formats: ["png"]
    });
    expect(String(put.mock.calls[0]?.[0])).toMatch(
      new RegExp(`^developers/${developerId}/avatars/[0-9a-f]{64}\\.png$`)
    );
  });

  it("freezes sanitized SVGs as .svg (parity with extension icons)", async () => {
    // prepareSvg (svg-hush) is the sanitizer: prove the stored bytes are its
    // output, not the fetched input, with a malicious input SVG.
    const maliciousSvg = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    );
    const sanitizedSvg = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
    );
    expect(maliciousSvg).not.toEqual(sanitizedSvg);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(maliciousSvg, {
          headers: { "content-type": "image/svg+xml" }
        })
      )
    );
    const put = vi.fn().mockResolvedValue(undefined);
    const prepare = vi
      .fn()
      .mockResolvedValue([{ format: "svg", bytes: sanitizedSvg }]);
    const outcome = await freezeAvatar({
      source: "https://www.webboomers.in/assets/logo/Web-Boomers.svg",
      developerId,
      store: {
        put,
        get: vi.fn(),
        delete: vi.fn(),
        authorizeUpload: vi.fn(),
        head: vi.fn()
      } as never,
      images: {
        prepare
      } as never,
      publicBase: "https://extensions-assets.fossbilling.net"
    });
    expect(outcome.status).toBe("frozen");
    if (outcome.status !== "frozen") throw new Error("expected frozen");
    expect(outcome.url).toMatch(/\.svg$/);
    // The stored object is the sanitizer's output, not the fetched bytes.
    expect(put).toHaveBeenCalledOnce();
    expect(put.mock.calls[0]?.[1]).toBe(sanitizedSvg);
    expect(String(put.mock.calls[0]?.[0])).toMatch(
      new RegExp(`^developers/${developerId}/avatars/[0-9a-f]{64}\\.svg$`)
    );
  });

  it("fails retryable fetch problems and clears permanent ones", async () => {
    const store = { put: vi.fn() } as never;
    const images = { prepare: vi.fn() } as never;
    const input = (source: string) => ({
      source,
      developerId,
      store,
      images,
      publicBase: "https://extensions-assets.fossbilling.net"
    });
    // Network down and 5xx/429 are transient — never blank a working avatar.
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    expect(
      await freezeAvatar(input("https://talkieon.com/icon-512.png"))
    ).toEqual({
      status: "failed",
      reason: "avatar-fetch-unavailable"
    });
    for (const status of [429, 500, 502]) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(null, { status }))
      );
      expect(
        await freezeAvatar(input("https://talkieon.com/icon-512.png"))
      ).toEqual({
        status: "failed",
        reason: "avatar-fetch-unavailable"
      });
    }
    // 404/410 and non-images describe the URL itself — clear to the glyph.
    for (const status of [404, 410, 403]) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(null, { status }))
      );
      expect(
        await freezeAvatar(input("https://talkieon.com/icon-512.png"))
      ).toEqual({
        status: "cleared"
      });
    }
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("not an image", {
          headers: { "content-type": "text/html" }
        })
      )
    );
    expect(
      await freezeAvatar(input("https://talkieon.com/icon-512.png"))
    ).toEqual({
      status: "cleared"
    });
  });

  it("clears redirect downgrades and follows valid redirects", async () => {
    const png = pngBytes();
    // http downgrade on redirect: permanent, clear.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: { location: "http://talkieon.com/icon-512.png" }
        })
      )
    );
    expect(
      await freezeAvatar({
        source: "https://talkieon.com/icon-512.png",
        developerId,
        store: { put: vi.fn() } as never,
        images: { prepare: vi.fn() } as never,
        publicBase: "https://extensions-assets.fossbilling.net"
      })
    ).toEqual({ status: "cleared" });
    // Valid https redirect is followed and frozen.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://cdn.talkieon.com/icon-512.png" }
        })
      )
      .mockResolvedValueOnce(
        new Response(png, { headers: { "content-type": "image/png" } })
      );
    vi.stubGlobal("fetch", fetchMock);
    const put = vi.fn().mockResolvedValue(undefined);
    const outcome = await freezeAvatar({
      source: "https://talkieon.com/icon-512.png",
      developerId,
      store: {
        put,
        get: vi.fn(),
        delete: vi.fn(),
        authorizeUpload: vi.fn(),
        head: vi.fn()
      } as never,
      images: {
        prepare: vi.fn().mockResolvedValue([{ format: "png", bytes: png }])
      } as never,
      publicBase: "https://extensions-assets.fossbilling.net"
    });
    expect(outcome.status).toBe("frozen");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(put).toHaveBeenCalledOnce();
  });

  it("fails transient processing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(pngBytes(), {
          headers: { "content-type": "image/png" }
        })
      )
    );
    const { PackageError } =
      await import("@fossbilling/extension-packaging/errors");
    const outcome = await freezeAvatar({
      source: "https://talkieon.com/icon-512.png",
      developerId,
      store: { put: vi.fn() } as never,
      images: {
        prepare: vi
          .fn()
          .mockRejectedValue(
            new PackageError("PACKAGE_UNAVAILABLE", "down", 503)
          )
      } as never,
      publicBase: "https://extensions-assets.fossbilling.net"
    });
    expect(outcome.status).toBe("failed");
  });

  it("dry runs prepare sources without creating objects", async () => {
    const png = pngBytes();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(png, { headers: { "content-type": "image/png" } })
      );
    vi.stubGlobal("fetch", fetchMock);
    const prepareMock = vi
      .fn()
      .mockResolvedValue([{ format: "png", bytes: png }]);
    const put = vi.fn().mockResolvedValue(undefined);
    const outcome = await freezeAvatar({
      source: "https://talkieon.com/icon-512.png",
      developerId,
      store: {
        put,
        get: vi.fn(),
        delete: vi.fn(),
        authorizeUpload: vi.fn(),
        head: vi.fn()
      } as never,
      images: {
        prepare: prepareMock
      } as never,
      publicBase: "https://extensions-assets.fossbilling.net",
      dryRun: true
    });
    expect(outcome.status).toBe("frozen");
    // The would-be CDN URL is still computed so dry-run reports are exact.
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(prepareMock).toHaveBeenCalledOnce();
    if (outcome.status !== "frozen") throw new Error("expected frozen");
    expect(outcome.url).toMatch(
      new RegExp(
        `^https://extensions-assets\\.fossbilling\\.net/developers/${developerId}/avatars/[0-9a-f]{64}\\.png$`
      )
    );
    expect(put).not.toHaveBeenCalled();
  });
});
