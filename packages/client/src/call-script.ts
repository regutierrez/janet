import type { CallScriptStep } from "@do-computer/protocol";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Heard } from "./call-events.ts";
import type { VoiceLine } from "./call.ts";

const SpokenAnswer = Schema.Struct({
  type: Schema.Literal("delegation.context.append"),
  channel: Schema.Literal("speakable"),
  delegation_item_id: Schema.String,
  content: Schema.Array(Schema.Struct({ text: Schema.String })),
});

const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(SpokenAnswer));

export function playCallScript(script: readonly CallScriptStep[], onEvent: (event: Heard) => void): VoiceLine {
  let pending = Option.none<{ id: string; answer: Deferred.Deferred<string> }>();

  const words = Effect.fnUntraced(function* (who: "you" | "dood", said: string) {
    for (const word of said.split(" ")) {
      onEvent({ type: "words", who, text: " " + word });
      yield* Effect.sleep(40);
    }
  });

  const finished = Effect.fnUntraced(function* (who: "you" | "dood", text: string) {
    yield* Effect.sleep(150);
    onEvent({ type: "line", who, text });
  });

  const play = Effect.fn("Calls.playScript")(function* () {
    yield* Effect.sleep(50);
    onEvent({ type: "started" });
    let count = 0;
    let skip = false;

    for (const [index, step] of script.entries()) {
      if (skip) {
        skip = false;
        continue;
      }

      yield* Effect.sleep(120);

      if ("say" in step) {
        yield* words("dood", step.say);
        yield* finished("dood", step.say);
        continue;
      }

      if ("hear" in step) {
        yield* words("you", step.hear);
        const next = script[index + 1];

        if (next === undefined || !("handOn" in next)) {
          yield* finished("you", step.hear);
          continue;
        }

        skip = true;
      }

      const id = "scripted-" + ++count;
      const answer = yield* Deferred.make<string>();
      pending = Option.some({ id, answer });

      if ("hear" in step) {
        onEvent({ type: "handOn", id, ask: step.hear });
        yield* finished("you", step.hear);
      } else {
        onEvent({ type: "handOn", id });
      }

      const said = yield* Deferred.await(answer);
      pending = Option.none();
      yield* words("dood", said);
      yield* finished("dood", said);
    }
  });

  const stop = Effect.runCallback(play(), {
    onExit: () => {
      pending = Option.none();
    },
  });

  return {
    send(events) {
      if (Option.isNone(pending)) return;

      const { id, answer } = pending.value;

      const parts = events.flatMap((frame) => {
        const decoded = decodeAnswer(frame);

        if (Option.isNone(decoded) || decoded.value.delegation_item_id !== id) return [];

        return decoded.value.content.map((part) => part.text);
      });

      if (parts.length > 0) Deferred.doneUnsafe(answer, Effect.succeed(parts.join(" ")));
    },
    setMuted() {},
    levels: () => ({ you: 0, dood: 0 }),
    close: () => stop(),
  };
}
