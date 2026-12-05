import { IPlatformBindings } from "../../interfaces";
import { CloudflareKVAdapter } from "./cache";
import { CloudflareEnvironmentAdapter } from "./environment";

// Database access no longer goes through this platform-bindings
// abstraction - Drizzle wraps env.DB_EXTENSIONS/env.DB_CENTRAL_ALERTS
// directly (see src/lib/db.ts), since Hono's context already gives route
// handlers a typed `c.env` and Drizzle itself is the cross-driver
// abstraction now, making a hand-rolled IDatabase wrapper redundant.
//
// Memoized per env object: the adapter graph is deterministic given the
// bindings, and env identity is stable for the isolate's lifetime.
const bindingsCache = new WeakMap<CloudflareBindings, IPlatformBindings>();

export function createCloudflareBindings(
  env: CloudflareBindings
): IPlatformBindings {
  let bindings = bindingsCache.get(env);
  if (!bindings) {
    const environment = new CloudflareEnvironmentAdapter(
      env as unknown as Record<string, unknown>
    );
    const frontendUrl = environment.get("EXTENSIONS_FRONTEND_URL");
    const frontend = env.EXTENSIONS_FRONTEND;
    bindings = {
      services: frontend
        ? {
            EXTENSIONS_FRONTEND: (request) =>
              (env.EXTENSIONS_FRONTEND ?? frontend).fetch(request)
          }
        : frontendUrl
          ? {
              // Local development can call the Extensions dev server over HTTP.
              EXTENSIONS_FRONTEND: (request) => {
                const url = new URL(request.url);
                return globalThis.fetch(
                  new Request(
                    new URL(url.pathname + url.search, frontendUrl),
                    request
                  )
                );
              }
            }
          : {},
      rateLimiters: {
        EXTENSION_WRITE_RATE_LIMITER: async (key) =>
          (await env.EXTENSION_WRITE_RATE_LIMITER.limit({ key })).success,
        PROFILE_CREATION_RATE_LIMITER: async (key) =>
          (await env.PROFILE_CREATION_RATE_LIMITER.limit({ key })).success
      },
      caches: {
        CACHE_KV: new CloudflareKVAdapter(env.CACHE_KV),
        AUTH_KV: new CloudflareKVAdapter(env.AUTH_KV)
      },
      environment
    };
    bindingsCache.set(env, bindings);
  }
  return bindings;
}

export { CloudflareKVAdapter } from "./cache";
export { CloudflareEnvironmentAdapter } from "./environment";
