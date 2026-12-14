import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";

export type StreamStatus = "connecting" | "open" | "reconnecting" | "closed";

export type Subscription = { close(): void };

export type Attention = {
  here(): boolean;
  watch(changed: () => void): () => void;
};

const RECONNECT_DELAYS_MS = [500, 1_000, 2_000];
const MAX_RECONNECT_MS = 5_000;
const REST_AFTER_MS = 60_000;

export function reconnectDelay(attempt: number) {
  const delay = RECONNECT_DELAYS_MS[attempt] ?? MAX_RECONNECT_MS;

  return Random.nextBetween(delay, delay * 2);
}

const watch = Effect.fnUntraced(function* (attention: Attention) {
  const changes = yield* Queue.unbounded<boolean>();
  let here = attention.here();

  const stop = attention.watch(() => {
    const next = attention.here();

    if (next === here) return;

    here = next;
    Queue.offerUnsafe(changes, here);
    Queue.flushUnsafe(changes);
  });

  yield* Effect.addFinalizer(() => Effect.sync(stop));

  return changes;
});

export const unattended = Effect.fn("Client.waitForRest")(function* (attention: Attention, ms: number = REST_AFTER_MS) {
  const changes = yield* watch(attention);
  let here = attention.here();

  while (true) {
    if (here) {
      here = yield* Queue.take(changes);
      continue;
    }

    const next = yield* Queue.take(changes).pipe(Effect.timeoutOption(ms));

    if (Option.isNone(next)) return;

    here = next.value;
  }
}, Effect.scoped);

export const attended = Effect.fn("Client.waitForAttention")(function* (attention: Attention) {
  if (attention.here()) return;

  const changes = yield* watch(attention);

  while (!attention.here()) yield* Queue.take(changes);
}, Effect.scoped);
