// Self-referential Durable Object bindings are configured by Worker name.
// Supply their RPC types, which cf cannot infer from a string reference.
declare namespace Cloudflare {
  interface Env {
    PREVIEW_GITHUB_BUDGET: DurableObjectNamespace<
      import("./services/previews/v1/budget").PreviewGitHubBudget
    >;
    PACKAGE_DISPATCHER: DurableObjectNamespace<
      import("./lib/adapters/cloudflare/package-dispatcher").PreviewPackageDispatcher
    >;
  }
}
type CloudflareBindings = Cloudflare.Env;
