import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { RESTART_EXIT_CODE } from "./update.ts";

const SETTLED_AFTER_MS = 30_000;

export type SupervisorOptions = {
  readonly work: () => Promise<number>;
  readonly stopping: () => boolean;
  readonly restore: () => Promise<boolean>;
  readonly onBad: () => void | Promise<void>;
  readonly log: (message: string) => void;
};

const runWorker = Effect.fn("Supervisor.runWorker")(function* (options: SupervisorOptions, now: Effect.Effect<number>) {
  let fresh = false;

  for (;;) {
    const startedAt = yield* now;
    const code = yield* Effect.promise(options.work);

    if (options.stopping()) return code;

    if (code === RESTART_EXIT_CODE) {
      options.log("Updated. Starting the new daemon.");
      fresh = true;
      continue;
    }

    if (!fresh || code === 0 || (yield* now) - startedAt >= SETTLED_AFTER_MS) return code;

    if (!(yield* Effect.promise(options.restore))) return code;
    yield* Effect.promise(() => Promise.resolve(options.onBad()));
    options.log("The new daemon would not start, so the one before it is back.");
    fresh = false;
  }
});

export function supervise(options: SupervisorOptions, now = Clock.currentTimeMillis): Promise<number> {
  return Effect.runPromise(runWorker(options, now));
}
