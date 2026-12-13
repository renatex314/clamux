import { execFile } from "node:child_process";
import { promisify, stripVTControlCharacters } from "node:util";
import { accountEnv, readAccounts } from "../accounts.js";
import { childEnv } from "../env.js";

/** Explicit refresh only. Antigravity has per-model quotas rather than fixed Claude windows. */
export async function agyQuota(account?: string | null): Promise<string> {
  const profile = account && account !== "default" ? readAccounts()[account] : undefined;
  if (account && account !== "default" && profile?.agent !== "agy") return "Select an Antigravity account first.";
  try {
    const { stdout } = await promisify(execFile)("agy", ["usage", "--output-format", "text"], {
      env: childEnv({ ...(profile ? accountEnv("agy", profile.dir) : {}), NO_COLOR: "1" }),
      timeout: 15000, windowsHide: true, shell: process.platform === "win32",
    });
    return stripVTControlCharacters(stdout).trim() || "No Antigravity quota returned.";
  } catch {
    return "Quota unavailable. Check agy usage with the selected login.";
  }
}
