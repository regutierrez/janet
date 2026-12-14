import type { CallDialect } from "@do-computer/protocol";
import { absurd } from "effect/Function";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * What the voice on a call says to the device, and what the device says back, in one set of
 * names. A call paid for by a ChatGPT subscription and one paid for by an OpenAI key carry the
 * same things under different names, and this is where each is read and written.
 */

/** What the voice told the device. */
export type Heard =
  /** The voice is ready to talk. */
  | { type: "started" }
  /** More words of what one of the two is saying. */
  | { type: "words"; who: "you" | "dood"; text: string }
  /** One of the two has finished saying something, and this is all of it. */
  | { type: "line"; who: "you" | "dood"; text: string }
  /**
   * The voice hands something on to the agent. `ask` is the request in words, where the voice
   * gives it; where it does not, it is what the person said last.
   */
  | { type: "handOn"; id: string; ask?: string }
  | { type: "closed" }
  | { type: "error"; message: string };

const Start = Schema.Struct({ type: Schema.tag("session.started") });
const End = Schema.Struct({ type: Schema.tag("session.closed") });

const Failure = Schema.Struct({
  type: Schema.tag("error"),
  error: Schema.optionalKey(Schema.Unknown),
  message: Schema.optionalKey(Schema.Unknown),
});

const Request = Schema.Struct({ id: Schema.String, target: Schema.Literal("client") });
const Input = Schema.Struct({ type: Schema.tag("input_text"), text: Schema.String });
const decodeText = Schema.decodeUnknownOption(Schema.String);
const decodeProblem = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));
const decodeContent = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));
const decodeInput = Schema.decodeUnknownOption(Input);

const CodexEvent = Schema.Union([
  Start,
  End,
  Failure,
  Schema.Struct({
    type: Schema.Literals(["input_transcript.added", "output_transcript.added"]),
    item: Schema.Struct({ text: Schema.String }),
  }),
  Schema.Struct({
    type: Schema.tag("turn.done"),
    turn: Schema.Struct({ role: Schema.Literals(["user", "assistant"]), transcript: Schema.String }),
  }),
  Schema.Struct({
    type: Schema.tag("delegation.created"),
    item: Schema.Struct({ ...Request.fields, content: Schema.optionalKey(Schema.Unknown) }),
  }),
]);

const decodeCodex = Schema.decodeUnknownOption(Schema.fromJsonString(CodexEvent));

const OpenAIEvent = Schema.Union([
  Start,
  End,
  Failure,
  Schema.Struct({
    type: Schema.Literals(["session.input_transcript.delta", "session.output_transcript.delta"]),
    delta: Schema.String,
  }),
  Schema.Struct({ type: Schema.tag("session.delegation.created"), delegation: Request }),
]);

const decodeOpenAI = Schema.decodeUnknownOption(Schema.fromJsonString(OpenAIEvent));

const explain = (message: string) =>
  /voice session access denied/i.test(message)
    ? "The call was refused. Its voice may be one this kind of call cannot speak in: choose another in the Janet's settings."
    : message;

export function readVoiceEvent(dialect: CallDialect, data: string): Heard | null {
  const decoded: Option.Option<typeof CodexEvent.Type | typeof OpenAIEvent.Type> =
    dialect === "openai" ? decodeOpenAI(data) : decodeCodex(data);

  if (Option.isNone(decoded)) return null;

  const event = decoded.value;

  switch (event.type) {
    case "session.started":
      return { type: "started" };
    case "session.closed":
      return { type: "closed" };
    case "error": {
      const message = decodeProblem(event.error).pipe(
        Option.map((problem) => problem.message),
        Option.orElse(() => decodeText(event.message)),
        Option.getOrElse(() => "The call ran into a problem."),
      );

      return { type: "error", message: explain(message) };
    }

    case "session.input_transcript.delta":
    case "session.output_transcript.delta":
      return event.delta === ""
        ? null
        : { type: "words", who: event.type === "session.input_transcript.delta" ? "you" : "dood", text: event.delta };
    case "input_transcript.added":
    case "output_transcript.added":
      return event.item.text === ""
        ? null
        : { type: "words", who: event.type === "input_transcript.added" ? "you" : "dood", text: event.item.text };
    case "turn.done": {
      const text = event.turn.transcript.trim();

      return text === "" ? null : { type: "line", who: event.turn.role === "user" ? "you" : "dood", text };
    }

    case "session.delegation.created":
      return { type: "handOn", id: event.delegation.id };
    case "delegation.created": {
      const { id, content } = event.item;
      const parts = Option.getOrElse(decodeContent(content), () => []);

      const ask = parts
        .flatMap((part) => {
          const input = decodeInput(part);

          return Option.isSome(input) ? [input.value.text] : [];
        })
        .join("")
        .trim();

      return ask === "" ? { type: "handOn", id } : { type: "handOn", id, ask };
    }

    default:
      return absurd(event);
  }
}

/** The longest one piece of an answer can be, on a call of each kind. */
const CODEX_PIECE_BYTES = 480;
const OPENAI_ANSWER_CHARS = 1_800;

/** How many pieces of an answer are sent. What is longer than that is in the chat. */
const MAX_PIECES = 4;

const bytes = (said: string) => new TextEncoder().encode(said).length;

/** Cut what is to be said into pieces that each fit, at the ends of sentences where it can. */
export function pieces(said: string, limit = CODEX_PIECE_BYTES, most = MAX_PIECES): string[] {
  const out: string[] = [];
  let rest = said.replace(/\s+/g, " ").trim();

  while (rest !== "" && out.length < most) {
    if (bytes(rest) <= limit) {
      out.push(rest);
      break;
    }

    // As much as fits, by characters, since a character can be several bytes.
    let end = Math.min(rest.length, limit);

    while (end > 1 && bytes(rest.slice(0, end)) > limit) end--;
    const head = rest.slice(0, end);
    const stop = Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! "));
    const cut = stop > end * 0.4 ? stop + 1 : head.lastIndexOf(" ") > end * 0.4 ? head.lastIndexOf(" ") : end;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }

  return out;
}

let sent = 0;
const eventId = () => `dc_${Date.now().toString(36)}_${(sent++).toString(36)}`;

/**
 * What to send the voice to have it say the agent's answer to something it handed on, or to let
 * it know how the work is going meanwhile. Progress is the voice's to mention or not.
 */
export function voiceReply(dialect: CallDialect, id: string, said: string, kind: "answer" | "progress"): string[] {
  if (dialect === "openai") {
    const content = said.length > OPENAI_ANSWER_CHARS ? `${said.slice(0, OPENAI_ANSWER_CHARS - 1).trimEnd()}…` : said;

    return [
      JSON.stringify({
        type: kind === "answer" ? "session.commentary.append" : "session.thinking.append",
        event_id: eventId(),
        delegation_id: id,
        content,
      }),
    ];
  }

  return pieces(said).map((piece) =>
    JSON.stringify({
      type: "delegation.context.append",
      delegation_item_id: id,
      channel: kind === "answer" ? "speakable" : "commentary",
      content: [{ type: "input_text", text: piece }],
    }),
  );
}

/** What to send the voice to end the call. */
export const voiceClose = () => JSON.stringify({ type: "session.close" });
