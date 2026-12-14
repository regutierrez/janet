# AGENTS.md

## pi-durable

Whenever you are unsure how to use `@earendil-works/pi-durable` (or the other pi packages), clone
https://github.com/earendil-works/pi and read its source and examples before guessing:

```sh
git clone --depth 1 https://github.com/earendil-works/pi /tmp/pi
```

The durable package is `packages/durable`; examples are in `packages/*/examples` (for example
`packages/agent/examples` and `packages/coding-agent/examples`).

## Checks and code policy

Use the existing workspace checks and the tests for the affected package. Keep tests local with
fakes or the echo model. Do not use real models or accounts. Wait for observable state, not timers.

Use `pnpm format:check` for Oxfmt and `pnpm check` for workspace type checks. Run the
[lint and Effect checks](tools/oxlint/README.md) for changed code. `pnpm check:strict` includes
reports that still fail on existing code. Do not suppress findings or install missing tools to make
a check pass. Keep exceptions in `oxlint.config.ts` with a reason, never inline.
In new TypeScript, use names and tests instead of prose comments. For a necessary non-const
assertion, put a `// SAFETY:` line above it that explains the invariant. Do not mock modules.
Prefer end-to-end tests in the app's Playwright directory, then property tests and interaction
tests. Give new unit tests a reason in [the allowlist](scripts/unit-allowlist.json). The
[standalone reports](tools/oxlint/README.md#independent-reports) list remaining migration work.

## Effect v4

Use Effect 4 from the workspace catalog. Keep existing protocols and Promise entry points working.
Before writing Effect code, read the installed `effect/AGENTS.md` in the consuming workspace,
then [the Effect skill](.agents/skills/effect/SKILL.md) and its relevant references. Use the
installed version for APIs. This file takes precedence for project policy.

- Use `Schema.Struct` and a same-name interface for records. Reserve `Schema.Class` for methods or
  identity. Use `Schema.TaggedStruct` or `Schema.TaggedError`, never `Schema.TaggedClass`.
- Use `Option.Option<A>` for optional server, agent and supervisor domain values. Convert null,
  undefined and omitted fields at the boundary. Keep protocol and Pi wire formats intact.
- Use `Effect.fn("Service.operation")` for service methods, `Config` for settings, `HttpClient`
  for requests and `Schedule` for retries. Test with fake layers, `TestClock` and `Deferred`.
