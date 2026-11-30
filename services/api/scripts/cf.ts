import { execFileSync } from "node:child_process";
import { fileURLToPath, URL } from "node:url";

const executable = fileURLToPath(
  new URL("./bin/cf", import.meta.resolve("cf/package.json"))
);

export function runCf(args: string[], env = process.env) {
  execFileSync(process.execPath, [executable, ...args], {
    env,
    stdio: "inherit"
  });
}
