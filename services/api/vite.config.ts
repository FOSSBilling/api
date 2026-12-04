import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
  publicDir: false,
  build: { minify: true, rolldownOptions: { output: { keepNames: true } } },
  server: { host: "127.0.0.1", port: 8787, strictPort: true }
});
