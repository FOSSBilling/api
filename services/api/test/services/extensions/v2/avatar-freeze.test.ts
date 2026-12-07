import { describe, it, expect, vi, afterEach } from "vitest";
import {
  isDeveloperAssetUrl,
  isTrustedAvatarUrl,
  normalizeTrustedAvatarUrl
} from "../../../../src/services/extensions/v2/avatars/trust";
import {
  classifyAvatarUrl,
  freezeAvatar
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

  it("recognizes frozen CDN avatars", () => {
    expect(isDeveloperAssetUrl(CDN)).toBe(true);
    expect(isDeveloperAssetUrl(CDN.replace(".png", ".avif"))).toBe(true);
    expect(isDeveloperAssetUrl(CDN.replace(".png", ".svg"))).toBe(true);
    expect(isDeveloperAssetUrl(`${CDN}?v=4`)).toBe(false);
  });
});

describe("classifyAvatarUrl", () => {
  it("passes empty, trusted, and CDN through without I/O", () => {
    expect(classifyAvatarUrl(null)).toEqual({ status: "empty" });
    expect(classifyAvatarUrl("  ")).toEqual({ status: "empty" });
    expect(classifyAvatarUrl(`${GITHUB}?v=4`)).toEqual({
      status: "trusted",
      url: `${GITHUB}?s=128&v=4`
    });
    expect(classifyAvatarUrl(CDN)).toEqual({ status: "cdn", url: CDN });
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
    expect(put).toHaveBeenCalledTimes(2);
    expect(String(put.mock.calls[0]?.[0])).toMatch(
      new RegExp(`^developers/${developerId}/avatars/[0-9a-f]{64}\\.png$`)
    );
  });

  it("freezes sanitized SVGs as .svg (parity with extension icons)", async () => {
    const svgBytes = new TextEncoder().encode("<svg></svg>");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(svgBytes, {
          headers: { "content-type": "image/svg+xml" }
        })
      )
    );
    const put = vi.fn().mockResolvedValue(undefined);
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
        prepare: vi.fn().mockResolvedValue([{ format: "svg", bytes: svgBytes }])
      } as never,
      publicBase: "https://extensions-assets.fossbilling.net"
    });
    expect(outcome.status).toBe("frozen");
    if (outcome.status !== "frozen") throw new Error("expected frozen");
    expect(outcome.url).toMatch(/\.svg$/);
    expect(String(put.mock.calls[0]?.[0])).toMatch(
      new RegExp(`^developers/${developerId}/avatars/[0-9a-f]{64}\\.svg$`)
    );
  });

  it("clears unreachable sources and fails transient processing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    expect(
      await freezeAvatar({
        source: "https://talkieon.com/icon-512.png",
        developerId,
        store: { put: vi.fn() } as never,
        images: { prepare: vi.fn() } as never,
        publicBase: "https://extensions-assets.fossbilling.net"
      })
    ).toEqual({ status: "cleared" });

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
});
