import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import {
  setupExtensionsV2Tests,
  get,
  post,
  authHeaders,
  seedDeveloper,
  sampleCreate,
  sampleContent
} from "./harness";

// Hoisted so no v2 suite can make a real GitHub call. harness.ts applies the
// default "not found" behaviour in beforeEach and documents why.
vi.mock("../../../../src/lib/github-app", async () =>
  (await import("../../../mocks/octokit")).githubClientMock()
);

vi.mock("@octokit/request", async () =>
  (await import("../../../mocks/octokit")).octokitRequestMock()
);

setupExtensionsV2Tests();

describe("Extensions API v2", () => {
  describe("OpenAPI docs", () => {
    it("serves a generated OpenAPI document", async () => {
      const res = await get("/extensions/v2/docs/openapi.json", {});
      expect(res.status).toBe(200);
      const spec = (await res.json()) as {
        openapi: string;
        paths: Record<string, unknown>;
      };
      expect(spec.openapi).toBe("3.1.0");
      expect(Object.keys(spec.paths)).toEqual(
        expect.arrayContaining([
          "/extensions",
          "/extensions/{id}",
          "/extensions/{id}/revisions",
          "/revisions",
          "/extensions/{id}/revisions/{revisionId}/approve",
          "/extensions/{id}/revisions/{revisionId}/reject",
          "/users/me/identity",
          "/users/me",
          "/developers",
          "/developers/me",
          "/developers/{id}",
          "/developers/{id}/approve",
          "/developers/{id}/transfer",
          "/developers/{id}/transfer/revoke",
          "/developers/transfers/accept",
          "/developers/{id}/claim",
          "/developers/claims/{id}/cancel",
          "/developers/claims",
          "/developers/claims/{id}/approve",
          "/developers/claims/{id}/reject"
        ])
      );

      const paths = spec.paths as Record<
        string,
        {
          get?: {
            parameters?: Array<{ name?: string }>;
            responses?: Record<string, unknown>;
          };
          patch?: { responses?: Record<string, unknown> };
        }
      >;
      expect(paths["/extensions"].get?.responses).toHaveProperty("200");
      expect(
        paths["/extensions"].get?.parameters?.map(({ name }) => name)
      ).toEqual(expect.arrayContaining(["scope", "status", "q"]));
      expect(paths["/users/me"].patch?.responses).toHaveProperty("403");
    });

    it("describes actual conditional writes, nullable owner views and historical revisions", async () => {
      const document = (await (
        await get("/extensions/v2/docs/openapi.json", {})
      ).json()) as {
        components: { schemas: Record<string, unknown> };
        paths: Record<
          string,
          {
            [method in "put" | "post"]: {
              parameters: Array<{
                name: string;
                in: string;
                required: boolean;
              }>;
              responses: Record<string, unknown>;
            };
          }
        >;
      };
      const validate = (name: string, value: unknown) => {
        // OpenAPI 3.1 uses JSON Schema; move its local references into $defs.
        const schema = JSON.parse(
          JSON.stringify({
            $ref: `#/components/schemas/${name}`,
            $defs: document.components.schemas
          }).replaceAll("#/components/schemas/", "#/$defs/")
        );
        return z.fromJSONSchema(schema).parse(value);
      };
      for (const [path, method] of [
        ["/extensions/{id}", "put"],
        ["/extensions/{id}/revisions/{revisionId}", "put"],
        ["/extensions/{id}/moderator-correct", "post"]
      ] as const) {
        const operation = document.paths[path][method];
        expect(operation.parameters).toContainEqual(
          expect.objectContaining({
            name: "if-match",
            in: "header",
            required: true
          })
        );
        expect(Object.keys(operation.responses)).toEqual(
          expect.arrayContaining(
            method === "put"
              ? ["200", "202", "412", "428"]
              : ["200", "412", "428"]
          )
        );
      }
      await seedDeveloper("dev", "owner");
      const created = await post(
        "/extensions/v2/extensions",
        await authHeaders("owner"),
        sampleCreate()
      );
      const { result } = (await created.json()) as {
        result: { revision_id: string };
      };
      const owned = await get(
        "/extensions/v2/extensions/new-ext",
        await authHeaders("owner")
      );
      validate(
        "OwnedExtension",
        ((await owned.json()) as { result: unknown }).result
      );
      const revision = await get(
        `/extensions/v2/extensions/new-ext/revisions/${result.revision_id}`,
        await authHeaders("owner")
      );
      const body = (
        (await revision.json()) as { result: Record<string, unknown> }
      ).result;
      validate("ExtensionRevision", body);
      validate("ExtensionRevision", { ...body, content: null });
      const { content: _content, ...summary } = body;
      validate("ExtensionRevisionSummary", summary);
      validate("StoredExtensionContent", {
        name: "Historical",
        releases: [
          {
            ...sampleContent().releases[0],
            requires: undefined,
            min_fossbilling_version: "0.7.0"
          }
        ]
      });
      expect(
        validate("PublishedRevisionWriteResponse", {
          result: {
            identifier: "new-ext",
            revision_id: result.revision_id,
            status: "published"
          }
        })
      ).toBeDefined();
      expect(
        validate("PendingRevisionWriteResponse", {
          result: {
            identifier: "new-ext",
            revision_id: result.revision_id,
            status: "pending"
          }
        })
      ).toBeDefined();
    });

    it("serves the Scalar API reference UI", async () => {
      const res = await get("/extensions/v2/docs", {});
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
    });
  });
});
