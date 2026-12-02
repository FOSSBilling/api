import { exports as workerExports } from "cloudflare:workers";
import type { PreviewGitHubBudget } from "../../../services/previews/v1/budget";
import type { PreviewPackageDispatcher } from "./package-dispatcher";

// cf's generated types cannot infer Worker exports from a string entrypoint.
export const durableObjects = workerExports as Cloudflare.Exports & {
  PreviewGitHubBudget: DurableObjectNamespace<PreviewGitHubBudget>;
  PreviewPackageDispatcher: DurableObjectNamespace<PreviewPackageDispatcher>;
};
