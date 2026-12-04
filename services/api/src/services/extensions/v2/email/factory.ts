import { loadEmailIdentity, resolveEmailProvider } from "./config";
import { loadMxrouteConfig, MxrouteSender } from "./mxroute";
import { loadResendConfig, ResendSender } from "./resend";
import type { EmailSender, EnvReader, FetchFn } from "./types";

// Pure composition over per-provider loaders: a selected provider whose
// credentials are incomplete degrades to disabled rather than failing the
// moderation write that triggered it.
export function createEmailSender(
  env: EnvReader,
  fetchFn?: FetchFn
): EmailSender | { reason: string } {
  const identity = loadEmailIdentity(env);
  switch (resolveEmailProvider(env)) {
    case "mxroute": {
      const config = loadMxrouteConfig(env, identity);
      return config
        ? new MxrouteSender(config, fetchFn)
        : { reason: "mxroute credentials are not configured" };
    }
    case "resend": {
      const config = loadResendConfig(env, identity);
      return config
        ? new ResendSender(config, fetchFn)
        : { reason: "resend api key is not configured" };
    }
    default:
      return { reason: "email notifications are disabled" };
  }
}
