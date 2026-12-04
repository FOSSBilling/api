import type { OpenAPIHonoOptions } from "@hono/zod-openapi";
import type { ApiReferenceConfiguration } from "@scalar/hono-api-reference";

export const openApiOptions = {
  defaultHook: (result, c) => {
    if (!result.success) {
      return c.json(
        {
          error: {
            message: "Invalid request",
            code: "VALIDATION_ERROR",
            details: result.error.issues
          }
        },
        422
      );
    }
  }
} satisfies OpenAPIHonoOptions<{ Bindings: CloudflareBindings }>;

export const scalarOptions = {
  agent: { disabled: true },
  documentDownloadType: "none",
  hideClientButton: true,
  hideModels: true,
  hiddenClients: {
    c: true,
    clojure: true,
    csharp: true,
    dart: true,
    fsharp: true,
    go: true,
    java: true,
    js: ["axios", "jquery", "ofetch"],
    julia: true,
    kotlin: true,
    node: ["axios", "ofetch", "undici"],
    objc: true,
    ocaml: true,
    php: ["guzzle", "laravel"],
    powershell: true,
    python: true,
    r: true,
    ruby: true,
    rust: true,
    shell: ["httpie"],
    swift: true
  },
  telemetry: false
} satisfies Partial<ApiReferenceConfiguration>;
