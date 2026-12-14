import {
  type ChatEvent,
  type ChatState,
  type Json,
  EMPTY_CHAT,
  encodeSse,
  SSE_HEARTBEAT,
  SSE_HEARTBEAT_MS,
} from "@do-computer/protocol";
import { describe, expect, it, vi } from "@effect/vitest";
import { Deferred, Effect, Schema } from "effect";
import { ApiError, createClient } from "../src/index.ts";

function sse(events: ChatEvent[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) controller.enqueue(encodeSse(event));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

describe("client", () => {
  it("drops invalid stream payloads but retains authors, attachments and tool details", async () => {
    const message: ChatState["messages"][number] = {
      id: "1",
      role: "user",
      status: "done",
      author: { id: "maya", name: "Maya" },
      parts: [
        { type: "text", text: "Hi" },
        { type: "image", data: "YWJj", mimeType: "image/png" },
      ],
    };

    const snapshot: ChatState = { ...EMPTY_CHAT, messages: [message] };

    const tool = {
      type: "tool",
      toolCallId: "t1",
      name: "lookup",
      args: { values: [false, null] },
      status: "running",
    } as const;

    const updates: ChatState[] = [];
    const done = Promise.withResolvers<void>();

    const frames = [
      { type: "snapshot", state: { messages: [null] } },
      { type: "snapshot", state: snapshot },
      { type: "part", index: -1, messageId: "1", part: tool },
      { type: "part", index: 2, messageId: "1", part: tool },
      { type: "tool", toolCallId: "t1", output: { set: "found" }, details: { nested: [1, "two"] }, status: "done" },
      { type: "busy", busy: true },
    ];

    const api = createClient({
      baseUrl: "",
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const frame of frames) controller.enqueue(encodeSse(frame));
            },
          }),
        ),
    });

    const sub = api.agent("a").watchChat("7", (state) => {
      updates.push(state);

      if (state.busy) done.resolve();
    });

    await done.promise;
    sub.close();
    expect(updates).toHaveLength(4);
    expect(updates[0]).toEqual(snapshot);
    expect(updates.at(-1)?.messages[0]).toEqual({
      ...message,
      parts: [...message.parts, { ...tool, status: "done", output: "found", details: { nested: [1, "two"] } }],
    });
  });

  it("discards a rejected library body and keeps the file-specific error", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const api = createClient({ baseUrl: "", fetch: async () => new Response(body, { status: 404 }) });
    await expect(api.agent("a").libraryText("missing")).rejects.toMatchObject({
      status: 404,
      message: "The file could not be read.",
    });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("reads library text at the requested revision with the session headers", async () => {
    const api = createClient({
      baseUrl: "https://app.test",
      headers: async () => ({ "x-session": "fake" }),
      fetch: async (url, init) => {
        expect(url).toBe("https://app.test/api/agents/a/library/f?rev=2");
        expect(new Headers(init?.headers).get("x-session")).toBe("fake");

        return new Response("Café 🍵");
      },
    });

    await expect(api.agent("a").libraryText("f", 2)).resolves.toBe("Café 🍵");
  });

  it("turns an error response into an ApiError with its code", async () => {
    const client = createClient({
      baseUrl: "http://app",
      fetch: async () => Response.json({ error: "Sign in first", code: "unauthenticated" }, { status: 401 }),
    });

    const result = client.me();
    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(result).rejects.toBeInstanceOf(Error);
    await expect(result).rejects.toHaveProperty("_tag", "ApiError");
    await expect(result).rejects.toMatchObject({ status: 401, code: "unauthenticated", message: "Sign in first" });
  });

  it.each([
    [429, '{"message":"Too many requests"}', "Too many requests"],
    [502, "Bad gateway", "Request failed (502)"],
    [500, "null", "Request failed (500)"],
    [400, '{"error":{"detail":"private"},"code":123}', "Request failed (400)"],
  ])("keeps HTTP %i and only exposes valid error fields", async (status, body, message) => {
    const client = createClient({ baseUrl: "", fetch: async () => new Response(body, { status }) });
    const result = client.me();
    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(result).rejects.toMatchObject({ status, message, code: undefined });
  });

  it("preserves the original network failure", async () => {
    const offline = new TypeError("offline");
    const client = createClient({ baseUrl: "", fetch: () => Promise.reject(offline) });
    await expect(client.me()).rejects.toBe(offline);
  });

  it("rejects an empty success body as invalid JSON", async () => {
    const empty = createClient({ baseUrl: "", fetch: async () => new Response(null, { status: 204 }) });
    await expect(empty.me()).rejects.toBeInstanceOf(SyntaxError);
  });

  it("does not send a cancelled request when session headers arrive late", async () => {
    const controller = new AbortController();
    const headers = Promise.withResolvers<Record<string, string>>();
    const fetch = vi.fn(async () => Response.json({}));
    const client = createClient({ baseUrl: "", headers: () => headers.promise, fetch });
    const pending = client.me({ signal: controller.signal });
    controller.abort();
    headers.resolve({});
    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.effect("cancels an in-flight fetch with the caller's reason", () => {
    const controller = new AbortController();

    return Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal>();

      const client = createClient({
        baseUrl: "",
        fetch: (_input, init) => {
          const signal = init?.signal;

          if (!signal) throw new Error("Missing request signal");

          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
            Deferred.doneUnsafe(started, Effect.succeed(signal));
          });
        },
      });

      const pending = client.me({ signal: controller.signal });
      const signal = yield* Deferred.await(started);
      const reason = new Error("The server took too long to answer.");
      controller.abort(reason);
      yield* Effect.promise(() => expect(pending).rejects.toBe(reason));
      expect(signal.reason).toBe(reason);
    });
  });

  it("passes native upload bytes, async session headers and credentials to the injected fetch", async () => {
    const body = new Blob(["recording"]);

    const client = createClient({
      baseUrl: "https://app",
      credentials: "omit",
      headers: async () => ({ cookie: "session=abc" }),
      fetch: async (input, init) => {
        expect(input).toBe("https://app/api/transcribe");
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe(body);
        expect(init?.credentials).toBe("omit");
        const headers = new Headers(init?.headers);
        expect(headers.get("cookie")).toBe("session=abc");
        expect(headers.get("content-type")).toBe("audio/mp4");

        return Response.json({ text: "hello" });
      },
    });

    await expect(client.transcribe({ type: "audio/mp4", body })).resolves.toBe("hello");
  });

  const created = {
    id: "created",
    model: "echo",
    name: null,
    avatar: null,
    tagline: null,
    thinking: "medium",
    createdAt: 1,
    hatched: false,
    outfit: { hat: "cap" },
  };

  it("checks all three agent entry points before returning server data", async () => {
    const broken = createClient({
      baseUrl: "",
      fetch: async () => Response.json({ agent: { id: "incomplete" }, agents: [created, null] }),
    });

    await expect(broken.createAgent()).rejects.toSatisfy(Schema.isSchemaError);
    await expect(broken.makeAgent("household", true)).rejects.toSatisfy(Schema.isSchemaError);
    await expect(broken.listAgents()).rejects.toSatisfy(Schema.isSchemaError);

    const client = createClient({
      baseUrl: "",
      fetch: async () => Response.json({ agent: created, agents: [created] }),
    });

    expect(await client.listAgents()).toEqual([created]);
    expect(await client.createAgent()).toEqual(created);
    expect(await client.makeAgent()).toEqual({ agent: created });
  });

  it("validates workspace roles, member details and invitation permissions on the wire", async () => {
    const person = { id: "person", name: "Owner", image: null };
    const member = { ...person, email: "owner@example.test", role: "owner", joinedAt: 1 };
    const summary = { id: "household", name: "Household", color: "teal" };
    const workspace = { ...summary, kind: "team", role: "owner", members: [member], createdAt: 1, savedCards: true };

    const invite = {
      id: "invite",
      workspace: summary,
      invitedBy: person,
      note: null,
      role: "member",
      members: [person],
      agents: [{ id: "janet-prime", name: "Janet Prime", avatar: null, hatched: true }],
      expiresAt: 2,
    };

    const payload = { workspaces: [workspace], invitations: [invite] };
    const clientFor = (data: Json) => createClient({ baseUrl: "", fetch: async () => Response.json(data) });

    await expect(clientFor(payload).workspaces()).resolves.toEqual(payload);
    await expect(clientFor(invite).invitation("invite")).resolves.toEqual(invite);

    for (const broken of [
      { ...payload, workspaces: [{ ...workspace, role: "superuser" }] },
      { ...payload, workspaces: [{ ...workspace, members: [{ ...member, role: null }] }] },
      { ...payload, invitations: [{ ...invite, role: "owner" }] },
    ]) {
      await expect(clientFor(broken).workspaces()).rejects.toSatisfy(Schema.isSchemaError);
    }

    await expect(clientFor({ ...invite, agents: [null] }).invitation("invite")).rejects.toSatisfy(Schema.isSchemaError);
  });

  it("only asks to set up Prime on explicit creation in Household", async () => {
    const bodies: unknown[] = [];

    const client = createClient({
      baseUrl: "http://app",
      fetch: async (input, init) => {
        const request = new Request(input, init);
        expect(request.method).toBe("POST");
        expect(request.url).toBe("http://app/api/agents");
        bodies.push(await request.json());

        return Response.json({ agent: created }, { status: 201 });
      },
    });

    await client.makeAgent();
    await client.makeAgent("household");
    await client.makeAgent("household", false);
    await client.makeAgent("household", true);
    expect(bodies).toEqual([
      {},
      { workspaceId: "household" },
      { workspaceId: "household", prime: false },
      { workspaceId: "household", prime: true },
    ]);
  });

  it("sends JSON with credentials and any extra headers", async () => {
    let seen: Request | undefined;

    const client = createClient({
      baseUrl: "http://app",
      headers: () => ({ cookie: "session=abc" }),
      fetch: async (input, init) => {
        seen = new Request(input, init);

        return Response.json({ submissionId: "7" });
      },
    });

    await client.agent("a 1").send("3", { text: "hi", requestId: "r" });
    expect(seen?.url).toBe("http://app/api/agents/a%201/chats/3/messages");
    expect(seen?.credentials).toBe("include");
    expect(seen?.headers.get("content-type")).toBe("application/json");
    expect(seen?.headers.get("cookie")).toBe("session=abc");
    expect(await seen?.json()).toEqual({ text: "hi", requestId: "r" });
  });

  it("reconnects a dropped chat stream and resumes from the new snapshot", async () => {
    const first: ChatState = {
      ...EMPTY_CHAT,
      busy: true,
      messages: [{ id: "1", role: "user", parts: [{ type: "text", text: "hi" }], status: "done" }],
    };

    const reply: ChatState["messages"][number] = {
      id: "2",
      role: "assistant",
      parts: [{ type: "text", text: "hello" }],
      status: "done",
    };

    const second: ChatState = {
      ...first,
      busy: false,
      messages: [...first.messages, reply],
    };

    let connections = 0;

    const client = createClient({
      baseUrl: "",
      fetch: async () => {
        connections++;

        // The first connection drops after its snapshot; the second carries the rest.
        return connections === 1
          ? sse([{ type: "snapshot", state: first }])
          : sse([
              { type: "snapshot", state: first },
              { type: "message", message: reply },
              { type: "busy", busy: false },
            ]);
      },
    });

    const states: ChatState[] = [];
    const statuses: string[] = [];
    const done = Promise.withResolvers<void>();

    const subscription = client.agent("a").watchChat(
      "1",
      (state) => {
        states.push(state);

        if (!state.busy) done.resolve();
      },
      (status) => statuses.push(status),
    );

    await done.promise;
    subscription.close();
    expect(states.at(-1)).toEqual(second);
    expect(connections).toBe(2);
    expect(statuses.slice(0, 4)).toEqual(["connecting", "open", "reconnecting", "open"]);
  });

  it("closes immediately during backoff and cancels the next attempt", async () => {
    vi.useFakeTimers();

    try {
      const statuses: string[] = [];
      let attempts = 0;

      const client = createClient({
        baseUrl: "",
        fetch: async () => {
          attempts++;

          return new Response(null, { status: 503 });
        },
      });

      const subscription = client.agent("a").watchChat(
        "1",
        () => {},
        (status) => statuses.push(status),
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(statuses).toEqual(["connecting", "reconnecting"]);
      subscription.close();
      subscription.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses).toEqual(["connecting", "reconnecting", "closed"]);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(attempts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops delivering buffered events if the subscriber closes at the first snapshot", async () => {
    const client = createClient({
      baseUrl: "",
      fetch: async () =>
        sse([
          { type: "snapshot", state: EMPTY_CHAT },
          { type: "busy", busy: true },
        ]),
    });

    const closed = Promise.withResolvers<void>();
    const updates: boolean[] = [];

    const subscription = client.agent("a").watchChat(
      "1",
      (state) => {
        updates.push(state.busy);
        subscription.close();
      },
      (status) => {
        if (status === "closed") closed.resolve();
      },
    );

    await closed.promise;
    expect(updates).toEqual([false]);
  });

  it("asks again for a stream that has gone quiet without ending", async () => {
    vi.useFakeTimers();

    try {
      const state: ChatState = { ...EMPTY_CHAT, busy: true };
      const given: AbortSignal[] = [];
      const beats: ReadableStreamDefaultController<Uint8Array>[] = [];

      const client = createClient({
        baseUrl: "",
        fetch: async (_input, init) => {
          const signal = init?.signal;

          if (!signal) throw new Error("Missing stream signal");

          given.push(signal);
          // Neither connection ever ends. The second is told the chat is no longer busy.
          const later = given.length > 1;

          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                beats.push(controller);
                controller.enqueue(encodeSse({ type: "snapshot", state: { ...state, busy: !later } }));
                signal.addEventListener("abort", () => controller.error(new Error("gone")));
              },
            }),
          );
        },
      });

      const states: ChatState[] = [];
      const subscription = client.agent("a").watchChat("1", (next) => states.push(next));
      await vi.advanceTimersByTimeAsync(0);
      expect(states.at(-1)?.busy).toBe(true);

      // One that still sends its heartbeat is kept, however long it has nothing to say.
      for (let beat = 0; beat < 6; beat++) {
        await vi.advanceTimersByTimeAsync(SSE_HEARTBEAT_MS);
        const stream = beats[0];

        if (!stream) throw new Error("Missing stream");

        stream.enqueue(SSE_HEARTBEAT);
      }

      await vi.advanceTimersByTimeAsync(0);
      expect(given).toHaveLength(1);

      // Then nothing at all: it is given up, and the chat is read again from the start.
      await vi.advanceTimersByTimeAsync(3 * SSE_HEARTBEAT_MS + 1_000);
      expect(given[0]?.aborted).toBe(true);
      expect(given).toHaveLength(2);
      expect(states.at(-1)?.busy).toBe(false);
      subscription.close();
      expect(given[1]?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks again for a stream the server never answered", async () => {
    vi.useFakeTimers();

    try {
      const given: AbortSignal[] = [];

      const client = createClient({
        baseUrl: "",
        fetch: (_input, init) => {
          const signal = init?.signal;

          if (!signal) throw new Error("Missing stream signal");

          given.push(signal);

          // The first is never answered, as by a server that is stuck. The second is.
          if (given.length === 1) {
            return new Promise<Response>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("gone")));
            });
          }

          return Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(encodeSse({ type: "snapshot", state: EMPTY_CHAT }));
                },
              }),
            ),
          );
        },
      });

      const states: ChatState[] = [];
      const subscription = client.agent("a").watchChat("1", (next) => states.push(next));
      await vi.advanceTimersByTimeAsync(3 * SSE_HEARTBEAT_MS - 1_000);
      expect(given).toHaveLength(1);
      expect(given[0]?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(given[0]?.aborted).toBe(true);
      expect(given).toHaveLength(2);
      expect(states).toHaveLength(1);
      subscription.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets go of a stream nobody is looking at, and asks again when someone is", async () => {
    vi.useFakeTimers();

    try {
      const given: AbortSignal[] = [];

      const client = createClient({
        baseUrl: "",
        fetch: async (_input, init) => {
          const signal = init?.signal;

          if (!signal) throw new Error("Missing stream signal");

          given.push(signal);
          const later = given.length > 1;

          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encodeSse({ type: "snapshot", state: { ...EMPTY_CHAT, busy: !later } }));
                signal.addEventListener("abort", () => controller.error(new Error("gone")));
              },
            }),
          );
        },
        attention: {
          here: () => looking,
          watch(changed) {
            watching.add(changed);

            return () => watching.delete(changed);
          },
        },
        restAfterMs: 10_000,
      });

      let looking = true;
      const watching = new Set<() => void>();

      const look = (now: boolean) => {
        looking = now;

        for (const changed of Array.from(watching)) changed();
      };

      const states: ChatState[] = [];
      const statuses: string[] = [];

      const subscription = client.agent("a").watchChat(
        "1",
        (next) => states.push(next),
        (status) => statuses.push(status),
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(states.at(-1)?.busy).toBe(true);

      // Away for less than the wait, and back: the stream is the same one.
      look(false);
      await vi.advanceTimersByTimeAsync(9_000);
      look(true);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(given).toHaveLength(1);
      expect(given[0]?.aborted).toBe(false);

      // Away for all of it: let go of, and not asked for again however long it lasts.
      look(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(given[0]?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(given).toHaveLength(1);
      // It did not fail, so it is not said to have.
      expect(statuses).toEqual(["connecting", "open"]);

      // Back: asked for at once, and what changed meanwhile is in its first event.
      look(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(given).toHaveLength(2);
      expect(states.at(-1)?.busy).toBe(false);

      // Closed while resting, it does not come back when someone looks.
      look(false);
      await vi.advanceTimersByTimeAsync(10_000);
      subscription.close();
      look(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(given).toHaveLength(2);
      expect(watching.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops instead of retrying a stream the server refuses", async () => {
    let connections = 0;

    const client = createClient({
      baseUrl: "",
      fetch: async () => {
        connections++;

        return Response.json({ error: "Chat not found" }, { status: 404 });
      },
    });

    const closed = Promise.withResolvers<void>();
    client.agent("a").watchChat(
      "nope",
      () => {},
      (status) => status === "closed" && closed.resolve(),
    );
    await closed.promise;
    expect(connections).toBe(1);
  });
});
