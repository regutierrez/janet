# Janet quality checks

The fork uses the lint and formatting rules from Janet `dda56b3f6c4b6265831dc24c727f8cc93b300882`.
The formatter is Oxfmt. `pnpm check` checks the workspaces and the Exact protocol mount. The separate
strict checks also inspect code that predates the migration. They report violations until those are fixed.

## Scope

Oxlint uses type-aware checks, the correctness, suspicious and performance categories, 18 generic
anti-slop rules, five Effect rules and four Janet rules. Only the Option rule is domain-specific.
It checks typed optional parameters, fields, methods and nullish unions in domain contracts, not
inferred values or every type alias. See `optionBoundaries` in [the config](../../oxlint.config.ts).
Keep mixed modules like `teams.ts` and `actor.ts` in scope. Route handlers and protocol types outside
these domains still get the other rules. The browser exception does not cover the web server,
server entry points or API routes. Only `adapters/` gets the server fetch exemption, not timers.
An Option exemption does not grant a fetch exemption. JSX style checks do not validate CSS files.

Oxfmt uses 120 columns and semicolons. See [the exclusions](../../.oxfmtrc.json) for generated
files and vendored sources. A clean format check does not imply a clean spacing lint check.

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

## Commands

Use the Node and pnpm versions in [the root manifest](../../package.json). Use the pinned
versions of Effect and its Vitest integration in [the catalog](../../pnpm-workspace.yaml).

- `pnpm check:exact-protocol` type-checks the scripts, the protocol through Exact's symlink and a chat
  consumer that needs no generated app declarations. It sends a decoded message through the mounted chat
  reducer and checks its author and idle state. Local TypeScript resolves imports above the symlink, so
  the root needs the same Effect version as the protocol. This does not run the Exact app or bundle Effect.
- `pnpm format:check` checks formatting. `pnpm format` writes changes across the repository.
- `pnpm lint` runs Oxlint. For a small change, pass the affected paths after the command.
- `pnpm lint:tools` checks the policy code. `pnpm test:lint` exercises the rules and their scope.
- `pnpm lint:effect` runs Effect diagnostics with [the legacy options](effect.json) on each
  TypeScript project, including both server targets. The project determines the types and path
  aliases. Without `--lspconfig` the plugin can report zero files checked.
- `pnpm lint:dead`, `pnpm check:test-kinds` and `pnpm check:css-tokens` run the independent reports.
- `pnpm check:fast` stops at the first failed static check. `pnpm check:strict` also runs policy and
  workspace tests after static checks pass. Neither command publishes or deploys the application.

Use `Schema.TaggedError` for new typed failures. For existing exported errors whose callers rely
on positional arguments and `instanceof`, use `Data.TaggedError`. Do not override a schema
constructor: decoding also constructs the class. Keep protocol validation in the shared
`@do-computer/protocol/requests` entry point so Exact can import wire types without loading it.

## Source and redistribution

- [Dillon Mulroy's anti-slop](https://github.com/dmmulroy/anti-slop/tree/13909c9e07590f5a85d93c62712259fe14a883f7):
  [MIT notice](anti-slop/LICENSE). Keep the [ESLint Stylistic notice](anti-slop/vendor/eslint-stylistic/LICENSE)
  and [adaptation notes](anti-slop/vendor/eslint-stylistic/UPSTREAM.md).
- [Kit Langton's Effect skill](https://github.com/kitlangton/skills/tree/71195e36024ebd2e66c5beac946e81eafd5abc43):
  [MIT notice](../../.agents/skills/effect/LICENSE).
- The [optional-value rule](janet/rules/require-option-for-optional-values.ts) and tests are new for this fork.
  They enforce the legacy policy without including unlicensed Overseer code.
- The other Janet rules and configuration come from the legacy Janet revision above.
