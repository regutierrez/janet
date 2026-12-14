import {
  type CallDialect,
  type CallLine,
  type CallWorkRequest,
  type CallWorkResponse,
  type CallsState,
  type ChatMessage,
  type ChatState,
  EMPTY_CHAT,
  type MessageOrigin,
  randomId,
  type StartCallRequest,
  type StartedCall,
  toolActivity,
} from "@do-computer/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { type Heard, readVoiceEvent, voiceClose, voiceReply } from "./call-events.ts";
import { playCallScript } from "./call-script.ts";
import { addWords, NOTHING_SAID, type Said, takePause, takePauses, turnDone } from "./call-said.ts";

/**
 * A voice call with a Janet, as one device holds it. The sound goes straight between the device
 * and the provider of the voice; the server starts the call and keeps what was said. The voice
 * is not the Janet and can only talk: what it hands on is sent to the Janet's main chat, where the
 * call is held, as a message said out loud. What the Janet sends there in answer is handed back for
 * the voice to say; what takes longer it hands to a sub-agent, as it does any work.
 *
 * Everything here is the same in a browser and on a phone. What differs is handed in: how the
 * sound is carried (`openLine`), how a chat is followed, and where a message is from. There is
 * one call at a time.
 */

/**
 * `starting`: the microphone is being asked for. `connecting`: the call is being placed.
 * `listening`: nobody is talking. `hearing`: the person is. `speaking`: the Janet's voice is.
 * `working`: the Janet has been handed something and has not answered yet.
 */
export type CallPhase = "starting" | "connecting" | "listening" | "hearing" | "speaking" | "working";

/** Something the voice handed on to the Janet, and what the Janet is doing about it right now. */
export type CallWork = { id: string; ask: string; done: boolean; step?: string };

export type CallView = {
  agentId: string;
  agentName: string;
  /** The chat the call is held in, the main chat, where what it hands on goes. */
  chatId: string;
  phase: CallPhase;
  /** When the voice was ready to talk. Until then nothing is counted. */
  startedAt: number | undefined;
  muted: boolean;
  /** What has been said, each thing once it was finished. */
  lines: CallLine[];
  /** What each of the two is in the middle of saying. */
  you: string;
  dood: string;
  works: CallWork[];
};

/** Why a call could not be started, or ended by itself, for the Janet it was with. */
export type CallProblem = { agentId: string; text: string };

/**
 * A call that has just ended, until its record turns up in its chat: what was said is written
 * up by the server, which takes a moment.
 */
export type CallWrapUp = { agentId: string; chatId: string; callId: string };

/** All a device shows of calls: the one that is on, why one ended, and one being written up. */
export type CallerState = {
  call: CallView | undefined;
  problem: CallProblem | undefined;
  wrapUp: CallWrapUp | undefined;
};

/** What carries a call: the real thing, or a script played in its place. */
export type VoiceLine = {
  send(events: string[]): void;
  setMuted(muted: boolean): void;
  /** How loud the person and the voice are right now, 0 to 1. Zero where it cannot be told. */
  levels(): { you: number; dood: number };
  close(): void;
};

/**
 * Open a real call: the microphone up, the voice down, and events beside them. `place` is given
 * the device's offer and places the call with it; `onEvent` is each event from the voice as it
 * came; `onLost` is the line dropping by itself. It rejects with the microphone's own error
 * where that is what failed.
 */
export type OpenVoiceLine = (
  place: (offer: string) => Promise<StartedCall>,
  onEvent: (data: string) => void,
  onLost: () => void,
) => Promise<{ line: VoiceLine; call: StartedCall }>;

/** What the caller asks of the server, which is the agent's part of the client. */
export type CallApi = {
  calls(): Promise<CallsState>;
  startCall(input: StartCallRequest): Promise<StartedCall>;
  callSaid(callId: string, lines: CallLine[]): Promise<unknown>;
  callWork(callId: string, input: CallWorkRequest): Promise<CallWorkResponse>;
  endCall(callId: string, lines?: CallLine[]): Promise<unknown>;
};

export type CallerOptions = {
  agent(agentId: string): CallApi;
  openLine: OpenVoiceLine;
  /** What went wrong asking for the microphone, in words this device's person can act on. */
  microphoneProblem(error: unknown): string;
  /**
   * Follow a chat for as long as the call needs it: `onState` with each new state of it,
   * starting from its current one. Gives back how to stop.
   */
  follow(agentId: string, chatId: string, onState: (state: ChatState) => void): () => void;
  /** Where what is handed on is said from, as with a message that was typed. */
  origin?(): MessageOrigin | undefined | Promise<MessageOrigin | undefined>;
  /** The Janet's voice made a sound, `amount` how loud where that is known: its mouth moves. */
  onVoice?(agentId: string, amount?: number): void;
};

/**
 * How long one side may be quiet in the middle of a sentence before what it said counts as
 * said, on a call that never says when somebody has finished.
 */
const SENTENCE_MS = 1_600;

/**
 * The same, on a call that does say: it says so a couple of seconds after the last word, so
 * this is only for a turn whose end never comes.
 */
const TURN_MS = 8_000;

/** How long a sound keeps a face moving after it stops. */
const SOUND_MS = 350;

/** How loud counts as talking, of the 0 to 1 a level is given as. */
const TALKING = 0.035;

/** How often the Janet's steps are passed on to its voice while it works, and how many. */
const PROGRESS_MS = 4_000;
const MAX_PROGRESS = 5;

/** How long the Janet is waited for before the voice is told to say the answer will be in the chat. */
const ANSWER_MS = 4 * 60_000;

/** How long a call's record is waited for once it has ended. */
const WRAP_UP_MS = 25_000;

type Handoff = {
  id: string;
  /** The id it was sent under, by which its message in the chat is known. */
  request: string;
  sentAt: number;
  /** The steps that have been passed on, and when the last was. */
  told: Set<string>;
  toldAt: number;
};

type Session = {
  agentId: string;
  chatId: string;
  /** The chat its work is done in, once the server has said which. */
  workChatId: string | undefined;
  /** That chat as it last stood. */
  workChat: ChatState;
  dialect: CallDialect | undefined;
  id: string | undefined;
  line: VoiceLine | undefined;
  /** Lines the server has not been told. */
  unsent: CallLine[];
  handoffs: Handoff[];
  /** When each side last made a sound or was heard to say a word. */
  youAt: number;
  doodAt: number;
  /** What has been said, as the words arrived. What is shown of it is a copy. */
  said: Said;
  /** When anything was last said by anyone. */
  activeAt: number;
  scope: Scope.Closeable;
  run: (task: Effect.Effect<void>) => void;
  recordings: Semaphore.Semaphore;
};

class CallFailure extends Schema.TaggedError<CallFailure>()("CallFailure", { message: Schema.String }) {}

const callEnded = Schema.is(Schema.Struct({ status: Schema.Literal(404) }));

/** How long a call has lasted, as a clock shows it: 0:41, 12:05. */
export function callClock(startedAt: number | undefined, now: number): string {
  const seconds = startedAt === undefined ? 0 : Math.max(0, Math.floor((now - startedAt) / 1000));

  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** What is going on in a call, in a word or two. */
export function callPhaseWords(call: Pick<CallView, "phase" | "muted">): string {
  if (call.phase === "starting") return "Waiting for your microphone";

  if (call.phase === "connecting") return "Connecting…";

  if (call.phase === "speaking") return "Talking";

  if (call.phase === "working") return "Working on it";

  return call.muted ? "You’re muted" : "Listening";
}

const wordsOf = (message: ChatMessage) =>
  message.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim();

/**
 * Whether a message is something the Janet sent, whole: words a person was given. Its own words
 * are not text in the chat, and a send that failed was not said.
 */
const isSent = (message: ChatMessage) =>
  message.role === "assistant" &&
  message.status !== "streaming" &&
  message.notSent === undefined &&
  wordsOf(message) !== "";

export type Caller = ReturnType<typeof createCaller>;

/** The calls of one device. */
export function createCaller(options: CallerOptions) {
  let state: CallerState = { call: undefined, problem: undefined, wrapUp: undefined };
  const listeners = new Set<() => void>();
  let session: Session | undefined;

  const set = (change: Partial<CallerState>) => {
    state = { ...state, ...change };

    for (const listener of listeners) listener();
  };

  const view = () => state.call;

  const patch = (change: Partial<CallView>) => {
    const current = view();

    if (current !== undefined) set({ call: { ...current, ...change } });
  };

  function setPhase(phase: CallPhase): void {
    const current = view();

    if (current === undefined || current.phase === phase) return;
    set({ call: { ...current, phase } });
  }

  // --- What was said.

  /** Whether a call says when somebody has finished speaking. One on an OpenAI key does not. */
  const saysTurns = (mine: Session) => mine.dialect !== "openai";

  /** What was said has changed: it is shown, and the server is owed the new lines. */
  function keep(mine: Session, said: Said, lines: readonly (CallLine | undefined)[] = []): void {
    mine.said = said;

    for (const line of lines) if (line !== undefined) mine.unsent.push(line);
    patch({ lines: said.lines, you: said.you, dood: said.dood });
  }

  /** Whatever either of the two was in the middle of saying is taken as said: the call is ending. */
  function takeAll(mine: Session): void {
    for (const who of ["you", "dood"] as const) {
      const taken = takePause(mine.said, who, false);
      mine.said = taken.said;

      if (taken.line !== undefined) mine.unsent.push(taken.line);
    }
  }

  const tell = Effect.fn("Calls.record")(function* (mine: Session) {
    const { id } = mine;

    if (session !== mine || id === undefined || mine.unsent.length === 0) return;

    const lines = mine.unsent.splice(0);
    yield* Effect.tryPromise(() => options.agent(mine.agentId).callSaid(id, lines)).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          if (session !== mine) return;

          mine.unsent.unshift(...lines);

          if (callEnded(error.cause)) void end("The call was ended from somewhere else.");
        }),
      ),
    );
  });

  function heard(event: Heard): void {
    const mine = session;
    const current = view();

    if (mine === undefined || current === undefined) return;
    const now = Date.now();

    switch (event.type) {
      case "started":
        mine.activeAt = now;
        set({ call: { ...current, startedAt: current.startedAt ?? now } });
        setPhase("listening");

        return;
      case "words": {
        mine.activeAt = now;

        if (event.who === "you") mine.youAt = now;
        else mine.doodAt = now;
        keep(mine, addWords(mine.said, event.who, event.text, now));

        // Its mouth moves with its words where the sound itself cannot be measured.
        if (event.who === "dood" && mine.line?.levels().dood === 0) options.onVoice?.(mine.agentId);

        return;
      }

      case "line": {
        mine.activeAt = now;
        const done = turnDone(mine.said, event.who, event.text);
        keep(mine, done.said, [done.line]);

        return;
      }

      case "handOn":
        mine.run(handOn(mine, event.id, event.ask));

        return;
      case "closed":
        void end();

        return;
      case "error":
        void end(event.message);

        return;
    }
  }

  const handOn = Effect.fn("Calls.handOn")(function* (mine: Session, id: string, given: string | undefined) {
    const callId = mine.id;

    if (session !== mine || callId === undefined) return;

    if (!saysTurns(mine)) {
      const taken = takePause(mine.said, "you", false);
      keep(mine, taken.said, [taken.line]);
    }

    const current = view();

    if (current === undefined) return;

    const ask =
      given?.trim() ||
      mine.said.you.replace(/\s+/g, " ").trim() ||
      current.lines.findLast((line) => line.who === "you")?.text ||
      "(Something was asked out loud that was not caught in words.)";

    set({ call: { ...current, works: [...current.works, { id, ask, done: false }] } });
    const now = yield* Clock.currentTimeMillis;
    const handoff: Handoff = { id, request: randomId(), sentAt: now, told: new Set(), toldAt: now };
    mine.handoffs.push(handoff);
    yield* mine.recordings.withPermit(tell(mine));

    if (session !== mine) return;

    const submit = Effect.gen(function* () {
      const from = yield* Effect.tryPromise(async () => options.origin?.());

      if (session !== mine) return;

      const input: CallWorkRequest = {
        text: ask,
        requestId: handoff.request,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      };

      if (from !== undefined) input.from = from;

      const sent = yield* Effect.tryPromise(() => options.agent(mine.agentId).callWork(callId, input));

      if (session !== mine || mine.workChatId === sent.chatId) return;

      mine.workChatId = sent.chatId;
      mine.workChat = EMPTY_CHAT;

      const stop = options.follow(mine.agentId, sent.chatId, (chat) => {
        if (session !== mine || mine.workChatId !== sent.chatId) return;

        mine.workChat = chat;
        chatChanged(chat);
      });

      yield* Scope.addFinalizer(mine.scope, Effect.sync(stop));
    });

    yield* submit.pipe(
      Effect.catch(({ cause }) =>
        Effect.sync(() => {
          if (session === mine)
            answer(
              handoff,
              "That did not reach me: " + (cause instanceof Error ? cause.message : "something went wrong") + ".",
            );
        }),
      ),
    );
  });

  function answer(handoff: Handoff, said: string): void {
    const mine = session;

    if (mine === undefined || mine.dialect === undefined || !mine.handoffs.includes(handoff)) return;

    mine.handoffs = mine.handoffs.filter((one) => one !== handoff);
    mine.line?.send(voiceReply(mine.dialect, handoff.id, said, "answer"));
    const current = view();

    if (current === undefined) return;
    const index = current.works.findIndex((work) => work.id === handoff.id);
    const work = current.works[index];

    if (!work) return;

    const works = current.works.slice();
    works[index] = { ...work, done: true };
    patch({ works });
  }

  /** What the Janet is doing about something handed on is shown where the call is. */
  function showStep(id: string, step: string | undefined): void {
    const current = view();

    if (!current) return;

    const index = current.works.findIndex((one) => one.id === id);
    const work = current.works[index];

    if (!work || work.step === step) return;

    const { step: _was, ...rest } = work;
    const works = current.works.slice();
    works[index] = step === undefined ? rest : { ...rest, step };
    patch({ works });
  }

  /**
   * The chat the call is held in changed: what the Janet sends there in answer to something handed
   * on goes back to its voice.
   */
  function chatChanged(chat: ChatState): void {
    const mine = session;

    if (mine === undefined || mine.dialect === undefined) return;
    const now = Date.now();

    for (const handoff of mine.handoffs) {
      // Its own message in the chat, known by the id it was sent under.
      const at = chat.messages.findIndex(
        (message) => message.role === "user" && message.spoken?.request === handoff.request,
      );

      if (at === -1) {
        if (now - handoff.sentAt > ANSWER_MS) answer(handoff, "I could not get to that. Ask me again.");
        continue;
      }

      // What follows it, up to whatever a person says next. A later handoff of the call that came
      // before anything was sent joins the run that is answering this one, and what that run
      // sends is the answer to both: each is settled with the same words. One that came after a
      // send has an answer of its own, and this one was answered by what came before it.
      let sentSince = false;

      const next = chat.messages.findIndex((message, index) => {
        if (index <= at) return false;

        if (message.role === "user" && (message.spoken?.call !== mine.id || sentSince)) return true;

        if (isSent(message)) sentSince = true;

        return false;
      });

      const after = chat.messages.slice(at + 1, next === -1 ? undefined : next);
      // What the Janet sent. The first send is said as soon as it is whole, so that the voice is not
      // kept waiting while the Janet carries on, or hands the work to a sub-agent; at rest,
      // everything it sent is said.
      const sent = after.filter(isSent);
      const first = sent.at(0);

      if (chat.busy && first) {
        answer(handoff, wordsOf(first));
        continue;
      }

      if (!chat.busy) {
        const failed = after.findLast((message) => message.role === "assistant");

        if (sent.length > 0) answer(handoff, sent.map(wordsOf).join(" "));
        else if (failed?.status === "error") {
          answer(handoff, "Something went wrong on my side. What happened is in the chat.");
        } else if (now - handoff.sentAt > 6_000) {
          answer(handoff, "I have nothing to say on that yet. Have a look at the chat.");
        }

        continue;
      }

      if (now - handoff.sentAt > ANSWER_MS) {
        answer(handoff, "This is taking me a while. I will have it in the chat when it is done.");
        continue;
      }

      const steps = after.flatMap((message) =>
        message.parts.flatMap((part) =>
          part.type === "tool" && (part.status === "running" || part.status === "pending") ? [part] : [],
        ),
      );

      const doing = steps.at(-1);
      showStep(handoff.id, doing === undefined ? undefined : toolActivity(doing));

      // While it works, its voice hears what it is doing, a step now and then.
      if (handoff.told.size >= MAX_PROGRESS || now - handoff.toldAt < PROGRESS_MS) continue;
      const step = steps.findLast((part) => !handoff.told.has(part.toolCallId));

      if (step === undefined) continue;
      handoff.told.add(step.toolCallId);
      handoff.toldAt = now;
      mine.line?.send(voiceReply(mine.dialect, handoff.id, toolActivity(step), "progress"));
    }
  }

  const monitor = Effect.fn("Calls.monitor")(function* (mine: Session, started: StartedCall) {
    const deadline = (yield* Clock.currentTimeMillis) + started.maxSeconds * 1000;

    const levels = Effect.gen(function* () {
      const current = view();

      if (session !== mine || current?.startedAt === undefined || !mine.line) return;

      const now = yield* Clock.currentTimeMillis;
      const { you, dood } = mine.line.levels();

      if (dood > TALKING) {
        mine.doodAt = now;
        options.onVoice?.(mine.agentId, Math.min(1, dood * 1.6));
      }

      if (you > TALKING && !current.muted) mine.youAt = now;

      const speaking = now - mine.doodAt < SOUND_MS;
      const hearing = !current.muted && now - mine.youAt < SOUND_MS;
      setPhase(speaking ? "speaking" : mine.handoffs.length > 0 ? "working" : hearing ? "hearing" : "listening");
    });

    const record = Effect.gen(function* () {
      if (session !== mine) return;

      const now = yield* Clock.currentTimeMillis;
      const turns = saysTurns(mine);
      const paused = takePauses(mine.said, now, turns ? TURN_MS : SENTENCE_MS, turns);

      if (paused.lines.length > 0) keep(mine, paused.said, paused.lines);

      if (mine.unsent.length > 0) mine.run(tell(mine).pipe(mine.recordings.withPermitsIfAvailable(1), Effect.asVoid));

      chatChanged(mine.workChat);

      if (now >= deadline) {
        void end("The call reached its longest length.");

        return;
      }

      const busy = mine.handoffs.length > 0 || now - Math.max(mine.youAt, mine.doodAt) < 5_000;

      if (!busy && now - mine.activeAt > started.quietSeconds * 1000) {
        void end("The call ended after nobody had said anything for a while.");
      }
    });

    yield* Effect.schedule(levels, Schedule.spaced(70)).pipe(Effect.forkScoped);
    yield* Effect.schedule(record, Schedule.spaced(800)).pipe(Effect.forkScoped);
  });

  const finish = (api: CallApi, id: string, lines: CallLine[]) =>
    Effect.tryPromise(() => api.endCall(id, lines)).pipe(Effect.ignore);

  type Contact = { id: string; name: string | null };

  const startCall = Effect.fn("Calls.start")(function* (agent: Contact, chatId: string) {
    if (session !== undefined) return;

    const scope = yield* Scope.make();

    const mine: Session = {
      scope,
      run: yield* FiberSet.makeRuntime<never, void, never>().pipe(Scope.provide(scope)),
      recordings: yield* Semaphore.make(1),
      agentId: agent.id,
      chatId,
      workChatId: undefined,
      workChat: EMPTY_CHAT,
      dialect: undefined,
      id: undefined,
      line: undefined,
      unsent: [],
      handoffs: [],
      youAt: 0,
      doodAt: 0,
      said: NOTHING_SAID,
      activeAt: yield* Clock.currentTimeMillis,
    };

    session = mine;
    cancelExpiry();
    set({
      wrapUp: undefined,
      problem: undefined,
      call: {
        agentId: agent.id,
        agentName: agent.name ?? "Your Janet",
        chatId,
        phase: "starting",
        startedAt: undefined,
        muted: false,
        lines: [],
        you: "",
        dood: "",
        works: [],
      },
    });
    const api = options.agent(agent.id);

    const run = Effect.runPromiseWith(yield* Effect.context());

    const place = async (sdp: string) => {
      if (session !== mine) throw new Error("The call has ended.");

      setPhase("connecting");
      const started = await api.startCall({ chatId, sdp });

      if (session !== mine) {
        await run(finish(api, started.id, []));
        throw new Error("The call has ended.");
      }

      mine.id = started.id;

      return started;
    };

    const open = Effect.gen(function* () {
      const { dialect } = yield* Effect.tryPromise(() => api.calls());

      if (session !== mine) return;

      mine.dialect = dialect;
      let started: StartedCall;

      if (dialect === "scripted") {
        started = yield* Effect.tryPromise(() => place(""));

        if (session !== mine) return;

        mine.line = playCallScript(started.script ?? [], (event) => {
          if (session === mine) heard(event);
        });
      } else {
        const opened = yield* Effect.tryPromise(() =>
          options.openLine(
            place,
            (data) => {
              if (session !== mine || mine.dialect === undefined) return;

              const event = readVoiceEvent(mine.dialect, data);

              if (event !== null) heard(event);
            },
            () => {
              if (session === mine) void end("The call was cut off.");
            },
          ),
        ).pipe(
          Effect.mapError((error) => {
            if (session !== mine || view()?.phase !== "starting") return error;

            return new CallFailure({ message: options.microphoneProblem(error.cause) });
          }),
        );

        if (session !== mine) {
          opened.line.close();

          return;
        }

        started = opened.call;
        mine.line = opened.line;
      }

      mine.id = started.id;
      mine.dialect = started.dialect;
      setPhase(view()?.startedAt === undefined ? "connecting" : "listening");

      if (session === mine) yield* monitor(mine, started).pipe(Scope.provide(scope));
    });

    yield* open.pipe(
      Effect.catch((error) => {
        if (session !== mine) return Effect.void;

        const reason = Schema.is(CallFailure)(error) ? error : error.cause;

        return endCall(reason instanceof Error ? reason.message : "The call could not be started.");
      }),
    );
  });

  let stopWaiting = Option.none<() => void>();

  function cancelExpiry(): void {
    if (Option.isSome(stopWaiting)) stopWaiting.value();

    stopWaiting = Option.none();
  }

  const endCall = Effect.fn("Calls.end")(function* (problem?: string) {
    const mine = session;

    if (mine === undefined) return;

    session = undefined;
    takeAll(mine);

    const { line, id, agentId, chatId } = mine;

    if (line) {
      if (mine.dialect === "scripted") line.close();
      else {
        yield* Effect.try(() => line.send([voiceClose()])).pipe(Effect.ignore);
        yield* Effect.sync(() => line.close()).pipe(Effect.delay(300), Effect.forkDetach({ startImmediately: true }));
      }
    }

    const wrapUp = id === undefined ? undefined : { agentId, chatId, callId: id };

    if (wrapUp) {
      const expire = Effect.sync(() => {
        if (state.wrapUp !== wrapUp) return;

        stopWaiting = Option.none();
        set({ wrapUp: undefined });
      }).pipe(Effect.delay(WRAP_UP_MS));

      const timer = yield* Effect.forkDetach(expire, { startImmediately: true });
      stopWaiting = Option.some(() => timer.interruptUnsafe());
    }

    set({ call: undefined, problem: problem === undefined ? undefined : { agentId, text: problem }, wrapUp });
    yield* Scope.close(mine.scope, Exit.void);

    if (id !== undefined) yield* finish(options.agent(agentId), id, mine.unsent);
  });

  function end(problem?: string): Promise<void> {
    return Effect.runPromise(endCall(problem));
  }

  return {
    start: (agent: Contact, chatId: string) => Effect.runPromise(startCall(agent, chatId)),
    end,
    /** Stop the person being heard, or let them be heard again. The Janet's voice goes on. */
    setMuted(muted: boolean): void {
      if (session === undefined) return;
      session.line?.setMuted(muted);
      patch({ muted });
    },
    /**
     * The device is going away with the call on it (a page that is closed or loaded again):
     * everything said is taken as said, and what the server has not been told is given back,
     * for one last word to it on the way out. Undefined where no call was placed.
     */
    leaving(): { agentId: string; callId: string; lines: CallLine[] } | undefined {
      const mine = session;

      if (mine === undefined || mine.id === undefined) return undefined;
      takeAll(mine);
      patch({ lines: mine.said.lines, you: mine.said.you, dood: mine.said.dood });

      return { agentId: mine.agentId, callId: mine.id, lines: mine.unsent };
    },
    /** The problem was read and put away. */
    clearProblem(): void {
      if (state.problem !== undefined) set({ problem: undefined });
    },
    /** The call's record is in its chat: nothing need stand in for it. */
    clearWrapUp(): void {
      cancelExpiry();

      if (state.wrapUp !== undefined) set({ wrapUp: undefined });
    },
    getState: (): CallerState => state,
    /** Called whenever anything about calls changes. Gives back how to stop. */
    subscribe(listener: () => void): () => void {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
  };
}
