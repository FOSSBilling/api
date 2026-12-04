import { getPlatform } from "../../../../lib/middleware";
import { previewGitHub } from "../github/request";
import { createRoute } from "@hono/zod-openapi";
import {
  ArtifactPreviewResponseSchema,
  CommitShaParamSchema,
  errorResponse
} from "../schemas/previews";
import { lookupCommitPreview } from "../resolve";
import { respondWithDownloadRedirect, respondWithLookup } from "./respond";
import { PreviewsV1App } from "./app";

export function registerCommitRoutes(app: PreviewsV1App): void {
  const commitRoute = createRoute({
    method: "get",
    path: "/commit/{sha}",
    tags: ["Previews"],
    summary: "Preview build for a specific commit",
    request: { params: CommitShaParamSchema },
    responses: {
      200: {
        content: {
          "application/json": { schema: ArtifactPreviewResponseSchema }
        },
        description: "The preview build for that commit"
      },
      409: errorResponse("Commit prefix matches multiple preview commits"),
      404: errorResponse("No preview artifact exists for that commit"),
      422: errorResponse("sha param failed validation"),
      429: errorResponse("GitHub API rate limit exceeded"),
      500: errorResponse("Unexpected error"),
      503: errorResponse("GitHub is temporarily unavailable")
    }
  });

  app.openapi(commitRoute, async (c) => {
    const { sha } = c.req.valid("param");
    const result = await lookupCommitPreview(
      previewGitHub(c),
      sha,
      getPlatform(c)
    );
    return respondWithLookup(
      c,
      result,
      `No preview artifact exists for commit ${sha}.`
    );
  });

  const commitDownloadRoute = createRoute({
    method: "get",
    path: "/commit/{sha}/download",
    tags: ["Previews"],
    summary: "Download the preview build for a specific commit",
    request: { params: CommitShaParamSchema },
    responses: {
      302: { description: "Redirect to GitHub's live artifact download URL" },
      409: errorResponse("Commit prefix matches multiple preview commits"),
      404: errorResponse("No preview artifact exists for that commit"),
      422: errorResponse("sha param failed validation"),
      429: errorResponse("GitHub API rate limit exceeded"),
      500: errorResponse("Unexpected error"),
      503: errorResponse("GitHub is temporarily unavailable")
    }
  });

  app.openapi(commitDownloadRoute, async (c) => {
    const { sha } = c.req.valid("param");
    const github = previewGitHub(c);
    const artifact = await lookupCommitPreview(github, sha, getPlatform(c));
    return respondWithDownloadRedirect(
      c,
      github,
      artifact,
      `No preview artifact exists for commit ${sha}.`
    );
  });
}
