import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

export const sourceFiles = execFileSync(
  "git",
  ["ls-files", "-co", "--exclude-standard", "-z", "apps", "packages", "scripts", "tools"],
  { encoding: "utf8" },
)
  .split("\0")
  .filter((file) => file !== "" && !file.startsWith("tools/oxlint/anti-slop/") && existsSync(file));
