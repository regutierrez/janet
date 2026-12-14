import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import config from "../../oxlint.config.ts";

const optional = "export interface RecordId { readonly id?: string }";
const fetchCall = 'export const load = () => fetch("/api");';
const optionRule = "janet(require-option-for-optional-values)";
const globalsRule = "eslint(no-restricted-globals)";

const cases: ReadonlyArray<readonly [string, string, string?]> = [
  ["apps/web/src/server/teams.ts", optional, optionRule],
  ["packages/agent/src/actor.ts", optional, optionRule],
  ["apps/daemon/src/supervisor.ts", optional, optionRule],
  ["apps/web/src/server/teams.test.ts", optional],
  ["apps/web/src/server/workspaces.ts", optional],
  ["packages/agent/src/library-routes.ts", optional],
  ["packages/protocol/src/workspace.ts", optional],
  ["packages/protocol/src/requests.ts", fetchCall, globalsRule],
  ["apps/web/src/server/github.ts", fetchCall, globalsRule],
  ["apps/web/src/routes/api/agents.ts", fetchCall, globalsRule],
  ["apps/web/src/server.node.ts", fetchCall, globalsRule],
  ["apps/web/src/components/view.tsx", fetchCall],
  ["packages/agent/src/adapters/client.ts", fetchCall],
  ["packages/agent/src/adapters/time.ts", "export const later = () => setTimeout(() => 1, 5);", globalsRule],
  ["apps/web/e2e/page.spec.ts", "export const wait = () => setInterval(() => 1, 5);", globalsRule],
  ["packages/agent/src/save.ts", "export function save() { Promise.resolve(); }", "typescript(no-floating-promises)"],
];

interface Report {
  number_of_files: number;
  diagnostics: Array<{ filename: string; code: string; severity: string }>;
}

await test("the fork applies domain and platform rules at the correct paths", (t) => {
  const root = resolve(import.meta.dirname, "../..");
  const dir = mkdtempSync(join(tmpdir(), "janet-policy-"));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const jsPlugins = config.jsPlugins.map((plugin) => ({ ...plugin, specifier: resolve(root, plugin.specifier) }));
  const policy = join(dir, "oxlint.json");

  writeFileSync(policy, JSON.stringify({ ...config, jsPlugins }));
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, types: [] } }));

  const files = cases.map(([path, code]) => {
    const file = join(dir, path);

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, code);

    return file;
  });

  const cli = fileURLToPath(new URL("./bin/oxlint", import.meta.resolve("oxlint/package.json")));

  const result = spawnSync(process.execPath, [cli, "--config", policy, "--format", "json", ...files], {
    cwd: root,
    encoding: "utf8",
  });

  assert.equal(result.status, 1, result.stderr || result.stdout);

  // SAFETY: Oxlint JSON reports contain diagnostics and a file count. The assertions check both.
  const report = JSON.parse(result.stdout) as Report;

  assert.equal(report.number_of_files, cases.length);

  const actual = report.diagnostics.map(({ filename, code, severity }) =>
    [relative(dir, filename), code, severity].join(":"),
  );

  const expected = cases.flatMap(([file, , rule]) => (rule ? [file + ":" + rule + ":error"] : []));

  assert.deepEqual(actual.sort(), expected.sort());
});
