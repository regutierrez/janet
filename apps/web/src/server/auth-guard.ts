import { AsyncLocalStorage } from "node:async_hooks";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Where Better Auth keeps what every copy of it in a process shares. */
const SHARED = Symbol.for("better-auth:global");

/** The stores Better Auth keeps there. It makes each the first time something asks for it. */
export const AUTH_STORES = ["requestStateAsyncStorage", "endpointContextAsyncStorage", "adapterAsyncStorage"] as const;

type Shared = { version?: string; epoch: number; context: Record<string, unknown> };

/**
 * Make Better Auth's stores before it asks for them.
 *
 * Left to itself it makes each on the first call that needs one, and to make one it waits for
 * `import("node:async_hooks")`: a promise it keeps for as long as the process lives, and waits
 * on in every call until the store is there. On Workers a promise is settled by the request
 * that was running when it was started. If that request goes away first, as when a browser
 * gives up on it, the promise is never settled, the store is never made, and every later check
 * of who is signed in waits in that isolate for good. Nothing else is wrong there, so the pages
 * arrive and then nothing in them does. On do.computer on 2026-10-10 a quarter of connections
 * were to an isolate like that, a quarter of an hour after a deploy.
 *
 * Made here, from an import that nothing waits for, the stores are found already there and
 * that promise is never asked.
 */
export function seedAuthStores(): void {
  const holder = globalThis as unknown as Record<symbol, Shared | undefined>;
  const shared = (holder[SHARED] ??= { epoch: 1, context: {} });
  for (const store of AUTH_STORES) shared.context[store] ??= new AsyncLocalStorage();
}

/**
 * Better Auth is not to compare the tables with what it expects.
 *
 * It otherwise does when an instance is first used, once, and every call on that instance waits
 * for that one comparison: a promise kept on the instance. On Workers it is never finished if
 * the request it was started in goes away first, which a page does to one of its requests each
 * time it loads, and every later call then waits for good. This is the promise that was found
 * to be the one, after `seedAuthStores` had not been enough. The tables are brought up to date
 * before an instance is made, so there is nothing for the comparison to find.
 */
export const NO_SHARED_SCHEMA_CHECK = { database: { validateSchema: false } } as const;

/** The stores as they are now, by name: for the test that says none is left to be waited for. */
export function authStores(): Record<string, unknown> {
  const holder = globalThis as unknown as Record<symbol, Shared | undefined>;
  return holder[SHARED]?.context ?? {};
}

export class SignInCheckStuck extends Schema.TaggedError<SignInCheckStuck>()("SignInCheckStuck", {
  message: Schema.String,
}) {}

const askRenewing = Effect.fn("AuthGuard.askTwice")(function* <T>(
  ask: () => Promise<T>,
  ms: number,
  renew: () => void,
  report: (message: string) => void,
) {
  const attempt = Effect.promise(ask).pipe(Effect.timeoutOption(ms));
  const first = yield* attempt;

  if (Option.isSome(first)) return first.value;

  renew();
  report(`no answer in ${ms} ms: asking again of a new instance`);

  const second = yield* attempt;

  if (Option.isSome(second)) return second.value;

  renew();
  report(`no answer in ${ms} ms, twice: giving up`);

  return yield* new SignInCheckStuck({ message: "Who is signed in could not be checked. Try again in a moment." });
});

/**
 * Ask, and if no answer comes in `ms`, ask once more after `renew` has let go of whatever the
 * first was waiting on. If that is not answered either, throw: a request that fails can be
 * made again, and one that waits for good cannot.
 */
export function askTwice<T>(
  ask: () => Promise<T>,
  options: { ms: number; renew: () => void; report?: (message: string) => void },
): Promise<T> {
  return Effect.runPromise(askRenewing(ask, options.ms, options.renew, options.report ?? (() => undefined)));
}
