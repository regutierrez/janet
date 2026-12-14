# Staged Janet policy

This ports the lint and format configuration from Janet `dda56b3f6c4b6265831dc24c727f8cc93b300882`.
No root script runs it yet. Existing code does not pass it. Do not enable a merge gate or replace
Prettier until the findings and the formatting migration have separate approval.

## Scope

Oxlint uses type-aware checks, the correctness, suspicious and performance categories, 18 generic
anti-slop rules, five Effect rules and four Janet rules. Only the Option rule is domain-specific.
It checks typed optional parameters, fields, methods and nullish unions in domain contracts, not
inferred values or every type alias. See `optionBoundaries` in [the config](../../oxlint.config.ts).
Keep mixed modules like `teams.ts` and `actor.ts` in scope. Route handlers and protocol types outside
these domains still get the other rules. The browser exception does not cover the web server,
server entry points or API routes. Only `adapters/` gets the server fetch exemption, not timers.
An Option exemption does not grant a fetch exemption. JSX style checks do not validate CSS files.

Oxfmt uses 120 columns and semicolons. It also reads the fork's existing `.prettierignore` and
`.gitignore`. A clean format check does not imply a clean spacing lint check.

## Independent reports

From the root, run `node scripts/check-test-kinds.ts` and `node scripts/check-css-tokens.ts`.
Both return a failure while there are findings. No product code is rewritten.

- The test check accepts the existing web and desktop Playwright paths (`e2e/*.spec.ts`).
  Other tests must use `.prop.test.ts`, `.interaction.test.ts` or a justified `.unit.test.ts`.
  The unit test allowlist starts with new tests only. Existing suites need review before renaming;
  some runners name their files explicitly.
- The style check reports literal values and unresolved CSS variables in the web and desktop
  sources and checks generated theme CSS against the protocol's token table. It recognizes
  Tailwind's emerald-500 and Base UI's anchor-width and available-height variables on the web.
  There is no legacy UI component catalogue here.
- `knip.json` includes the council screenshot runner. Its dependency exceptions cover
  Cloudflare runtime modules (`cloudflare:workers` and `cloudflare:test`), CSS-only imports in
  `apps/web/src/styles.css` and the driver copied by path in `apps/desktop/build.mjs`.
  Check those exceptions when changing these entry points. Review findings before removing code.
- The old view-only Remote Framebuffer check imports a server filter absent from this fork.
  It does not test the fork's computer protocol.

## Activation after approval

Use the workspace's Node and pnpm versions. Add these exact root development dependencies only
when approved: `oxlint@1.87.0`, `@oxlint/plugins@1.87.0`, `oxlint-tsgolint@7.0.2003`,
`@effect/tsgo@0.74.1`, `oxfmt@0.72.0`, `knip@6.41.0` and `@types/node` from the workspace catalog.
The existing `@typescript/native` alias supplies TypeScript 7.0.2. No compiler patch, separate
language-service package, Vitest at the root or application dependency is needed for these checks.
For actual Effect code, approve `effect` in each consuming package separately (legacy: 4.1.7).

Proposed root scripts (POSIX shell):

```json
{
  "lint": "oxlint",
  "lint:dead": "knip",
  "check:css-tokens": "node scripts/check-css-tokens.ts",
  "check:test-kinds": "node scripts/check-test-kinds.ts",
  "lint:tools": "tsc --noEmit -p tools/oxlint/tsconfig.json",
  "test:lint": "node --test \"tools/oxlint/**/*.test.ts\"",
  "lint:effect": "policy=$(cat tools/oxlint/effect.json) || exit 1; status=0; for project in apps/*/tsconfig.json apps/web/tsconfig.cloudflare.json packages/*/tsconfig.json tools/oxlint/tsconfig.json; do effect-tsgo diagnostics --strict --project \"$project\" --lspconfig \"$policy\" || status=1; done; exit $status",
  "format:check": "oxfmt --check ."
}
```

Keep the existing recursive type checks. The Effect command applies the legacy plugin options
(64 errors, three off) to each project's own types and path aliases. Without `--lspconfig` the
unmodified projects can report zero files checked. Diagnostics do not replace type checking.
Only after the formatter migration is approved, change `format` to `oxfmt .`. Once clean, a
separate aggregate check can run `pnpm check && pnpm lint:tools && pnpm test:lint && pnpm lint && pnpm lint:effect && pnpm lint:dead && pnpm check:test-kinds && pnpm check:css-tokens && pnpm format:check`.

## Source and redistribution

- [Dillon Mulroy's anti-slop](https://github.com/dmmulroy/anti-slop/tree/13909c9e07590f5a85d93c62712259fe14a883f7):
  [MIT notice](anti-slop/LICENSE). Keep the [ESLint Stylistic notice](anti-slop/vendor/eslint-stylistic/LICENSE)
  and [adaptation notes](anti-slop/vendor/eslint-stylistic/UPSTREAM.md).
- [Kit Langton's Effect skill](https://github.com/kitlangton/skills/tree/71195e36024ebd2e66c5beac946e81eafd5abc43):
  [MIT notice](../../.agents/skills/effect/LICENSE).
- The [optional-value rule](janet/rules/require-option-for-optional-values.ts) and tests are new for this fork.
  They enforce the legacy policy without including unlicensed Overseer code.
- The other Janet rules and configuration come from the legacy Janet revision above.
