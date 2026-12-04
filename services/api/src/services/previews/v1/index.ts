import { OpenAPIHono } from "@hono/zod-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import { cors } from "hono/cors";
import { trimTrailingSlash } from "hono/trailing-slash";
import { openApiOptions, scalarOptions } from "../../../lib/openapi";
import { registerMainRoutes } from "./routes/main";
import { registerPrRoutes } from "./routes/pr";
import { registerCommitRoutes } from "./routes/commit";

// The document is deterministic once every route is registered, so build
// it once per isolate on the first /docs request.
type OpenApiDocument = ReturnType<typeof previewsV1.getOpenAPI31Document>;
let cachedOpenApiDocument: OpenApiDocument | null = null;

const previewsV1 = new OpenAPIHono<{ Bindings: CloudflareBindings }>(
  openApiOptions
);

previewsV1.use("/*", cors({ origin: "*" }));
previewsV1.use("/*", trimTrailingSlash());

registerMainRoutes(previewsV1);
registerPrRoutes(previewsV1);
registerCommitRoutes(previewsV1);

previewsV1.route(
  "/docs",
  Scalar.serve({
    document: () =>
      (cachedOpenApiDocument ??= previewsV1.getOpenAPI31Document({
        openapi: "3.1.0",
        info: {
          title: "FOSSBilling Previews API (v1)",
          version: "1.0.0",
          description:
            "Read-only lookup of FOSSBilling preview builds - the current main preview and per-PR/per-commit builds produced by FOSSBilling/FOSSBilling's GitHub Actions workflows."
        },
        servers: [{ url: "/previews/v1" }]
      })),
    pageTitle: "FOSSBilling Previews API (v1)",
    ...scalarOptions
  })
);

export default previewsV1;
