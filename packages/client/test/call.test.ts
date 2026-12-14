import {
  type CallLine,
  type CallWorkRequest,
  type ChatMessage,
  type ChatState,
  type Json,
  EMPTY_CHAT,
  type StartedCall,
} from "@do-computer/protocol";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vitest";
import { type Heard, playCallScript, voiceReply } from "../src/index.ts";
import { type CallApi, type CallerOptions, createCaller, type VoiceLine } from "../src/call.ts";

/**
 * A call as a device holds it, against a server and a voice that are stood in for: the server
 * records what it is told, and the voice is a line whose events the test sends.
 */
function setUp(dialect: "codex" | "openai" | "scripted" = "codex", more: Partial<CallerOptions> = {}) {
  const told: CallLine[] = [];
  const work: CallWorkRequest[] = [];
  const ended: { id: string; lines: CallLine[] }[] = [];
  const sent: string[] = [];
  const muted: boolean[] = [];
  let closed = false;
  let toVoice: ((data: string) => void) | undefined;
  let lost: (() => void) | undefined;
  let watcher: ((state: ChatState) => void) | undefined;

  const started: StartedCall = {
    id: "call-1",
    dialect,
    sdp: dialect === "scripted" ? null : "answer-sdp",
    voice: "juniper",
    maxSeconds: 1800,
    quietSeconds: 120,
    script: dialect === "scripted" ? [{ hear: "What is on today?" }, { handOn: true }, { say: "Bye." }] : undefined,
  };

  const startCall = vi.fn(async () => started);

  const api: CallApi = {
    calls: async () => ({ available: true, dialect, voices: [], voice: null }),
    startCall,
    callSaid: async (_id, lines) => {
      told.push(...lines);

      return { ok: true };
    },
    callWork: async (_id, input) => {
      work.push(input);

      return { chatId: "main", submissionId: "s1" };
    },
    endCall: async (id, lines = []) => {
      ended.push({ id, lines });

      return { ok: true };
    },
  };

  const line: VoiceLine = {
    send: (events) => sent.push(...events),
    setMuted: (value) => muted.push(value),
    levels: () => ({ you: 0, dood: 0 }),
    close: () => {
      closed = true;
    },
  };

  const caller = createCaller({
    agent: () => api,
    openLine: async (place, onEvent, onLost) => {
      toVoice = onEvent;
      lost = onLost;

      return { line, call: await place("offer-sdp") };
    },
    microphoneProblem: () => "No microphone.",
    follow: (_agent, _chat, onState) => {
      watcher = onState;
      onState(EMPTY_CHAT);

      return () => {
        watcher = undefined;
      };
    },
    origin: () => ({ app: "mobile", device: "iPhone" }),
    ...more,
  });

  return {
    caller,
    api,
    startCall,
    started,
    told,
    work,
    ended,
    sent,
    muted,
    get closed() {
      return closed;
    },
    voice: (event: Json) => toVoice?.(JSON.stringify(event)),
    lose: () => lost?.(),
    chat: (state: ChatState) => watcher?.(state),
    get following() {
      return watcher !== undefined;
    },
  };
}

const readReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      channel: Schema.optionalKey(Schema.String),
      delegation_item_id: Schema.optionalKey(Schema.String),
      content: Schema.optionalKey(Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.String }))),
    }),
  ),
);

function requestId(work: CallWorkRequest[], index: number): string {
  const request = work[index];

  if (!request) throw new Error("Missing call request " + index);

  return request.requestId;
}

const say = (role: ChatMessage["role"], text: string, more: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `${role}-${text}`,
  role,
  status: "done",
  parts: [{ type: "text", text }],
  ...more,
});

const agent = { id: "a1", name: "Juniper" };

describe("a call", () => {
  it("delivers scripted handoffs only to their own request, and stops while awaiting an answer", async () => {
    vi.useFakeTimers();

    try {
      const events: Heard[] = [];
      const line = playCallScript([{ handOn: true }, { handOn: true }], (event) => events.push(event));
      await vi.advanceTimersByTimeAsync(169);
      expect(events).toEqual([{ type: "started" }]);
      await vi.advanceTimersByTimeAsync(1);
      expect(events.at(-1)).toEqual({ type: "handOn", id: "scripted-1" });
      line.send(voiceReply("scripted", "other", "Wrong", "answer"));
      line.send(voiceReply("scripted", "scripted-1", "Wait", "progress"));
      await vi.advanceTimersByTimeAsync(500);
      expect(events).toHaveLength(2);
      line.send(voiceReply("scripted", "scripted-1", "One two", "answer"));
      await vi.advanceTimersByTimeAsync(229);
      expect(events.slice(2)).toEqual([
        { type: "words", who: "dood", text: " One" },
        { type: "words", who: "dood", text: " two" },
      ]);
      await vi.advanceTimersByTimeAsync(1);
      expect(events.at(-1)).toEqual({ type: "line", who: "dood", text: "One two" });
      await vi.advanceTimersByTimeAsync(120);
      expect(events.at(-1)).toEqual({ type: "handOn", id: "scripted-2" });
      line.close();
      line.send(voiceReply("scripted", "scripted-2", "Late", "answer"));
      await vi.advanceTimersByTimeAsync(500);
      expect(events).toHaveLength(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cleans up a server call that finishes placing after hangup", async () => {
    const pending = Promise.withResolvers<StartedCall>();
    const call = setUp();
    const { started } = call;
    vi.spyOn(call.api, "startCall").mockReturnValueOnce(pending.promise);
    const opening = call.caller.start(agent, "main");
    await vi.waitFor(() => expect(call.startCall).toHaveBeenCalledWith({ chatId: "main", sdp: "offer-sdp" }));
    await call.caller.end();
    pending.resolve(started);
    await opening;
    expect(call.ended).toEqual([{ id: started.id, lines: [] }]);
    expect(call.caller.getState().call).toBeUndefined();
  });

  it("ends the local call on a missing server recording and does not submit more work", async () => {
    const call = setUp();
    vi.spyOn(call.api, "callSaid").mockRejectedValueOnce({ status: 404 });
    await call.caller.start(agent, "main");
    call.voice({ type: "turn.done", turn: { role: "user", transcript: "Are you there?" } });
    call.voice({ type: "delegation.created", item: { id: "d1", target: "client" } });
    await vi.waitFor(() => expect(call.ended).toHaveLength(1));
    expect(call.ended[0]?.lines).toEqual([{ who: "you", text: "Are you there?" }]);
    expect(call.caller.getState().problem?.text).toBe("The call was ended from somewhere else.");
    expect(call.work).toEqual([]);
  });

  it("does not place a call after hanging up while the microphone was opening", async () => {
    const permission = Promise.withResolvers<void>();

    const microphone = vi.fn(async (place: Parameters<CallerOptions["openLine"]>[0]) => {
      await permission.promise;
      await place("late offer");
      throw new Error("The line is no longer available");
    });

    const call = setUp("codex", { openLine: microphone });
    const opening = call.caller.start(agent, "main");
    await vi.waitFor(() => expect(microphone).toHaveBeenCalledOnce());
    await call.caller.end();
    permission.resolve();
    await opening;
    expect(call.startCall).not.toHaveBeenCalled();
    expect(call.caller.getState().problem).toBeUndefined();
  });

  it("ends a placed call if the device rejects the answer", async () => {
    const call = setUp("codex", {
      openLine: async (place) => {
        await place("offer");
        throw new Error("Invalid answer");
      },
    });

    await call.caller.start(agent, "main");
    expect(call.ended).toEqual([{ id: "call-1", lines: [] }]);
    expect(call.caller.getState().problem?.text).toBe("Invalid answer");
  });

  it("retries unsent lines in order, then releases the voice and the pending record", async () => {
    vi.useFakeTimers();

    try {
      const call = setUp();
      vi.spyOn(call.api, "callSaid").mockRejectedValueOnce(new Error("Offline"));
      await call.caller.start(agent, "main");
      call.voice({ type: "session.started" });
      call.voice({ type: "turn.done", turn: { role: "user", transcript: "One" } });
      await vi.advanceTimersByTimeAsync(800);
      expect(call.told).toEqual([]);
      call.voice({ type: "turn.done", turn: { role: "assistant", transcript: "Two" } });
      await vi.advanceTimersByTimeAsync(800);
      expect(call.told.map((line) => line.text)).toEqual(["One", "Two"]);
      await call.caller.end();
      await vi.advanceTimersByTimeAsync(299);
      expect(call.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(call.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(24_699);
      expect(call.caller.getState().wrapUp).toBeDefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(call.caller.getState().wrapUp).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not pass a previous call's error to a new voice line", async () => {
    const pending = Promise.withResolvers<never>();
    const call = setUp();
    const requested = vi.spyOn(call.api, "callWork").mockReturnValue(pending.promise);
    await call.caller.start(agent, "main");
    call.voice({ type: "delegation.created", item: { id: "d1", target: "client" } });
    await vi.waitFor(() => expect(requested).toHaveBeenCalledOnce());
    await call.caller.end();
    await call.caller.start({ id: "other", name: "Fern" }, "other");
    const before = call.sent.slice();
    pending.reject(new Error("Previous conversation"));
    await pending.promise.catch(() => undefined);
    expect(call.sent).toEqual(before);
    await call.caller.end();
  });

  it("does not submit spoken words after hanging up during origin lookup", async () => {
    const origin = Promise.withResolvers<undefined>();
    const lookup = vi.fn(() => origin.promise);
    const call = setUp("codex", { origin: lookup });
    await call.caller.start(agent, "main");
    call.voice({ type: "delegation.created", item: { id: "d1", target: "client" } });
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    await call.caller.end();
    origin.resolve(undefined);
    await origin.promise;
    expect(call.work).toHaveLength(0);
  });

  it("does not let a previous scripted call start the next call's session", async () => {
    vi.useFakeTimers();

    try {
      const call = setUp("scripted");
      await call.caller.start(agent, "main");
      await vi.advanceTimersByTimeAsync(25);
      await call.caller.end();
      await call.caller.start({ id: "other", name: "Fern" }, "other");
      await vi.advanceTimersByTimeAsync(25);
      expect(call.caller.getState().call?.startedAt).toBeUndefined();
      await vi.advanceTimersByTimeAsync(25);
      expect(call.caller.getState().call?.phase).toBe("listening");
      await call.caller.end();
    } finally {
      vi.useRealTimers();
    }
  });

  it("is connecting until the voice is ready, then listens, and keeps what each side said once", async () => {
    const call = setUp("codex");
    const starting = call.caller.start(agent, "main");
    // It shows at once, before anything is known.
    expect(call.caller.getState().call).toMatchObject({ agentName: "Juniper", phase: "starting" });
    await starting;
    expect(call.startCall).toHaveBeenCalledWith({ chatId: "main", sdp: "offer-sdp" });
    expect(call.caller.getState().call?.phase).toBe("connecting");
    call.voice({ type: "session.started" });
    expect(call.caller.getState().call).toMatchObject({ phase: "listening" });
    expect(call.caller.getState().call?.startedAt).toBeTypeOf("number");

    call.voice({ type: "input_transcript.added", item: { text: " Hello" } });
    call.voice({ type: "input_transcript.added", item: { text: " there" } });
    expect(call.caller.getState().call?.you).toBe(" Hello there");
    call.voice({ type: "turn.done", turn: { role: "user", transcript: "Hello there" } });
    call.voice({ type: "output_transcript.added", item: { text: " Hi!" } });
    call.voice({ type: "turn.done", turn: { role: "assistant", transcript: "Hi!" } });
    expect(call.caller.getState().call?.lines).toEqual([
      { who: "you", text: "Hello there" },
      { who: "dood", text: "Hi!" },
    ]);

    await call.caller.end();
    expect(call.caller.getState().call).toBeUndefined();
    // The server is told everything, once, and the chat waits for the record of this call.
    expect(call.ended).toHaveLength(1);
    expect([...call.told, ...call.ended.flatMap((entry) => entry.lines)]).toEqual([
      { who: "you", text: "Hello there" },
      { who: "dood", text: "Hi!" },
    ]);
    expect(call.caller.getState().wrapUp).toEqual({
      agentId: "a1",
      chatId: "main",
      callId: "call-1",
    });
    expect(call.sent.at(-1)).toBe(JSON.stringify({ type: "session.close" }));
  });

  it("hands on what was asked, follows the main chat, and gives what the Janet sends to the voice", async () => {
    const call = setUp("codex");
    await call.caller.start(agent, "main");
    call.voice({ type: "session.started" });
    call.voice({
      type: "delegation.created",
      item: {
        id: "d1",
        target: "client",
        content: [{ type: "input_text", text: "What is in my calendar?" }],
      },
    });
    await vi.waitFor(() => expect(call.work).toHaveLength(1));
    expect(call.work[0]).toMatchObject({
      text: "What is in my calendar?",
      from: { app: "mobile", device: "iPhone" },
    });
    await vi.waitFor(() => expect(call.following).toBe(true));
    expect(call.caller.getState().call).toMatchObject({
      works: [{ id: "d1", ask: "What is in my calendar?", done: false }],
    });

    // The Janet is at work on it: the step it is on is shown.
    const asked = say("user", "What is in my calendar?", {
      spoken: { call: "call-1", request: requestId(call.work, 0) },
    });

    call.chat({
      ...EMPTY_CHAT,
      busy: true,
      messages: [
        asked,
        {
          id: "working",
          role: "assistant",
          status: "streaming",
          parts: [
            {
              type: "tool",
              toolCallId: "t1",
              name: "bash",
              args: { command: "cal" },
              status: "running",
            },
          ],
        },
      ],
    });
    expect(call.caller.getState().call?.works[0]?.step).toBeTruthy();

    // It sent something while still at work, as it does when it hands the rest to a sub-agent:
    // the voice is given that to say at once, and the work is done.
    call.chat({
      ...EMPTY_CHAT,
      busy: true,
      messages: [
        asked,
        {
          ...say("assistant", ""),
          parts: [{ type: "thinking", text: "On it, through a helper.", written: true }],
        },
        say("assistant", "Lunch with Sam at one."),
      ],
    });

    const answer = call.sent
      .map((event) => readReply(event))
      .find((event) => event.type === "delegation.context.append" && event.channel === "speakable");

    expect(answer?.content).toEqual([{ type: "input_text", text: "Lunch with Sam at one." }]);
    expect(call.caller.getState().call?.works[0]?.done).toBe(true);
    await call.caller.end();
    expect(call.following).toBe(false);
  });

  it("never gives the voice a send that failed as the Janet's answer", async () => {
    const call = setUp("codex");
    await call.caller.start(agent, "main");
    call.voice({ type: "session.started" });
    call.voice({
      type: "delegation.created",
      item: { id: "d1", target: "client", content: [{ type: "input_text", text: "The report?" }] },
    });
    await vi.waitFor(() => expect(call.work).toHaveLength(1));
    await vi.waitFor(() => expect(call.following).toBe(true));

    const asked = say("user", "The report?", {
      spoken: { call: "call-1", request: requestId(call.work, 0) },
    });

    // Where it speaks only through `send`: one that failed, then the one that went.
    call.chat({
      ...EMPTY_CHAT,
      messages: [
        asked,
        say("assistant", "Here it is.", { id: "send:ok" }),
        say("assistant", "Here it is again.", { id: "send:x", notSent: "could not find it" }),
      ],
    });

    const spoken = call.sent
      .map((event) => readReply(event))
      .filter((event) => event.type === "delegation.context.append" && event.channel === "speakable");

    expect(spoken.map((event) => event.content)).toEqual([[{ type: "input_text", text: "Here it is." }]]);
    await call.caller.end();
  });

  /** Two things handed on in one call, d1 and d2, each in the chat as said out loud. */
  async function twoHandoffs() {
    const call = setUp("codex");
    await call.caller.start(agent, "main");
    call.voice({ type: "session.started" });

    const handOn = (id: string, text: string) =>
      call.voice({
        type: "delegation.created",
        item: { id, target: "client", content: [{ type: "input_text", text }] },
      });

    handOn("d1", "What is in my calendar?");
    await vi.waitFor(() => expect(call.work).toHaveLength(1));
    handOn("d2", "And the weather?");
    await vi.waitFor(() => expect(call.work).toHaveLength(2));
    const spoken = (index: number) => ({ spoken: { call: "call-1", request: requestId(call.work, index) } });

    /** What each was answered with, in the order it was. */
    const answers = () =>
      call.sent
        .map((event) => readReply(event))
        .filter((event) => event.type === "delegation.context.append" && event.channel === "speakable")
        .map((event) => [event.delegation_item_id, event.content?.[0]?.text]);

    return { call, spoken, answers };
  }

  it("answers two things handed on in one run with what that run sent", async () => {
    const { call, spoken, answers } = await twoHandoffs();
    // The second joined the run answering the first, which sent once, after both.
    call.chat({
      ...EMPTY_CHAT,
      messages: [
        say("user", "What is in my calendar?", spoken(0)),
        say("user", "And the weather?", spoken(1)),
        say("assistant", "Lunch with Sam at one, and sunny all day."),
      ],
    });
    expect(answers()).toEqual([
      ["d1", "Lunch with Sam at one, and sunny all day."],
      ["d2", "Lunch with Sam at one, and sunny all day."],
    ]);
    expect(call.caller.getState().call?.works.map((work) => work.done)).toEqual([true, true]);
    await call.caller.end();
  });

  it("answers the first thing handed on with what was sent before the second came", async () => {
    const { call, spoken, answers } = await twoHandoffs();
    // The first was answered before the second was handed on, and the chat is first seen at
    // rest: each is answered with its own words, and the second is not said twice.
    call.chat({
      ...EMPTY_CHAT,
      messages: [
        say("user", "What is in my calendar?", spoken(0)),
        say("assistant", "Lunch with Sam at one."),
        say("user", "And the weather?", spoken(1)),
        say("assistant", "Sunny all day."),
      ],
    });
    expect(answers()).toEqual([
      ["d1", "Lunch with Sam at one."],
      ["d2", "Sunny all day."],
    ]);
    await call.caller.end();
  });

  it("mutes the microphone and says so, and hears again when unmuted", async () => {
    const call = setUp("openai");
    await call.caller.start(agent, "main");
    call.voice({ type: "session.started" });
    call.caller.setMuted(true);
    expect(call.muted).toEqual([true]);
    expect(call.caller.getState().call?.muted).toBe(true);
    call.caller.setMuted(false);
    expect(call.muted).toEqual([true, false]);
    await call.caller.end();
  });

  it("says why it could not start where the microphone was refused, and places no call", async () => {
    const call = setUp("codex", {
      openLine: async () => {
        throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
      },
      microphoneProblem: (error) =>
        error instanceof Error && error.name === "NotAllowedError" ? "Allow the microphone." : "Something else.",
    });

    await call.caller.start(agent, "main");
    expect(call.caller.getState()).toMatchObject({
      call: undefined,
      problem: { agentId: "a1", text: "Allow the microphone." },
      wrapUp: undefined,
    });
    expect(call.startCall).not.toHaveBeenCalled();
    call.caller.clearProblem();
    expect(call.caller.getState().problem).toBeUndefined();
  });

  it("ends by itself when its line is lost, and says so", async () => {
    const call = setUp("codex");
    await call.caller.start(agent, "main");
    call.lose();
    await vi.waitFor(() => expect(call.ended).toHaveLength(1));
    expect(call.caller.getState().problem?.text).toBe("The call was cut off.");
  });

  it("is one at a time: a second call while one is on does nothing", async () => {
    const call = setUp("codex");
    await call.caller.start(agent, "main");
    await call.caller.start({ id: "a2", name: "Basil" }, "other");
    expect(call.caller.getState().call?.agentId).toBe("a1");
    expect(call.startCall).toHaveBeenCalledTimes(1);
    await call.caller.end();
  });

  it("plays a script where the server hands one over, with no line of sound at all", async () => {
    const call = setUp("scripted", {
      openLine: async () => {
        throw new Error("a scripted call opens no line");
      },
    });

    await call.caller.start(agent, "main");
    await vi.waitFor(() => expect(call.work).toHaveLength(1));
    expect(call.work[0]?.text).toBe("What is on today?");
    await vi.waitFor(() => expect(call.following).toBe(true));

    const asked = say("user", "What is on today?", {
      spoken: { call: "call-1", request: requestId(call.work, 0) },
    });

    call.chat({ ...EMPTY_CHAT, messages: [asked, say("assistant", "Nothing much.")] });
    await vi.waitFor(() =>
      expect(call.caller.getState().call?.lines.map((line) => line.text)).toEqual([
        "What is on today?",
        "Nothing much.",
        "Bye.",
      ]),
    );
    await call.caller.end();
  });

  it("gives back what the server was not told when the device goes away in the middle of it", async () => {
    const call = setUp("openai");
    expect(call.caller.leaving()).toBeUndefined();
    await call.caller.start(agent, "main");
    call.voice({ type: "session.started" });
    call.voice({ type: "session.input_transcript.delta", delta: "Half a sentence" });
    expect(call.caller.leaving()).toEqual({
      agentId: "a1",
      callId: "call-1",
      lines: [{ who: "you", text: "Half a sentence" }],
    });
    await call.caller.end();
  });
});
