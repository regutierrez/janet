import { sourceFiles } from "./source-files.ts";
import allowlist from "./unit-allowlist.json" with { type: "json" };

const tests = sourceFiles.filter((file) => /(?:\.|^)(?:test|spec|e2e)\.[cm]?[jt]sx?$|(?:^|\/)__tests__\//.test(file));
const allowed = new Map<string, string>(Object.entries<string>(allowlist.allowed));
const problems: string[] = [];

for (const file of tests) {
  if (/^apps\/(web|desktop)\/e2e\/.*\.spec\.ts$/.test(file)) continue;

  if (file.endsWith(".unit.test.ts")) {
    if (!allowed.get(file)?.trim()) problems.push(file + ": missing reason in scripts/unit-allowlist.json");
    allowed.delete(file);
  } else if (!/\.(prop|interaction)\.test\.ts$/.test(file)) {
    problems.push(
      file + ": use .prop.test.ts, .interaction.test.ts, .unit.test.ts or a Playwright .spec.ts under app e2e",
    );
  }
}

for (const file of allowed.keys()) problems.push(file + ": stale unit test exception");

for (const problem of problems) console.error(problem);

console.log(tests.length + " test files; " + problems.length + " test kind problems");

if (problems.length) process.exitCode = 1;
