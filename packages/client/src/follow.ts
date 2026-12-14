import {
  type AgentEvent,
  type AgentSocketRequest,
  type ChatState,
  digest,
  type DocDigests,
  EMPTY_CHAT,
  PING_FRAME,
  PONG_FRAME,
  reduceChat,
} from "@do-computer/protocol";
import { AgentDocument, AgentSocketMessage, LibrarySocketMessage } from "@do-computer/protocol/requests";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import {
  type Attention,
  attended,
  reconnectDelay,
  type StreamStatus,
  type Subscription,
  unattended,
} from "./attention.ts";

/** The part of a WebSocket the client uses. A browser's is one. */
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: never) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: never) => void) | null;
}

export type SocketConstructor = new (url: string) => SocketLike;

type OnAgent = (event: AgentEvent) => void;

type OnChat = (state: ChatState) => void;

type OnStatus = ((status: StreamStatus) => void) | undefined;

export type FollowingOptions = {
  readonly baseUrl: string;
  readonly socket: SocketConstructor | typeof WebSocket;
  readonly attention?: Attention;
  readonly restAfterMs?: number;
  readonly probe: (agentId: string) => Effect.Effect<Option.Option<number>>;
  /** The event streams, which are what is used where a socket cannot be had. */
  readonly streams: {
    agent(agentId: string, onEvent: OnAgent, onStatus: OnStatus): Subscription;
    chat(agentId: string, chatId: string, onState: OnChat, onStatus: OnStatus): Subscription;
  };
};

/** How often a socket is pinged, so that whatever is between it and the server keeps it. */
const PING_MS = 30_000;

/** How long a socket may say nothing, answers to pings included, before it is taken for lost. */
const SILENCE_MS = 75_000;

/**
 * How many times a socket is tried, where the server answers the plain way and still gives no
 * socket, before the event streams are used: some networks and some servers carry none.
 */
const SOCKET_TRIES = 2;
const SECOND_TRY_MS = 300;

/** How long a socket may take to connect. One that is never answered would be waited on for good. */
const CONNECT_MS = 10_000;

/** How many times running the library's socket may fail to open before it is given up. */
const LIBRARY_TRIES = 3;

type Retry = "stop" | "soon" | "backoff";

type Link = { say(value: AgentSocketRequest): void; close(): void };

const decodeAgent = Schema.decodeUnknownOption(Schema.fromJsonString(AgentSocketMessage));
const decodeLibrary = Schema.decodeUnknownOption(Schema.fromJsonString(LibrarySocketMessage));
const isDocument = Schema.is(AgentDocument);

/**
 * Follow agents over WebSockets: one for each agent that anything is followed of, carrying its
 * events and those of every chat of it that is followed, and one for the library of its
 * workspace. A socket does not keep the agent in memory on the server as an event stream does.
 *
 * Each connection begins as a stream does, with where things stand: `ready` for the agent, and
 * a chat's whole state when it is asked for. A server that put the agent away and brought it
 * back with the socket still connected says where things stand (`resumed`), and what is held
 * here is checked against that, chat by chat and document by document.
 */
export function createFollowing(options: FollowingOptions) {
  const origin = () => (options.baseUrl === "" ? globalThis.location.origin : options.baseUrl).replace(/^http/, "ws");
  /** Set once sockets turned out not to be had here. Everything is then followed by stream. */
  let streamsOnly = false;

  function link<A>(
    path: string,
    handlers: {
      open(): void;
      decode(frame: string): Option.Option<A>;
      message(value: A): void;
      reset?(): void;
      lost(opened: boolean): Effect.Effect<Retry>;
    },
  ): Link {
    let current = Option.none<Pick<SocketLike, "send" | "close">>();
    let attempt = 0;

    const connect = Effect.fn("Client.connectFollower")(function* () {
      const ready = yield* Deferred.make<void>();
      const ended = yield* Deferred.make<void>();
      const clock = yield* Clock.Clock;
      const socket = new options.socket(origin() + path);
      current = Option.some(socket);
      let heardAt = clock.currentTimeMillisUnsafe();
      let code = 1000;
      let reason = "Done";

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          current = Option.none();
          handlers.reset?.();
          Object.assign(socket, { onopen: null, onmessage: null, onclose: null });

          if (!Deferred.isDoneUnsafe(ended)) socket.close(code, reason);
        }),
      );

      const active = () => Option.isSome(current) && current.value === socket && !Deferred.isDoneUnsafe(ended);

      Object.assign(socket, {
        onopen() {
          if (!active() || Deferred.isDoneUnsafe(ready)) return;

          attempt = 0;
          heardAt = clock.currentTimeMillisUnsafe();
          Deferred.doneUnsafe(ready, Effect.void);
          handlers.open();
        },
        onmessage({ data }: { data: unknown }) {
          if (!active()) return;

          heardAt = clock.currentTimeMillisUnsafe();
          const frame = String(data);

          if (frame === PONG_FRAME) return;

          const message = handlers.decode(frame);

          if (Option.isSome(message)) handlers.message(message.value);
        },
        onclose() {
          Deferred.doneUnsafe(ended, Effect.void);
        },
      } satisfies Pick<SocketLike, "onopen" | "onmessage" | "onclose">);

      const heartbeat = Effect.gen(function* () {
        const opened = yield* Deferred.await(ready).pipe(Effect.timeoutOption(CONNECT_MS));

        if (Option.isNone(opened)) return "It was not answered" as const;

        while (true) {
          yield* Effect.sleep(PING_MS);

          if ((yield* Clock.currentTimeMillis) - heardAt > SILENCE_MS) return "Nothing was heard" as const;

          const ping = yield* Effect.try(() => socket.send(PING_FRAME)).pipe(Effect.option);

          if (Option.isNone(ping)) return "Ping failed" as const;
        }
      });

      const outcome = yield* Effect.raceAllFirst([
        Deferred.await(ended).pipe(Effect.as("closed" as const)),
        heartbeat,
        options.attention
          ? unattended(options.attention, options.restAfterMs).pipe(Effect.as("rest" as const))
          : Effect.never,
      ]);

      if (outcome === "rest") {
        reason = "Nobody is looking";

        return "rest" as const;
      }

      if (outcome !== "closed") {
        code = 4000;
        reason = outcome;
      }

      return Deferred.isDoneUnsafe(ready) ? ("opened" as const) : ("refused" as const);
    });

    const follow = connect().pipe(
      Effect.scoped,
      Effect.flatMap((outcome) => {
        if (outcome === "rest" && options.attention)
          return attended(options.attention).pipe(Effect.as("resume" as const));

        return handlers.lost(outcome === "opened");
      }),
    );

    const retry = Schedule.forever.pipe(
      Schedule.setInputType<Effect.Success<typeof follow>>(),
      Schedule.while(({ input }) => input !== "stop"),
      Schedule.addDelay(({ input }) => {
        if (input === "resume") return Effect.succeed(0);

        if (input === "soon") return Effect.succeed(SECOND_TRY_MS);

        return reconnectDelay(attempt++);
      }),
    );

    const stop = Effect.runCallback(follow.pipe(Effect.repeat(retry)));

    return {
      say(value) {
        if (Option.isNone(current)) return;

        const socket = current.value;

        try {
          socket.send(JSON.stringify(value));
        } catch {
          socket.close(4000, "Send failed");
        }
      },
      close: () => stop(),
    };
  }

  type AgentSub = { onEvent: OnAgent; onStatus: OnStatus; stream?: Subscription };

  type ChatSub = { onState: OnChat; onStatus: OnStatus; stream?: Subscription };

  type Chat = { state: ChatState; loaded: boolean; subs: Set<ChatSub> };

  /** Everything followed of one agent, over one socket. */
  type Following = {
    readonly agentSubs: Set<AgentSub>;
    readonly chats: Map<string, Chat>;
    /** Bring the sockets into step with what is followed. */
    sync(): void;
    /** Whether the socket is connected and has said the agent is ready. */
    ready(): boolean;
    follow(chatId: string): void;
    unfollow(chatId: string): void;
    /** Follow everything by stream from here on. */
    toStreams(): void;
  };

  const agents = new Map<string, Following>();

  function following(agentId: string): Following {
    const existing = agents.get(agentId);

    if (existing !== undefined) return existing;
    const base = `/api/agents/${encodeURIComponent(agentId)}`;
    const agentSubs = new Set<AgentSub>();
    const chats = new Map<string, Chat>();
    let agentLink: Link | undefined;
    let libraryLink: Link | undefined;
    /** Connected right now. */
    let up = false;
    /** Where each of the agent's documents stood when last told, once it has said it is ready. */
    let docs: DocDigests | undefined;
    /** Connected at least once: sockets can be had here. */
    let worked = false;
    let failures = 0;
    let libraryRev: number | undefined;
    let libraryFailures = 0;

    const status = (next: StreamStatus) => {
      for (const sub of agentSubs) sub.onStatus?.(next);

      for (const chat of chats.values()) for (const sub of chat.subs) sub.onStatus?.(next);
    };

    const tell = (event: AgentEvent) => {
      for (const sub of Array.from(agentSubs)) {
        if (agentSubs.has(sub)) sub.onEvent(event);
      }
    };

    const say = (request: AgentSocketRequest) => agentLink?.say(request);

    const heard = (message: AgentSocketMessage) => {
      if (message.type === "agent") {
        if (message.event.type === "ready") {
          docs = { ...message.docs };

          for (const sub of agentSubs) sub.onStatus?.("open");
        } else if (docs !== undefined && message.at !== undefined) {
          docs[message.event.what] = message.at;
        }

        return tell(message.event);
      }

      if (message.type === "chat") {
        const chat = chats.get(message.chat);

        if (chat === undefined || (!chat.loaded && message.event.type !== "snapshot")) return;
        chat.state = reduceChat(chat.state, message.event);

        if (message.event.type === "snapshot") {
          chat.loaded = true;

          for (const sub of chat.subs) sub.onStatus?.("open");
        }

        for (const sub of Array.from(chat.subs)) {
          if (chat.subs.has(sub)) sub.onState(chat.state);
        }

        return;
      }

      if (message.type === "gone") {
        const chat = chats.get(message.chat);

        if (chat === undefined) return;
        // Refused, as a stream is: whoever follows it is told, and it is not asked for again.
        chats.delete(message.chat);

        for (const sub of chat.subs) sub.onStatus?.("closed");

        return self.sync();
      }

      if (message.type === "resumed") {
        // The agent was put away and is back. Whatever is held here that is not what it has
        // now was missed, and is asked for again.
        for (const [chatId, chat] of chats) {
          if (!chat.loaded || message.chats[chatId] !== digest(chat.state)) {
            say({ type: "follow", chat: chatId });
          }
        }

        if (docs === undefined) return;
        const before = docs;
        docs = { ...message.docs };

        for (const [what, at] of Object.entries(message.docs)) {
          if (before[what] !== at && isDocument(what)) tell({ type: "changed", what });
        }
      }
    };

    const lost = Effect.fn("Client.recheckAgent")(function* (opened: boolean) {
      if (opened) {
        status("reconnecting");

        return "backoff" as const;
      }

      const answer = yield* options.probe(agentId);

      if (agents.get(agentId) !== self) return "stop" as const;

      if (Option.isSome(answer) && answer.value >= 400 && answer.value < 500) {
        agents.delete(agentId);
        libraryLink?.close();
        status("closed");

        return "stop" as const;
      }

      if (Option.isSome(answer) && answer.value < 400 && !worked && ++failures >= SOCKET_TRIES) {
        streamsOnly = true;

        for (const each of agents.values()) each.toStreams();

        return "stop" as const;
      }

      status("reconnecting");

      return !worked && failures > 0 ? ("soon" as const) : ("backoff" as const);
    });

    const self: Following = {
      agentSubs,
      chats,
      ready: () => up && docs !== undefined,
      follow: (chatId) => {
        if (up) say({ type: "follow", chat: chatId });
      },
      unfollow: (chatId) => {
        if (up) say({ type: "unfollow", chat: chatId });
      },
      sync() {
        if (agents.get(agentId) !== self) return;

        if (agentSubs.size === 0 && chats.size === 0) {
          agents.delete(agentId);
          libraryLink?.close();
          agentLink?.close();

          return;
        }

        agentLink ??= link(`${base}/socket`, {
          open() {
            up = true;
            worked = true;

            for (const chatId of chats.keys()) say({ type: "follow", chat: chatId });
          },
          decode: decodeAgent,
          message: heard,
          reset() {
            up = false;
            docs = undefined;

            for (const chat of chats.values()) {
              chat.loaded = false;
              chat.state = EMPTY_CHAT;
            }
          },
          lost,
        });

        // The library is its workspace's, and says for itself when it changed.
        if (agentSubs.size === 0) {
          libraryLink?.close();
          libraryLink = undefined;

          return;
        }

        libraryLink ??= link(`${base}/library/socket`, {
          open() {
            libraryFailures = 0;
          },
          decode: decodeLibrary,
          message({ rev }) {
            if (libraryRev !== undefined && rev !== libraryRev) {
              tell({ type: "changed", what: "library" });
            }

            libraryRev = rev;
          },
          lost: (opened) => Effect.succeed(!opened && ++libraryFailures >= LIBRARY_TRIES ? "stop" : "backoff"),
        });
      },
      toStreams() {
        agents.delete(agentId);
        libraryLink?.close();
        agentLink?.close();

        for (const sub of agentSubs) {
          sub.stream = options.streams.agent(agentId, sub.onEvent, sub.onStatus);
        }

        for (const [chatId, chat] of chats) {
          for (const sub of chat.subs) {
            sub.stream = options.streams.chat(agentId, chatId, sub.onState, sub.onStatus);
          }
        }
      },
    };

    agents.set(agentId, self);

    return self;
  }

  return {
    /** Calls `onEvent` when something about the agent changed and should be read again. */
    watch(agentId: string, onEvent: OnAgent, onStatus: OnStatus): Subscription {
      if (streamsOnly) return options.streams.agent(agentId, onEvent, onStatus);
      const agent = following(agentId);
      const sub: AgentSub = { onEvent, onStatus };
      onStatus?.("connecting");
      agent.agentSubs.add(sub);

      // One that joins a socket already telling of the agent starts as any other does.
      if (agent.ready()) {
        queueMicrotask(() => {
          if (!agent.ready() || !agent.agentSubs.has(sub) || sub.stream !== undefined) return;

          onStatus?.("open");

          if (agent.agentSubs.has(sub)) onEvent({ type: "ready" });
        });
      }

      agent.sync();

      return {
        close() {
          if (!agent.agentSubs.delete(sub)) return;
          sub.stream?.close();
          agent.sync();
        },
      };
    },

    /** Follows a chat: `onState` is called with its state, and again after every change. */
    watchChat(agentId: string, chatId: string, onState: OnChat, onStatus: OnStatus): Subscription {
      if (streamsOnly) return options.streams.chat(agentId, chatId, onState, onStatus);
      const agent = following(agentId);
      const sub: ChatSub = { onState, onStatus };
      onStatus?.("connecting");
      let chat = agent.chats.get(chatId);

      if (chat === undefined) {
        chat = { state: EMPTY_CHAT, loaded: false, subs: new Set([sub]) };
        agent.chats.set(chatId, chat);
        agent.follow(chatId);
      } else {
        chat.subs.add(sub);
        const joined = chat;

        if (joined.loaded) {
          queueMicrotask(() => {
            if (
              !joined.loaded ||
              !joined.subs.has(sub) ||
              sub.stream !== undefined ||
              agent.chats.get(chatId) !== joined
            )
              return;

            onStatus?.("open");

            if (joined.subs.has(sub)) onState(joined.state);
          });
        }
      }

      agent.sync();
      const held = chat;

      return {
        close() {
          if (!held.subs.delete(sub)) return;
          sub.stream?.close();

          if (held.subs.size > 0 || agent.chats.get(chatId) !== held) return;
          agent.chats.delete(chatId);
          agent.unfollow(chatId);
          agent.sync();
        },
      };
    },
  };
}
