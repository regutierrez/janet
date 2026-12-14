import {
  type AgentEvent,
  type AgentSocketMessage,
  type ChatState,
  type FeedEvent,
  type Json,
  type PresenceEvent,
  digest,
  EMPTY_CHAT,
  encodeSse,
  type LibrarySocketMessage,
  PING_FRAME,
  PONG_FRAME,
} from "@do-computer/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient, type SocketLike, type ClientOptions } from "../src/index.ts";

/** A WebSocket as the test's server sees it: everything the client said, and a way to answer. */
class FakeSocket implements SocketLike {
  static made: FakeSocket[] = [];
  /** Called for each new socket, where a test wants to answer as a server would. */
  static serve: ((socket: FakeSocket) => void) | undefined;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  pings = 0;
  readyState = 0;
  readonly said: unknown[] = [];
  readonly path: string;
  closed = false;
  constructor(readonly url: string) {
    this.path = new URL(url).pathname;
    FakeSocket.made.push(this);
    queueMicrotask(() => FakeSocket.serve?.(this));
  }
  send(data: string): void {
    if (data === PING_FRAME) {
      this.pings++;

      return queueMicrotask(() => this.onmessage?.({ data: PONG_FRAME }));
    }

    this.said.push(JSON.parse(data));
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  /** The server accepted it. */
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  tell(message: AgentSocketMessage | LibrarySocketMessage): void {
    this.frame(message);
  }
  frame(message: AgentSocketMessage | LibrarySocketMessage | FeedEvent | Json): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  /** The connection went away, or was never made. */
  drop(code = 1006): void {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const AGENT = "/api/agents/a/socket";
const LIBRARY = "/api/agents/a/library/socket";
const sockets = (path: string) => FakeSocket.made.filter((socket) => socket.path === path);
const tick = () => vi.advanceTimersByTimeAsync(0);

const chatOf = (text: string, busy = false): ChatState => ({
  ...EMPTY_CHAT,
  busy,
  messages: [{ id: "1", role: "user", parts: [{ type: "text", text }], status: "done" }],
});

function client(fetch?: typeof globalThis.fetch, more: Partial<ClientOptions> = {}) {
  return createClient({
    baseUrl: "http://app.test",
    sockets: true,
    webSocket: FakeSocket,
    fetch: fetch ?? (async () => Response.json({})),
    ...more,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.made = [];
  FakeSocket.serve = undefined;
});

afterEach(() => {
  vi.useRealTimers();
});

const latestSocket = (path: string) => socketAt(path, -1);

function socketAt(path: string, index: number) {
  const socket = sockets(path).at(index);

  if (!socket) throw new Error("Missing socket at " + path);

  return socket;
}

describe("workspace presence and the personal feed", () => {
  it("replays only the latest location and stops on removal", async () => {
    const events: PresenceEvent[] = [];

    const link = client()
      .workspace("household")
      .presence((event) => events.push(event));

    const path = "/api/presence/household";
    const here = { agentId: "janet-prime", chatId: "7", typing: false };
    const first = latestSocket(path);
    link.update(here);
    first.open();
    expect(first.said).toEqual([here]);
    const typing = { ...here, typing: true };
    link.update(typing);
    expect(first.said).toEqual([here, typing]);
    first.frame({ type: "presence", here: [{ userId: "maya", ...typing }] });
    first.frame({ type: "presence", here: [null] });
    first.frame({ type: "changed" });
    first.drop();
    expect(events).toEqual([
      { type: "presence", here: [{ userId: "maya", ...typing }] },
      { type: "changed" },
      { type: "presence", here: [] },
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    const second = latestSocket(path);
    expect(second).not.toBe(first);
    second.open();
    expect(second.said).toEqual([typing]);
    second.drop(4403);
    expect(events.slice(-2)).toEqual([{ type: "presence", here: [] }, { type: "changed" }]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets(path)).toHaveLength(2);
    expect(second.pings).toBe(0);
  });

  it("rejects malformed feed entries, keeps the connection alive and stops on sign-out", async () => {
    const events: FeedEvent[] = [];
    const connections: boolean[] = [];
    client().feed("alex", { connected: (again) => connections.push(again), event: (event) => events.push(event) });
    const path = "/api/presence/personal%3Aalex";
    const first = latestSocket(path);
    first.open();

    const frames: FeedEvent[] = [
      { type: "agent", agentId: "a", working: false, asking: true, latest: { kind: "reply", at: 1, text: "hi" } },
      { type: "order", workspaceId: "household", ids: null },
      { type: "seen", agentId: "a", seenAt: 2 },
    ];

    for (const frame of frames) first.frame(frame);
    first.frame({ type: "seen", agentId: "a", seenAt: "later" });
    first.frame({ type: "agent", agentId: "a" });
    first.frame({ type: "order", workspaceId: "household", ids: [2] });
    expect(events).toEqual(frames);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(first.pings).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.pings).toBe(1);
    first.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    const second = latestSocket(path);
    second.open();
    expect(connections).toEqual([false, true]);
    second.drop(4401);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets(path)).toHaveLength(2);
    expect(first.pings).toBe(1);
    expect(second.pings).toBe(0);
  });

  it("ignores queued events after close and cancels a pending retry", async () => {
    const events: PresenceEvent[] = [];
    const api = client();
    const team = api.workspace("household").presence((event) => events.push(event));
    const socket = latestSocket("/api/presence/household");
    socket.open();
    team.close();
    socket.frame({ type: "changed" });
    expect(events).toEqual([]);
    expect(socket.closed).toBe(true);
    const feed = api.feed("alex", { connected: vi.fn(), event: vi.fn() });
    latestSocket("/api/presence/personal%3Aalex").drop();
    await tick();
    feed.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.made).toHaveLength(2);
    expect(socket.pings).toBe(0);
  });
});

describe("following an agent over a socket", () => {
  it("cancels a socket retry on close and ignores a queued frame from the dropped socket", async () => {
    const states = vi.fn();
    const api = client().agent("a");
    const watch = api.watchChat("7", states);
    const socket = latestSocket(AGENT);
    socket.open();
    const queued = socket.onmessage;
    socket.drop();
    queued?.({
      data: JSON.stringify({ type: "chat", chat: "7", event: { type: "snapshot", state: chatOf("stale") } }),
    });
    await tick();
    watch.close();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(states).not.toHaveBeenCalled();
    expect(sockets(AGENT)).toHaveLength(1);
    expect(socket.pings).toBe(0);
  });

  it("does not deliver a cached chat if the subscriber closes during its open notification", async () => {
    const api = client().agent("a");
    const first = api.watchChat("7", vi.fn());
    const socket = latestSocket(AGENT);
    socket.open();
    socket.tell({ type: "chat", chat: "7", event: { type: "snapshot", state: chatOf("hi") } });
    const states = vi.fn();

    const second = api.watchChat("7", states, (status) => {
      if (status === "open") second.close();
    });

    await tick();
    expect(states).not.toHaveBeenCalled();
    first.close();
  });

  it("rejects broken socket frames before they reach chat and library observers", () => {
    const api = client().agent("a");
    const events = vi.fn();
    const states = vi.fn();
    const agent = api.watch(events);
    const chat = api.watchChat("7", states);
    const socket = latestSocket(AGENT);
    const library = latestSocket(LIBRARY);
    socket.open();
    library.open();
    socket.frame({ type: "agent", event: { type: "changed", what: 1 } });
    socket.frame({ type: "chat", chat: "7", event: { type: "snapshot", state: { messages: null } } });
    library.frame({ type: "at", rev: "bad" });
    library.frame({ type: "at", rev: 1 });
    expect(events).not.toHaveBeenCalled();
    expect(states).not.toHaveBeenCalled();
    socket.frame(null);
    library.frame(null);
    socket.tell({ type: "chat", chat: "7", event: { type: "snapshot", state: chatOf("ok") } });
    expect(states).toHaveBeenCalledExactlyOnceWith(chatOf("ok"));
    agent.close();
    chat.close();
  });

  it("aborts an unanswered access check when the last subscriber leaves", async () => {
    const signals: AbortSignal[] = [];
    const waiting = Promise.withResolvers<Response>();

    const api = client((_input, init) => {
      if (init?.signal) signals.push(init.signal);

      return waiting.promise;
    });

    const chat = api.agent("a").watchChat("7", vi.fn());
    const other = api.agent("a").watchChat("8", vi.fn());
    const socket = latestSocket(AGENT);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(socket.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.closed).toBe(true);
    chat.close();
    expect(signals.at(0)?.aborted).toBe(false);
    other.close();
    expect(signals.at(0)?.aborted).toBe(true);
    waiting.resolve(Response.json({}));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets(AGENT)).toHaveLength(1);
  });

  it("does not deliver an update to a subscriber removed by an earlier callback", async () => {
    const api = client().agent("a");
    const first = api.watchChat("7", () => second.close());
    const later = vi.fn();
    const second = api.watchChat("7", later);
    const socket = latestSocket(AGENT);
    socket.open();
    socket.tell({ type: "chat", chat: "7", event: { type: "snapshot", state: chatOf("hi") } });
    await tick();
    expect(later).not.toHaveBeenCalled();
    first.close();
    expect(socket.closed).toBe(true);
  });

  it("does not replay a cached chat to a new listener during reconnection", async () => {
    const api = client().agent("a");
    const first = api.watchChat("7", vi.fn());
    const socket = latestSocket(AGENT);
    socket.open();
    socket.tell({ type: "chat", chat: "7", event: { type: "snapshot", state: chatOf("before") } });
    socket.drop(4001);
    await tick();
    const later = vi.fn();
    const second = api.watchChat("7", later);
    await tick();
    expect(later).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    const replacement = latestSocket(AGENT);
    replacement.open();
    replacement.tell({ type: "chat", chat: "7", event: { type: "snapshot", state: chatOf("after") } });
    expect(later).toHaveBeenCalledExactlyOnceWith(chatOf("after"));
    first.close();
    second.close();
  });

  it("carries the agent's events and its chats' over one socket", async () => {
    const api = client();
    const events: AgentEvent[] = [];
    const agentStatuses: string[] = [];
    const states: ChatState[] = [];
    const chatStatuses: string[] = [];

    const watching = api.agent("a").watch(
      (event) => events.push(event),
      (status) => agentStatuses.push(status),
    );

    const chat = api.agent("a").watchChat(
      "7",
      (state) => states.push(state),
      (status) => chatStatuses.push(status),
    );

    await tick();
    expect(FakeSocket.made.map((socket) => socket.url)).toEqual([`ws://app.test${AGENT}`, `ws://app.test${LIBRARY}`]);
    const socket = latestSocket(AGENT);
    socket.open();
    expect(socket.said).toEqual([{ type: "follow", chat: "7" }]);
    socket.tell({ type: "agent", event: { type: "ready" }, docs: { identity: "a1" } });
    socket.tell({
      type: "chat",
      chat: "7",
      event: { type: "snapshot", state: chatOf("hi", true) },
    });
    socket.tell({ type: "chat", chat: "7", event: { type: "busy", busy: false } });
    socket.tell({ type: "agent", event: { type: "changed", what: "identity" }, at: "a2" });
    // A chat nobody here follows is not theirs to hear of.
    socket.tell({ type: "chat", chat: "8", event: { type: "snapshot", state: chatOf("other") } });

    expect(events).toEqual([{ type: "ready" }, { type: "changed", what: "identity" }]);
    expect(agentStatuses).toEqual(["connecting", "open"]);
    expect(states).toEqual([chatOf("hi", true), chatOf("hi")]);
    expect(chatStatuses).toEqual(["connecting", "open"]);

    // Another chat joins the same socket, and one that is let go of is said to be.
    const second = api.agent("a").watchChat("9", () => {});
    expect(socket.said.at(-1)).toEqual({ type: "follow", chat: "9" });
    chat.close();
    expect(socket.said.at(-1)).toEqual({ type: "unfollow", chat: "7" });
    expect(sockets(AGENT)).toHaveLength(1);
    expect(socket.closed).toBe(false);

    // With the agent no longer watched, its library is not followed either.
    watching.close();
    expect(socketAt(LIBRARY, 0).closed).toBe(true);
    expect(socket.closed).toBe(false);
    second.close();
    expect(socket.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.made).toHaveLength(2);
  });

  it("gives one who joins what is already followed where it stands", async () => {
    const api = client();
    api.agent("a").watch(() => {});
    api.agent("a").watchChat("7", () => {});
    await tick();
    const socket = latestSocket(AGENT);
    socket.open();
    socket.tell({ type: "agent", event: { type: "ready" }, docs: {} });
    socket.tell({ type: "chat", chat: "7", event: { type: "snapshot", state: chatOf("hi") } });

    const events: AgentEvent[] = [];
    const states: ChatState[] = [];
    const statuses: string[] = [];
    api.agent("a").watch((event) => events.push(event));
    api.agent("a").watchChat(
      "7",
      (state) => states.push(state),
      (status) => statuses.push(status),
    );
    await tick();
    expect(events).toEqual([{ type: "ready" }]);
    expect(states).toEqual([chatOf("hi")]);
    expect(statuses).toEqual(["connecting", "open"]);
    // Nothing more was asked of the server for it.
    expect(socket.said).toEqual([{ type: "follow", chat: "7" }]);
    expect(FakeSocket.made).toHaveLength(2);
  });

  it("checks what it holds against an agent that was put away and is back", async () => {
    const api = client();
    const events: AgentEvent[] = [];
    api.agent("a").watch((event) => events.push(event));
    api.agent("a").watchChat("7", () => {});
    api.agent("a").watchChat("9", () => {});
    await tick();
    const socket = latestSocket(AGENT);
    socket.open();
    socket.tell({
      type: "agent",
      event: { type: "ready" },
      docs: { identity: "a1", chats: "b1", skills: "c1" },
    });
    socket.tell({ type: "chat", chat: "7", event: { type: "snapshot", state: chatOf("seven") } });
    socket.tell({ type: "chat", chat: "9", event: { type: "snapshot", state: chatOf("nine") } });
    socket.tell({ type: "agent", event: { type: "changed", what: "chats" }, at: "b2" });
    const said = socket.said.length;
    const told = events.length;

    // Everything is as it was held: nothing is asked for again.
    socket.tell({
      type: "resumed",
      docs: { identity: "a1", chats: "b2", skills: "c1" },
      chats: { "7": digest(chatOf("seven")), "9": digest(chatOf("nine")) },
    });
    expect(socket.said).toHaveLength(said);
    expect(events).toHaveLength(told);

    // One chat and one document are not: those are asked for again, and nothing else.
    socket.tell({
      type: "resumed",
      docs: { identity: "a1", chats: "b2", skills: "c2" },
      chats: { "7": digest(chatOf("seven")), "9": digest(chatOf("nine, and more")) },
    });
    expect(socket.said.slice(said)).toEqual([{ type: "follow", chat: "9" }]);
    expect(events.slice(told)).toEqual([{ type: "changed", what: "skills" }]);
    // And a chat the agent no longer has it following is followed again.
    socket.tell({
      type: "resumed",
      docs: { identity: "a1", chats: "b2", skills: "c2" },
      chats: { "9": digest(chatOf("nine")) },
    });
    expect(socket.said.slice(said + 1)).toEqual([{ type: "follow", chat: "7" }]);
  });

  it("says the library changed when its workspace's library says it stands elsewhere", async () => {
    const api = client();
    const events: AgentEvent[] = [];
    api.agent("a").watch((event) => events.push(event));
    await tick();
    const library = latestSocket(LIBRARY);
    library.open();
    // Where it stands on connecting is what whoever follows the agent is about to read.
    library.tell({ type: "at", rev: 4 });
    library.tell({ type: "at", rev: 4 });
    expect(events).toEqual([]);
    library.tell({ type: "at", rev: 5 });
    expect(events).toEqual([{ type: "changed", what: "library" }]);
    // Connected again, it is told of only what changed while it was not.
    library.drop();
    await vi.advanceTimersByTimeAsync(2_000);
    const again = socketAt(LIBRARY, 1);
    again.open();
    again.tell({ type: "at", rev: 5 });
    expect(events).toHaveLength(1);
    again.tell({ type: "at", rev: 6 });
    expect(events).toHaveLength(2);
  });

  it("tells a chat that is not there as a refused stream is told", async () => {
    const api = client();
    const statuses: string[] = [];
    api.agent("a").watchChat(
      "404",
      () => {},
      (status) => statuses.push(status),
    );
    await tick();
    const socket = latestSocket(AGENT);
    socket.open();
    socket.tell({ type: "gone", chat: "404" });
    expect(statuses).toEqual(["connecting", "closed"]);
    // Nothing is followed any more, so the socket is let go of.
    expect(socket.closed).toBe(true);
  });

  it("connects again when the socket is lost, and follows everything again", async () => {
    const api = client();
    const events: AgentEvent[] = [];
    const states: ChatState[] = [];
    const statuses: string[] = [];
    api.agent("a").watch((event) => events.push(event));
    api.agent("a").watchChat(
      "7",
      (state) => states.push(state),
      (status) => statuses.push(status),
    );
    await tick();
    const first = latestSocket(AGENT);
    first.open();
    first.tell({ type: "agent", event: { type: "ready" }, docs: {} });
    first.tell({ type: "chat", chat: "7", event: { type: "snapshot", state: chatOf("hi", true) } });
    first.drop();
    await tick();
    expect(statuses).toEqual(["connecting", "open", "reconnecting"]);
    await vi.advanceTimersByTimeAsync(1_000);
    const second = socketAt(AGENT, 1);
    second.open();
    expect(second.said).toEqual([{ type: "follow", chat: "7" }]);
    second.tell({ type: "agent", event: { type: "ready" }, docs: {} });
    second.tell({ type: "chat", chat: "7", event: { type: "snapshot", state: chatOf("hi") } });
    expect(events).toEqual([{ type: "ready" }, { type: "ready" }]);
    expect(states.at(-1)).toEqual(chatOf("hi"));
    expect(statuses).toEqual(["connecting", "open", "reconnecting", "open"]);
  });

  it("takes a socket that has gone quiet for lost, and one that answers its pings for alive", async () => {
    const api = client();
    api.agent("a").watch(() => {});
    await tick();
    const socket = latestSocket(AGENT);
    socket.open();
    // It has nothing to say for minutes, and answers each ping: it is kept.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(sockets(AGENT)).toHaveLength(1);
    expect(socket.closed).toBe(false);
    // Then it stops answering.
    socket.send = () => {};

    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(socket.closed).toBe(true);
    expect(sockets(AGENT).length).toBeGreaterThan(1);
  });

  it("lets go of its sockets when nobody is looking, and makes them again when someone is", async () => {
    let looking = true;
    const watching = new Set<() => void>();

    const look = (now: boolean) => {
      looking = now;

      for (const changed of Array.from(watching)) changed();
    };

    const api = client(undefined, {
      attention: {
        here: () => looking,
        watch(changed: () => void) {
          watching.add(changed);

          return () => watching.delete(changed);
        },
      },
      restAfterMs: 10_000,
    });

    const statuses: string[] = [];

    const watch = api.agent("a").watchChat(
      "7",
      () => {},
      (status) => statuses.push(status),
    );

    await tick();
    const first = latestSocket(AGENT);
    first.open();
    first.tell({ type: "chat", chat: "7", event: { type: "snapshot", state: chatOf("hi") } });

    look(false);
    await vi.advanceTimersByTimeAsync(9_000);
    look(true);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(first.closed).toBe(false);

    look(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(first.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(sockets(AGENT)).toHaveLength(1);
    // It did not fail, so it is not said to have.
    expect(statuses).toEqual(["connecting", "open"]);

    look(true);
    await tick();
    expect(sockets(AGENT)).toHaveLength(2);
    socketAt(AGENT, 1).open();
    expect(socketAt(AGENT, 1).said).toEqual([{ type: "follow", chat: "7" }]);

    look(false);
    await vi.advanceTimersByTimeAsync(10_000);
    watch.close();
    look(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets(AGENT)).toHaveLength(2);
    expect(watching.size).toBe(0);
  });

  it("stops when the agent is refused, as for one that is gone or someone signed out", async () => {
    const asked: string[] = [];

    const api = client(async (input) => {
      asked.push(new URL(input instanceof Request ? input.url : input).pathname);

      return Response.json({ error: "Agent not found" }, { status: 404 });
    });

    const statuses: string[] = [];
    api.agent("a").watchChat(
      "7",
      () => {},
      (status) => statuses.push(status),
    );
    await tick();
    socketAt(AGENT, 0).drop();
    await tick();
    expect(asked).toEqual(["/api/agents/a"]);
    expect(statuses).toEqual(["connecting", "closed"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets(AGENT)).toHaveLength(1);
  });

  it("keeps trying while the server cannot be reached at all", async () => {
    const api = client(async () => {
      throw new TypeError("Failed to fetch");
    });

    const statuses: string[] = [];
    api.agent("a").watchChat(
      "7",
      () => {},
      (status) => statuses.push(status),
    );
    await tick();

    for (let tries = 0; tries < 4; tries++) {
      latestSocket(AGENT).drop();
      await vi.advanceTimersByTimeAsync(10_000);
    }

    expect(sockets(AGENT)).toHaveLength(5);
    expect(statuses).toEqual(["connecting", "reconnecting", "reconnecting", "reconnecting", "reconnecting"]);
  });

  it("follows by event stream where the server answers and gives no socket", async () => {
    const asked: string[] = [];

    const api = client(async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      asked.push(path);

      if (!path.endsWith("/events")) return Response.json({});

      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encodeSse(
                path.includes("/chats/") ? { type: "snapshot", state: chatOf("by stream") } : { type: "ready" },
              ),
            );
            const signal = init?.signal;

            if (!signal) throw new Error("Missing stream signal");

            signal.addEventListener("abort", () => controller.error(new Error("gone")));
          },
        }),
      );
    });

    // Every socket is refused as it is made.
    FakeSocket.serve = (socket) => socket.drop();
    const events: AgentEvent[] = [];
    const states: ChatState[] = [];
    const statuses: string[] = [];
    const watch = api.agent("a").watch((event) => events.push(event));

    const chat = api.agent("a").watchChat(
      "7",
      (state) => states.push(state),
      (status) => statuses.push(status),
    );

    await vi.advanceTimersByTimeAsync(1_000);
    // Tried twice, and then the streams.
    expect(sockets(AGENT)).toHaveLength(2);
    expect(asked).toEqual(["/api/agents/a", "/api/agents/a", "/api/agents/a/events", "/api/agents/a/chats/7/events"]);
    expect(events).toEqual([{ type: "ready" }]);
    expect(states).toEqual([chatOf("by stream")]);
    expect(statuses.at(-1)).toBe("open");

    // What is followed from here on goes by stream at once, for any agent.
    const made = FakeSocket.made.length;
    const other = api.agent("b").watchChat("1", () => {});
    await tick();
    expect(FakeSocket.made).toHaveLength(made);
    expect(asked.at(-1)).toBe("/api/agents/b/chats/1/events");
    // And letting go lets go of the streams.
    watch.close();
    chat.close();
    other.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toHaveLength(5);
  });
});
