import { getPlatform } from "../../../../lib/middleware";
import { previewGitHub } from "../github/request";
import { createRoute } from "@hono/zod-openapi";
import {
  ArtifactPreviewResponseSchema,
  errorResponse,
  PrNumberParamSchema
} from "../schemas/previews";
import { lookupPrPreview } from "../resolve";
import { respondWithDownloadRedirect, respondWithLookup } from "./respond";
import { PreviewsV1App } from "./app";

const notFoundMessage = (prNumber: number) =>
  `No pull request #${prNumber} was found, or it has no preview build yet.`;

export function registerPrRoutes(app: PreviewsV1App): void {
  const prRoute = createRoute({
    method: "get",
    path: "/pr/{number}",
    tags: ["Previews"],
    summary: "Current preview build for a pull request",
    request: { params: PrNumberParamSchema },
    responses: {
      200: {
        content: {
          "application/json": { schema: ArtifactPreviewResponseSchema }
        },
        description: "The current preview build for that pull request"
      },
      404: errorResponse("No such pull request, or it has no preview build"),
      422: errorResponse("number param failed validation"),
      429: errorResponse("GitHub API rate limit exceeded"),
      500: errorResponse("Unexpected error"),
      503: errorResponse("GitHub is temporarily unavailable")
    }
  });

  app.openapi(prRoute, async (c) => {
    const { number } = c.req.valid("param");
    const result = await lookupPrPreview(
      previewGitHub(c),
      number,
      getPlatform(c)
    );

    return respondWithLookup(c, result, notFoundMessage(number), false);
  });

  const prDownloadRoute = createRoute({
    method: "get",
    path: "/pr/{number}/download",
    tags: ["Previews"],
    summary: "Download the current preview build for a pull request",
    request: { params: PrNumberParamSchema },
    responses: {
      302: { description: "Redirect to GitHub's live artifact download URL" },
      404: errorResponse("No such pull request, or it has no preview build"),
      422: errorResponse("number param failed validation"),
      429: errorResponse("GitHub API rate limit exceeded"),
      500: errorResponse("Unexpected error"),
      503: errorResponse("GitHub is temporarily unavailable")
    }
  });

  app.openapi(prDownloadRoute, async (c) => {
    const { number } = c.req.valid("param");
    const github = previewGitHub(c);
    const artifact = await lookupPrPreview(github, number, getPlatform(c));
    return respondWithDownloadRedirect(
      c,
      github,
      artifact,
      notFoundMessage(number),
      false
    );
  });
}
