import { createAppAuth } from "@octokit/auth-app";
import { generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";
import { githubClientProvider } from "../../src/lib/github-app";

vi.mock("@octokit/auth-app", () => ({
  createAppAuth: vi.fn(() => async () => ({ token: "test-installation-token" }))
}));

it("passes a GitHub App PKCS#1 key to Octokit as a PKCS#8 PEM", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const githubPem = privateKey.export({ format: "pem", type: "pkcs1" });
  const env = new Map([
    ["GITHUB_APP_CLIENT_ID", "Iv1.test"],
    ["GITHUB_APP_INSTALLATION_ID", "1234"],
    ["GITHUB_APP_PRIVATE_KEY", githubPem.toString().replaceAll("\n", "\\n")]
  ]);

  await githubClientProvider({ getEnv: (name) => env.get(name) })();

  expect(createAppAuth).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString()
    })
  );
});
