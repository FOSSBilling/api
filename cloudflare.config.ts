import { defineConfig } from "cf/config";
import api from "./services/api/cloudflare.config.ts";

// The shared deployment workflow restores the workspace's Build Output at the repository root.
export default defineConfig((context) => {
  const { worker } = api(context);
  return {
    worker: {
      ...worker,
      entrypoint: `services/api/${worker.entrypoint}`
    }
  };
});
