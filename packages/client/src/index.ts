import {
  type AddComputerRequest,
  type AddConnectorRequest,
  type AgentSummary,
  type AgentUsage,
  type ApprovalDecision,
  type ApprovalRule,
  type ApprovalsState,
  type ChangeLoginRequest,
  type SavedCard,
  type SavedCardsState,
  type SaveCardRequest,
  type SavedLogin,
  type SavedLoginsState,
  type SaveLoginRequest,
  type ChatHistoryPage,
  type HistoryHit,
  type JobStatus,
  type JobSummary,
  type LiveView,
  type UseWhat,
  type Avatar,
  type CallLine,
  type CallsState,
  type CallWorkRequest,
  type CallWorkResponse,
  type ChatState,
  type ChatSummary,
  type ComputerKinds,
  type ComputerRequest,
  type ComputerSummary,
  type Dood,
  type DoodOrder,
  type MadeDood,
  type NewDood,
  type ConfirmPairingRequest,
  type AppsAccess,
  type ConnectorResult,
  type ConnectorSummary,
  type ConnectSlackRequest,
  type CreateWorkspaceRequest,
  type CreatureState,
  EMPTY_CHAT,
  type Invitation,
  type InviteRequest,
  type InviteResult,
  type Json,
  type LibraryFile,
  type LibraryListing,
  type LibraryVersion,
  type McpAppToolResult,
  type AnswerModelLoginRequest,
  type ModelLogin,
  type ModelOption,
  type ModelProvidersState,
  type StartModelLoginRequest,
  type Outfit,
  personalWorkspaceId,
  PING_FRAME,
  type PresenceUpdate,
  readSse,
  SSE_HEARTBEAT_MS,
  reduceChat,
  type Pin,
  type ScheduleSummary,
  type SecretRequest,
  type SendMessageRequest,
  type StartCallRequest,
  type StartCallResponse,
  type SendMessageResponse,
  sitePath,
  type SiteSummary,
  type SentInvitation,
  type SkillDetail,
  type SkillSummary,
  type SlackState,
  type ThinkingLevel,
  type UpdateChatRequest,
  type UpdateScheduleRequest,
  type UpdateWorkspaceRequest,
  type WorkspaceOptions,
  type UserSettings,
  type WorkspaceRole,
  type WorkspaceSummary,
} from "@do-computer/protocol";
import {
  AgentEvent,
  AgentList,
  ChatEvent,
  CreateAgentRequest,
  CreatedAgent,
  FeedEvent,
  InvitationPreview,
  PresenceEvent,
  WorkspacesState,
} from "@do-computer/protocol/requests";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Struct from "effect/Struct";
import {
  type Attention,
  attended,
  reconnectDelay,
  type StreamStatus,
  type Subscription,
  unattended,
} from "./attention.ts";
import { createFollowing, type SocketConstructor, type SocketLike } from "./follow.ts";

export class ApiError extends Data.TaggedError("ApiError")<{ message: string }> {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super({ message });
  }
}

const ErrorPayload = Schema.Struct({
  error: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
});

interface ErrorPayload extends Schema.Schema.Type<typeof ErrorPayload> {}

const decodePresence = Schema.decodeUnknownOption(Schema.fromJsonString(PresenceEvent));
const decodeFeed = Schema.decodeUnknownOption(Schema.fromJsonString(FeedEvent));
const decodeError = Schema.decodeUnknownEffect(ErrorPayload);
const encodeCreation = Schema.encodeEffect(Schema.fromJsonString(CreateAgentRequest));
const decodeCreated = Schema.decodeUnknownEffect(CreatedAgent);
const decodeList = Schema.decodeUnknownEffect(AgentList);
const decodeWorkspaces = Schema.decodeUnknownEffect(WorkspacesState);
const decodeInvitation = Schema.decodeUnknownEffect(InvitationPreview);

function readJson<T>(response: HttpClientResponse.HttpClientResponse) {
  const source = Option.getOrThrow(HttpClientResponse.toWeb(response));

  return Effect.tryPromise<T, HttpClientError.DecodeError>({
    try: () => source.json(),
    catch: (cause) => new HttpClientError.DecodeError({ request: response.request, response, cause }),
  });
}

const rejectStatus = Effect.fn("Client.rejectStatus")(function* (response: HttpClientResponse.HttpClientResponse) {
  const body = yield* readJson<unknown>(response).pipe(
    Effect.flatMap(decodeError),
    Effect.catchTag(["DecodeError", "SchemaError"], () => Effect.succeed<ErrorPayload>({})),
  );

  return yield* new ApiError(
    response.status,
    body.error ?? body.message ?? `Request failed (${response.status})`,
    body.code,
  );
});

type JsonRequestInit = RequestInit & Pick<HttpClientRequest.Options, "method">;

export * from "./app-host.ts";

export type { Attention, StreamStatus, Subscription } from "./attention.ts";

export type { SocketConstructor, SocketLike } from "./follow.ts";

export * from "./call.ts";

export * from "./call-events.ts";

export { playCallScript } from "./call-script.ts";

export * from "./call-said.ts";

export type ClientOptions = {
  /** Origin of the deployment, or "" for same-origin requests from the web app. */
  readonly baseUrl: string;
  /** `fetch` to use. Pass `expo/fetch` on React Native, whose global fetch cannot stream. */
  readonly fetch?: typeof fetch;
  /** Extra headers per request, for example a session cookie on platforms without a cookie jar. */
  readonly headers?: () => Record<string, string> | Promise<Record<string, string>>;
  /**
   * Whether the platform's own cookie jar is used. Default `include`; pass `omit` when `headers`
   * carries the session, so it is not sent twice.
   */
  readonly credentials?: RequestCredentials;
  /**
   * Whether anyone is looking, where the platform can tell: a browser's tab can be hidden. A
   * stream nobody has looked at for a while is let go of, and asked for again when someone
   * does. Without this, streams are kept for as long as they are subscribed to.
   */
  readonly attention?: Attention;
  /** How long nobody has to have been looking before a stream is let go of. Default a minute. */
  readonly restAfterMs?: number;
  /**
   * Follow agents over WebSockets where they can be had, and over event streams where not. A
   * socket does not keep an agent in memory on the server as a stream does. Needs a platform
   * whose WebSockets carry the session, which is a browser on the app's own address, or a
   * `webSocket` that sends it.
   */
  readonly sockets?: boolean;
  /**
   * `WebSocket` to use, for following agents, for presence and for the feed. Default: the
   * platform's. A phone passes one that sends its session cookie, which its own does not.
   */
  readonly webSocket?: SocketConstructor;
};

export type Me = {
  user: { id: string; email: string; name: string; image?: string | null };
  google: boolean;
  github: boolean;
  signup: "open" | "invite" | "waitlist";
  /** Whether they may sign the deployment itself in to model providers, for everyone's agents. */
  admin?: boolean;
  /** They have an account and are on the waiting list: the app itself is not theirs to use yet. */
  waiting?: boolean;
  /** The Janet they hatched or claimed, until it is their agent. */
  dood?: Dood;
};

/** Someone on the waiting list, as those who run the deployment see them. */
export type WaitingPerson = {
  id: string;
  name: string;
  email: string;
  joinedAt: number;
  dood: { id: string; name: string; color: string; seed: string } | null;
};

/** Everything about one agent that is not a chat transcript. */
export type AgentState = {
  agent: AgentSummary;
  /** The user's IANA timezone as the agent knows it. */
  timezone: string | null;
  /** The team that shares it, by name. Null: it is one person's. */
  team?: string | null;
  soul: string;
  user: string;
  memory: string;
  limits: { memory: number; user: number };
  chats: ChatSummary[];
};

export type AgentPatch = {
  name?: string;
  tagline?: string;
  avatar?: Avatar;
  soul?: string;
  user?: string;
  memory?: string;
  model?: string;
  /** How hard it thinks before it answers. Applies from its next reply. */
  thinking?: ThinkingLevel;
  timezone?: string;
  /** Its owner has watched it hatch. There is no putting it back in its egg. */
  hatched?: true;
  /** The voice it speaks in on a call. Null: the one picked for it by its id. */
  voice?: string | null;
};

/** A computer waiting to be paired, as shown to the user before they agree. */
export type PairingRequest = {
  code: string;
  name: string;
  platform: string;
  hostname: string;
  home: string;
  readOnly: boolean;
};

/** A place in a team's presence: say where this tab is, and stop. */
export type PresenceLink = Subscription & { update(where: PresenceUpdate): void };

/** How often a presence socket is pinged, so that whatever is between it and the server keeps it. */
const PRESENCE_PING_MS = 30_000;

/** How long a stream may say nothing, heartbeats included, before it is taken for lost. */
const STREAM_SILENCE_MS = 3 * SSE_HEARTBEAT_MS;

export function createClient(options: ClientOptions) {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);

  async function prepare(init: RequestInit): Promise<RequestInit> {
    const headers = new Headers(init.headers);

    for (const [name, value] of Object.entries((await options.headers?.()) ?? {})) {
      headers.set(name, value);
    }

    if (init.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    return { credentials: options.credentials ?? "include", ...init, headers };
  }

  const http = HttpClient.makeWith(
    Effect.fn("Client.fetch")(function* (pending: Effect.Effect<HttpClientRequest.HttpClientRequest>) {
      const outgoing = yield* pending;
      const init = yield* FetchHttpClient.RequestInit;
      const transportError = (cause: unknown) => new HttpClientError.TransportError({ request: outgoing, cause });

      const prepared = yield* Effect.tryPromise({
        try: () => prepare({ ...init, method: outgoing.method, headers: outgoing.headers }),
        catch: transportError,
      });

      const response = yield* Effect.tryPromise({
        try: (cancel) => doFetch(outgoing.url, { ...prepared, signal: init.signal ?? cancel }),
        catch: transportError,
      });

      return HttpClientResponse.fromWeb(outgoing, response);
    }),
    Effect.succeed,
  );

  function execute(path: string, init: JsonRequestInit) {
    const outgoing = HttpClientRequest.make(init.method ?? "GET")(`${options.baseUrl}${path}`, {
      headers: init.headers,
    });

    return http.execute(outgoing).pipe(Effect.provideService(FetchHttpClient.RequestInit, init));
  }

  const requestJson = Effect.fn("Client.request")(function* <T>(path: string, init: JsonRequestInit) {
    const response = yield* execute(path, init);

    return yield* HttpClientResponse.matchStatus(response, { "2xx": readJson<T>, orElse: rejectStatus });
  });

  async function runRequest<T>(
    work: Effect.Effect<
      T,
      ApiError | Schema.SchemaError | HttpClientError.TransportError | HttpClientError.DecodeError
    >,
    signal?: AbortSignal,
  ): Promise<T> {
    const exit = await Effect.runPromiseExit(work, { signal });

    if (Exit.isSuccess(exit)) return exit.value;

    if (signal?.aborted && Cause.hasInterruptsOnly(exit.cause)) throw signal.reason;

    const error = Option.getOrThrowWith(Cause.findErrorOption(exit.cause), () => Cause.squash(exit.cause));
    throw error instanceof ApiError || Schema.isSchemaError(error) ? error : error.cause;
  }

  function request<T>(path: string, init: JsonRequestInit = {}): Promise<T> {
    return runRequest(requestJson<T>(path, init), init.signal ?? undefined);
  }

  const discard = (response: HttpClientResponse.HttpClientResponse) =>
    Effect.sync(() => {
      const { body } = Option.getOrThrow(HttpClientResponse.toWeb(response));
      void body?.cancel().catch(() => {});
    });

  const probe = Effect.fn("Client.probeAccess")(function* (agentId: string) {
    const result = yield* execute(`/api/agents/${encodeURIComponent(agentId)}`, {}).pipe(Effect.option);

    if (Option.isNone(result)) return Option.none<number>();

    yield* discard(result.value);

    return Option.some(result.value.status);
  });

  const libraryText = Effect.fn("Client.libraryText")(function* (path: string) {
    const response = yield* execute(path, {});
    const source = Option.getOrThrow(HttpClientResponse.toWeb(response));

    if (!source.ok) {
      yield* discard(response);

      return yield* new ApiError(response.status, "The file could not be read.");
    }

    return yield* Effect.tryPromise({
      try: () => source.text(),
      catch: (cause) => new HttpClientError.DecodeError({ request: response.request, response, cause }),
    });
  });

  const post = <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "POST", body: JSON.stringify(body ?? {}) });

  const create = Effect.fn("Client.createAgent")(function* (workspaceId?: string, prime?: boolean) {
    const input: Struct.Mutable<CreateAgentRequest> = {};

    if (workspaceId !== undefined) input.workspaceId = workspaceId;

    if (prime !== undefined) input.prime = prime;
    const body = yield* encodeCreation(input);
    const response = yield* requestJson<unknown>("/api/agents", { method: "POST", body });

    return yield* decodeCreated(response);
  });

  const patch = <T>(path: string, body: unknown) => request<T>(path, { method: "PATCH", body: JSON.stringify(body) });

  /**
   * Follow a server-sent event stream until closed, reconnecting with backoff. Every connection
   * begins with an event that says where things stand, a chat's whole state or an agent's
   * `ready`, and what happened while there was no connection is not sent again: the one
   * following has to start over from that first event.
   */
  function stream<T>(
    path: string,
    schema: Schema.Decoder<T>,
    onEvent: (event: T) => void,
    onStatus?: (status: StreamStatus) => void,
  ): Subscription {
    const decode = Schema.decodeUnknownOption(schema);
    const { attention } = options;
    let attempt = 0;

    const connect = Effect.fn("Client.connectStream")(function* () {
      const signal = yield* Effect.abortSignal;
      const bytes = yield* Queue.sliding<void>(1);

      const hear = () => {
        Queue.offerUnsafe(bytes, undefined);
      };

      const silence = Queue.take(bytes).pipe(
        Effect.timeoutOption(STREAM_SILENCE_MS),
        Effect.repeat({ while: Option.isSome }),
        Effect.as("retry" as const),
      );

      const listen = Effect.gen(function* () {
        const response = yield* execute(path, { headers: { accept: "text/event-stream" }, signal });
        const { status, ok, body } = Option.getOrThrow(HttpClientResponse.toWeb(response));

        if (!ok || body === null) {
          yield* discard(response);

          return status >= 400 && status < 500 ? ("closed" as const) : ("retry" as const);
        }

        attempt = 0;
        onStatus?.("open");
        hear();

        yield* Stream.fromAsyncIterable(
          readSse<unknown>(body, hear),
          (cause) => new HttpClientError.DecodeError({ request: response.request, response, cause }),
        ).pipe(
          Stream.runForEach((raw) =>
            Effect.sync(() => {
              const event = decode(raw);

              if (Option.isSome(event)) onEvent(event.value);
            }),
          ),
        );

        return "retry" as const;
      });

      return yield* Effect.raceAllFirst([
        listen.pipe(Effect.orElseSucceed(() => "retry" as const)),
        silence,
        attention ? unattended(attention, options.restAfterMs).pipe(Effect.as("resume" as const)) : Effect.never,
      ]);
    });

    const reconnect = Schedule.forever.pipe(
      Schedule.setInputType<Effect.Success<ReturnType<typeof connect>>>(),
      Schedule.while(({ input }) => input !== "closed"),
      Schedule.addDelay(({ input }) => {
        if (input === "resume" && attention) {
          return attended(attention).pipe(Effect.as(0));
        }

        onStatus?.("reconnecting");

        return reconnectDelay(attempt++);
      }),
    );

    onStatus?.("connecting");

    const stop = Effect.runCallback(connect().pipe(Effect.scoped, Effect.repeat(reconnect)), {
      onExit: () => onStatus?.("closed"),
    });

    return { close: () => stop() };
  }

  /** A chat by its event stream: its state as a client holds it, after every change. */
  const chatStream = (
    agentId: string,
    chatId: string,
    onState: (state: ChatState) => void,
    onStatus?: (status: StreamStatus) => void,
  ): Subscription => {
    let state = EMPTY_CHAT;

    return stream<ChatEvent>(
      `/api/agents/${encodeURIComponent(agentId)}/chats/${chatId}/events`,
      ChatEvent,
      (event) => {
        state = reduceChat(state, event);
        onState(state);
      },
      onStatus,
    );
  };

  const agentStream = (
    agentId: string,
    onEvent: (event: AgentEvent) => void,
    onStatus?: (status: StreamStatus) => void,
  ): Subscription =>
    stream<AgentEvent>(`/api/agents/${encodeURIComponent(agentId)}/events`, AgentEvent, onEvent, onStatus);

  const webSocket = options.webSocket ?? globalThis.WebSocket;

  function live<A>(
    workspaceId: string,
    decode: (frame: string) => Option.Option<A>,
    onEvent: (event: A) => void,
    opened: (socket: Pick<SocketLike, "send">) => void,
    disconnected: (code: number) => boolean,
  ) {
    if (!webSocket) throw new Error("Presence and the activity feed require WebSocket support.");
    const Socket = webSocket;
    const origin = options.baseUrl === "" ? globalThis.location.origin : options.baseUrl;
    const url = origin.replace(/^http/, "ws") + "/api/presence/" + encodeURIComponent(workspaceId);
    let attempt = 0;

    const connect = Effect.fn("Client.connectPresence")(function* () {
      const ready = yield* Deferred.make<void>();
      const ended = yield* Deferred.make<number>();
      const socket = new Socket(url);

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          Object.assign(socket, { onopen: null, onmessage: null, onclose: null });

          if (!Deferred.isDoneUnsafe(ended)) socket.close();
        }),
      );

      const ping = Effect.sync(() => socket.send(PING_FRAME));

      yield* Deferred.await(ready).pipe(
        Effect.andThen(Effect.schedule(ping, Schedule.spaced(PRESENCE_PING_MS))),
        Effect.forkScoped,
      );

      Object.assign(socket, {
        onopen() {
          attempt = 0;
          Deferred.doneUnsafe(ready, Effect.void);
          opened(socket);
        },
        onmessage({ data }: { data: unknown }) {
          const event = decode(String(data));

          if (Option.isSome(event)) onEvent(event.value);
        },
        onclose({ code }: { code: number }) {
          Deferred.doneUnsafe(ended, Effect.succeed(code));
        },
      } satisfies Pick<SocketLike, "onopen" | "onmessage" | "onclose">);

      const code = yield* Deferred.await(ended);

      return disconnected(code);
    });

    const reconnect = Schedule.forever.pipe(
      Schedule.setInputType<boolean>(),
      Schedule.while(({ input }) => input),
      Schedule.addDelay(() => reconnectDelay(attempt++)),
    );

    const stop = Effect.runCallback(connect().pipe(Effect.scoped, Effect.repeat(reconnect)));

    return () => stop();
  }

  const following =
    options.sockets !== true || webSocket === undefined
      ? undefined
      : createFollowing({
          baseUrl: options.baseUrl,
          socket: webSocket,
          attention: options.attention,
          restAfterMs: options.restAfterMs,
          probe,
          streams: { agent: agentStream, chat: chatStream },
        });

  return {
    // Both take a signal, so that a page which waits for them can stop waiting.
    me: (init?: { signal?: AbortSignal }) => request<Me>("/api/me", init),
    /** Janets: creatures hatched with no account, on pages anyone can open. */
    doods: {
      make: (dood: NewDood) => post<MadeDood>("/api/doods", dood),
      get: async (id: string) => (await request<{ dood: Dood }>(`/api/doods/${encodeURIComponent(id)}`)).dood,
      pat: async (id: string, pats: number) =>
        (await post<{ dood: Dood }>(`/api/doods/${encodeURIComponent(id)}/pats`, { pats })).dood,
      /** Refused with the code `treat_given` where they have given it one today. */
      treat: async (id: string) => (await post<{ dood: Dood }>(`/api/doods/${encodeURIComponent(id)}/treat`)).dood,
      claim: async (id: string, key?: string) =>
        (await post<{ dood: Dood }>(`/api/doods/${encodeURIComponent(id)}/claim`, { key })).dood,
      /** It becomes their agent. Answers with the agent's id. */
      wake: async (id: string) =>
        (await post<{ agentId: string }>(`/api/doods/${encodeURIComponent(id)}/agent`)).agentId,
    },
    /** The waiting list, for those who run the deployment. */
    waitlist: {
      list: () => request<{ people: WaitingPerson[]; total: number }>("/api/waitlist"),
      admit: (userId: string) => post<{ ok: true }>(`/api/waitlist/${encodeURIComponent(userId)}`),
    },
    listAgents: (init: { signal?: AbortSignal } = {}) =>
      runRequest(
        requestJson<unknown>("/api/agents", init).pipe(
          Effect.flatMap(decodeList),
          Effect.map((list) => list.agents),
        ),
        init.signal,
      ),
    /**
     * The order the user put each workspace's Janets in by hand, by workspace: their ids from the
     * top down. A workspace that is not in it has its Janets latest-first. It is the user's own,
     * the same on every device, and their other devices hear of a change on the feed.
     */
    agentOrder: async (init?: { signal?: AbortSignal }) =>
      (await request<{ order: DoodOrder }>("/api/agent-order", init)).order,
    /**
     * The models to choose from, suggested ones first. For a workspace, those an agent there
     * can be set to: the deployment's and those of the providers the workspace is signed in to.
     * For none, every model the user could choose somewhere.
     */
    models: async (workspaceId?: string) =>
      (
        await request<{ models: ModelOption[] }>(
          workspaceId === undefined ? "/api/models" : `/api/models?workspaceId=${encodeURIComponent(workspaceId)}`,
        )
      ).models,
    /** The signed-in user's account settings. */
    settings: () => request<UserSettings>("/api/settings"),
    /** The kinds of computer an agent can be given here, and the one new agents get. */
    computerKinds: () => request<ComputerKinds>("/api/computer-kinds"),
    /** Change account settings. Null for either default goes back to the deployment's. */
    updateSettings: (change: { defaultModel?: string | null; defaultComputer?: string | null }) =>
      patch<UserSettings>("/api/settings", change),
    /** Make an agent in a workspace: the user's own, unless a team is named. */
    createAgent: (workspaceId?: string) =>
      runRequest(create(workspaceId).pipe(Effect.map((response) => response.agent))),
    makeAgent: (workspaceId?: string, prime?: boolean) => runRequest(create(workspaceId, prime)),
    /** Move an agent, with everything it has, to another workspace the user is in. */
    moveAgent: (agentId: string, workspaceId: string) =>
      post<{ ok: true }>(`/api/agents/${encodeURIComponent(agentId)}/move`, { workspaceId }),
    /** The user's workspaces, and the invitations waiting for them. */
    workspaces: () => runRequest(requestJson<unknown>("/api/workspaces", {}).pipe(Effect.flatMap(decodeWorkspaces))),
    createWorkspace: (input: CreateWorkspaceRequest) =>
      post<{ workspace: WorkspaceSummary; invited?: InviteResult }>("/api/workspaces", input),
    /** What an invitation is to, by the token in its link or by its id. */
    invitation: (key: string) =>
      runRequest(
        requestJson<unknown>(`/api/invitations/${encodeURIComponent(key)}`, {}).pipe(Effect.flatMap(decodeInvitation)),
      ),
    acceptInvitation: (key: string) =>
      post<{ workspaceId: string }>(`/api/invitations/${encodeURIComponent(key)}/accept`),
    declineInvitation: (invitationId: string) =>
      request<{ ok: true }>(`/api/invitations/${encodeURIComponent(invitationId)}`, {
        method: "DELETE",
      }),

    workspace(workspaceId: string) {
      const base = `/api/workspaces/${encodeURIComponent(workspaceId)}`;

      return {
        update: (change: UpdateWorkspaceRequest) => patch<{ ok: true }>(base, change),
        /**
         * Keep the order the user put the workspace's Janets in, the top one first, or give it
         * up with null. `carried` is an order kept before the server kept them, which stands
         * only where there is none yet. Answers with what is kept now.
         */
        putAgentOrder: async (ids: readonly string[] | null, order: { carried?: boolean } = {}) =>
          (
            await request<{ ids: string[] | null }>(`${base}/agent-order`, {
              method: ids === null ? "DELETE" : "PUT",
              body: ids === null ? undefined : JSON.stringify({ ids, carried: order.carried || undefined }),
            })
          ).ids,
        /** What the workspace has chosen for all its agents. */
        options: () => request<WorkspaceOptions>(`${base}/settings`),
        setOptions: (change: { showBrowser?: boolean }) => patch<{ ok: true }>(`${base}/settings`, change),
        /** Delete the team. It has to be empty of agents. */
        remove: () => request<{ ok: true }>(base, { method: "DELETE" }),
        invitations: async () => (await request<{ invitations: Invitation[] }>(`${base}/invitations`)).invitations,
        invite: (input: InviteRequest) => post<InviteResult>(`${base}/invitations`, input),
        /** Send an invitation again. It gets a new link, and the old one stops working. */
        renewInvitation: (invitationId: string) =>
          post<SentInvitation>(`${base}/invitations/${encodeURIComponent(invitationId)}`),
        withdrawInvitation: (invitationId: string) =>
          request<{ ok: true }>(`${base}/invitations/${encodeURIComponent(invitationId)}`, {
            method: "DELETE",
          }),
        /** The logins the workspace keeps for its Janets to sign in to websites with. No passwords. */
        savedLogins: async () => (await request<SavedLoginsState>(`${base}/passwords`)).logins,
        /** Save a login. Its password goes to where it is kept, and is never sent back. */
        saveLogin: async (input: SaveLoginRequest) =>
          (await post<{ login: SavedLogin }>(`${base}/passwords`, input)).login,
        /** Change a login's name, username or sites, or give it a new password. */
        changeSavedLogin: async (loginId: string, input: ChangeLoginRequest) =>
          (
            await request<{ login: SavedLogin }>(`${base}/passwords/${encodeURIComponent(loginId)}`, {
              method: "PATCH",
              body: JSON.stringify(input),
            })
          ).login,
        removeSavedLogin: (loginId: string) =>
          request<{ ok: true }>(`${base}/passwords/${encodeURIComponent(loginId)}`, {
            method: "DELETE",
          }),
        /** The cards the workspace keeps for its Janets to pay with. No numbers, and no codes. */
        savedCards: async () => (await request<SavedCardsState>(`${base}/cards`)).cards,
        /** Save a card. Its number goes to where it is kept, and is never sent back. */
        saveCard: async (input: SaveCardRequest) => (await post<{ card: SavedCard }>(`${base}/cards`, input)).card,
        removeSavedCard: (cardId: string) =>
          request<{ ok: true }>(`${base}/cards/${encodeURIComponent(cardId)}`, {
            method: "DELETE",
          }),
        /** The model providers there are, and which the workspace is signed in to. */
        modelProviders: async () => (await request<ModelProvidersState>(`${base}/model-providers`)).providers,
        /** Sign the workspace out of a provider. Its agents can no longer run on its models. */
        signOutOfModelProvider: async (providerId: string) =>
          (
            await request<ModelProvidersState>(`${base}/model-providers/${encodeURIComponent(providerId)}`, {
              method: "DELETE",
            })
          ).providers,
        /**
         * Start signing the workspace in to a provider, with a subscription or a key. What
         * comes back says what to show next: a question, a page to open, a code to enter.
         */
        startModelLogin: async (input: StartModelLoginRequest) =>
          (await post<{ login: ModelLogin }>(`${base}/model-logins`, input)).login,
        /**
         * How a sign-in stands. Given the `rev` last seen, it answers when there is something
         * newer, or after `waitMs` with the same.
         */
        modelLogin: async (loginId: string, since?: { rev: number; waitMs: number }) =>
          (
            await request<{ login: ModelLogin }>(
              `${base}/model-logins/${encodeURIComponent(loginId)}${
                since === undefined ? "" : `?rev=${since.rev}&wait=${since.waitMs}`
              }`,
            )
          ).login,
        answerModelLogin: async (loginId: string, input: AnswerModelLoginRequest) =>
          (await post<{ login: ModelLogin }>(`${base}/model-logins/${encodeURIComponent(loginId)}/answer`, input))
            .login,
        cancelModelLogin: async (loginId: string) =>
          (
            await request<{ login: ModelLogin }>(`${base}/model-logins/${encodeURIComponent(loginId)}`, {
              method: "DELETE",
            })
          ).login,
        setRole: (userId: string, role: WorkspaceRole) =>
          patch<{ ok: true }>(`${base}/members/${encodeURIComponent(userId)}`, { role }),
        /** Remove someone from the team. With the user's own id, leave it. */
        removeMember: (userId: string) =>
          request<{ ok: true }>(`${base}/members/${encodeURIComponent(userId)}`, {
            method: "DELETE",
          }),
        /**
         * Join the team's presence: hear where everyone is and when the team changes, and say
         * where this tab is. Reconnects with backoff, saying again where it is each time. Needs
         * a platform with WebSockets that carry the session: a browser, or one given `webSocket`.
         */
        presence(onEvent: (event: PresenceEvent) => void): PresenceLink {
          let where = Option.none<PresenceUpdate>();
          let active = Option.none<Pick<SocketLike, "send">>();

          const close = live(
            workspaceId,
            decodePresence,
            onEvent,
            (socket) => {
              active = Option.some(socket);

              if (Option.isSome(where)) socket.send(JSON.stringify(where.value));
            },
            (code) => {
              active = Option.none();
              onEvent({ type: "presence", here: [] });

              if (code === 4403) onEvent({ type: "changed" });

              return code !== 4401 && code !== 4403;
            },
          );

          return {
            update(next) {
              where = Option.some(next);

              if (Option.isSome(active)) active.value.send(JSON.stringify(next));
            },
            close() {
              active = Option.none();
              close();
            },
          };
        },
      };
    },
    /**
     * Hear what the user's agents are up to as it happens: the latest from each, whether it is
     * at work or waiting on someone, that the user looked at one from somewhere else, and that
     * they put a workspace's Janets in another order somewhere else.
     * `connected` is called each time the socket is up, with `again` after a break: what was
     * said while it was down was said to nobody, so that is when to ask for the list of agents
     * again. Reconnects with backoff. Needs a platform with WebSockets that carry the session:
     * a browser, or one given `webSocket`.
     */
    feed(userId: string, on: { event: (event: FeedEvent) => void; connected: (again: boolean) => void }): Subscription {
      let again = false;

      const close = live(
        personalWorkspaceId(userId),
        decodeFeed,
        (event) => on.event(event),
        () => {
          on.connected(again);
          again = true;
        },
        (code) => code !== 4401,
      );

      return { close };
    },
    /**
     * Delete an agent for good, with its memory, chats, schedules and skills. The machines of
     * its workspace that only it can use are deleted with it unless `keepComputers` is set.
     */
    deleteAgent: (agentId: string, deletion: { keepComputers?: boolean } = {}) =>
      request<{ ok: true }>(`/api/agents/${agentId}${deletion.keepComputers === true ? "?computers=keep" : ""}`, {
        method: "DELETE",
      }),
    /** Register this device for push notifications, with the token its push service issued. */
    registerPush: (token: string, platform: string) => post<{ ok: true }>("/api/push/register", { token, platform }),
    /** Forget a device: by its token, or for a browser by its subscription's address. */
    unregisterPush: (token: string) => post<{ ok: true }>("/api/push/unregister", { token }),
    /** The key a browser subscribes to its push service with. */
    pushKey: () => request<{ key: string }>("/api/push/key"),
    /** Register this browser for notifications, with the subscription its push service gave it. */
    registerBrowser: (subscription: PushSubscriptionJSON) => post<{ ok: true }>("/api/push/register", { subscription }),
    /** Send this browser a notification now. `ok` is whether its push service took it. */
    testPush: (endpoint: string) => post<{ ok: boolean }>("/api/push/test", { endpoint }),
    /** Turn a short recording into text. `type` is the recording's media type. */
    transcribe: async (audio: { type: string; body: BodyInit }) =>
      (
        await request<{ text: string }>("/api/transcribe", {
          method: "POST",
          body: audio.body,
          headers: { "content-type": audio.type },
        })
      ).text,
    listComputers: async () => (await request<{ computers: ComputerSummary[] }>("/api/computers")).computers,
    /** Add a machine to a workspace, for its agents to work on. It is made when first used. */
    addComputer: (input: AddComputerRequest) => post<{ computerId: string; name: string }>("/api/computers", input),
    /** Say who can use a machine of a workspace: every agent of it, or the ones connected to it. */
    setComputerAccess: (computerId: string, access: "open" | "chosen") =>
      patch<{ ok: true }>(`/api/computers/${encodeURIComponent(computerId)}`, { access }),
    /** Remove a computer. A machine of a workspace is deleted, with everything on it. */
    removeComputer: (computerId: string) =>
      request<{ ok: true }>(`/api/computers/${encodeURIComponent(computerId)}`, {
        method: "DELETE",
      }),
    /**
     * Bring a paired computer's daemon up to the one the server serves: `told` when it keeps
     * itself up to date and was told to look, `reinstalled` when it was replaced from here.
     */
    updateComputerDaemon: (computerId: string) =>
      post<{ ok: true; how: "current" | "told" | "reinstalled" }>(
        `/api/computers/${encodeURIComponent(computerId)}/update`,
      ),
    pairingRequest: (code: string) =>
      request<PairingRequest>(`/api/computers/pair/request/${encodeURIComponent(code)}`),
    /** Take the computer behind a code: as the user's own or a team's, for the agents named. */
    confirmPairing: (input: ConfirmPairingRequest) =>
      post<{ computerId: string; name: string }>("/api/computers/pair/confirm", input),
    /** Change whose a computer is: the user's own, or a team of theirs. */
    moveComputer: (computerId: string, workspaceId: string) =>
      patch<{ ok: true }>(`/api/computers/${encodeURIComponent(computerId)}`, { workspaceId }),
    /** Let an agent work on a computer. Resolves with the name the agent knows it by. */
    connectComputer: (computerId: string, agentId: string) =>
      request<{ name: string }>(
        `/api/computers/${encodeURIComponent(computerId)}/agents/${encodeURIComponent(agentId)}`,
        { method: "PUT" },
      ),
    disconnectComputer: (computerId: string, agentId: string) =>
      request<{ ok: true }>(`/api/computers/${encodeURIComponent(computerId)}/agents/${encodeURIComponent(agentId)}`, {
        method: "DELETE",
      }),
    /** What the user's agents are waiting to hear about computers they asked to use. */
    computerRequests: async () => (await request<{ requests: ComputerRequest[] }>("/api/computers/requests")).requests,
    /** Say yes or no to an agent that asked for a computer. */
    answerComputerRequest: (requestId: string, approve: boolean) =>
      post<{ ok: true }>(`/api/computers/requests/${encodeURIComponent(requestId)}`, { approve }),

    agent(agentId: string) {
      const base = `/api/agents/${encodeURIComponent(agentId)}`;

      return {
        state: () => request<AgentState>(base),
        update: (change: AgentPatch) => patch<AgentState>(base, change),
        /** Say that the user is looking at the agent now, which is what its unread dot goes by. */
        seen: () => request<{ seenAt: number }>(`${base}/seen`, { method: "PUT" }),
        /** The agent's main chat, which it is given if it has none yet. */
        mainChat: () => post<ChatSummary>(`${base}/chats/main`),
        updateChat: (chatId: string, change: UpdateChatRequest) =>
          patch<ChatSummary>(`${base}/chats/${chatId}`, change),
        chat: (chatId: string) => request<ChatState>(`${base}/chats/${chatId}`),
        send: (chatId: string, message: SendMessageRequest) =>
          post<SendMessageResponse>(`${base}/chats/${chatId}/messages`, message),
        abort: (chatId: string) => post<{ ok: true }>(`${base}/chats/${chatId}/abort`),
        /** Whether whoever is signed in can call the agent out loud, and in which voice. */
        calls: () => request<CallsState>(`${base}/calls`),
        /** Start a call in a chat: the device's offer goes up, the provider's answer comes back. */
        startCall: async (input: StartCallRequest) => (await post<StartCallResponse>(`${base}/calls`, input)).call,
        /** Tell the server what was said on a call since it was last told. */
        callSaid: (callId: string, lines: CallLine[]) =>
          post<{ ok: true }>(`${base}/calls/${encodeURIComponent(callId)}/lines`, { lines }),
        /**
         * The voice of a call hands something on to the agent. It goes to the main chat, which
         * the answer says, and the agent answers it there with `send`.
         */
        callWork: (callId: string, input: CallWorkRequest) =>
          post<CallWorkResponse>(`${base}/calls/${encodeURIComponent(callId)}/work`, input),
        /** The call is over. Its record turns up in its chat. */
        endCall: (callId: string, lines: CallLine[] = []) =>
          post<{ ok: true }>(`${base}/calls/${encodeURIComponent(callId)}/end`, { lines }),
        /** The commands the agent left running in the background, and those lately over. */
        jobs: async () => (await request<{ jobs: JobSummary[] }>(`${base}/jobs`)).jobs,
        /**
         * What a background command has printed from `from` bytes on, or the end of it when
         * `from` is left out. `next` is where to ask from the next time.
         */
        jobOutput: (jobId: string, from?: number) =>
          request<{ output: string; next: number; status: JobStatus }>(
            `${base}/jobs/${encodeURIComponent(jobId)}/output${from === undefined ? "" : `?from=${from}`}`,
          ),
        /** The address of the picture the agent kept of how a step on a screen or in a browser ended. */
        shotUrl: (shotId: string) => `${options.baseUrl}${base}/shots/${encodeURIComponent(shotId)}`,
        /**
         * How a computer's screen, or the browser on it, looks now, while the agent is using it.
         * Waits a few seconds for a picture newer than number `after`. Nothing is shown of one
         * that no agent is using: `active` is false then.
         */
        view: (computerId: string, what: UseWhat, after: number, signal?: AbortSignal) =>
          request<LiveView>(
            `${base}/use/view?computer=${encodeURIComponent(computerId)}&what=${what}&after=${after}`,
            signal === undefined ? undefined : { signal },
          ),
        /** Pause the agent on a computer's screen or browser, or let it carry on. */
        hold: (computerId: string, what: UseWhat, held: boolean) =>
          post<{ ok: true }>(`${base}/use/hold?computer=${encodeURIComponent(computerId)}&what=${what}`, { held }),
        /** Stop a background command. The agent is told that someone stopped it. */
        stopJob: (jobId: string) => post<{ ok: true }>(`${base}/jobs/${encodeURIComponent(jobId)}/stop`),
        /**
         * Messages of a chat from before `before`, a message id: what a summary or a fresh start
         * moved out of the live transcript.
         */
        earlier: (chatId: string, before: string) =>
          request<ChatHistoryPage>(`${base}/chats/${chatId}/history?before=${encodeURIComponent(before)}`),
        /** Start the chat's context over. Earlier messages stay readable; memory is unaffected. */
        resetChat: (chatId: string) => post<{ ok: true }>(`${base}/chats/${chatId}/reset`),
        /** Search everything said in the agent's chats. */
        search: (query: string) =>
          request<{ hits: HistoryHit[]; complete: boolean; partial: boolean }>(
            `${base}/search?q=${encodeURIComponent(query)}`,
          ),
        schedules: async () => (await request<{ schedules: ScheduleSummary[] }>(`${base}/schedules`)).schedules,
        updateSchedule: (scheduleId: string, change: UpdateScheduleRequest) =>
          patch<ScheduleSummary>(`${base}/schedules/${scheduleId}`, change),
        removeSchedule: (scheduleId: string) =>
          request<{ ok: true }>(`${base}/schedules/${scheduleId}`, { method: "DELETE" }),
        runSchedule: (scheduleId: string) => post<{ ok: true }>(`${base}/schedules/${scheduleId}/run`),
        skills: async () => (await request<{ skills: SkillSummary[] }>(`${base}/skills`)).skills,
        skill: (name: string) => request<SkillDetail>(`${base}/skills/${encodeURIComponent(name)}`),
        setSkillEnabled: (name: string, enabled: boolean) =>
          patch<SkillSummary>(`${base}/skills/${encodeURIComponent(name)}`, { enabled }),
        removeSkill: (name: string) =>
          request<{ ok: true }>(`${base}/skills/${encodeURIComponent(name)}`, { method: "DELETE" }),
        installSkill: (url: string) => post<SkillSummary>(`${base}/skills/install`, { url }),
        connectors: async () => (await request<{ connectors: ConnectorSummary[] }>(`${base}/connectors`)).connectors,
        /** Whether the agent can have Apps, and how; null where it cannot. */
        appsAccess: async () => (await request<{ apps: AppsAccess | null }>(`${base}/connectors/apps`)).apps,
        /** Add a connector. If `authorizationUrl` comes back, send the user there to sign in. */
        addConnector: (input: AddConnectorRequest) => post<ConnectorResult>(`${base}/connectors`, input),
        reconnectConnector: (connectorId: string) => post<ConnectorResult>(`${base}/connectors/${connectorId}/connect`),
        setConnectorEnabled: (connectorId: string, enabled: boolean) =>
          patch<ConnectorSummary>(`${base}/connectors/${connectorId}`, { enabled }),
        removeConnector: (connectorId: string) =>
          request<{ ok: true }>(`${base}/connectors/${connectorId}`, { method: "DELETE" }),
        /** Where a page a connector's server gave for one of its tools is served from. */
        appPageUrl: (pageId: string) => `${options.baseUrl}${base}/apps/${pageId}`,
        /**
         * Use one of a connector's tools for one of its server's pages. `needsConsent` comes
         * back where the tool may change something and the person has not yet said yes.
         */
        appCall: (
          connectorId: string,
          call: { tool: string; arguments: Record<string, unknown>; confirmed?: boolean },
        ) =>
          post<McpAppToolResult | { needsConsent: { tool: string; description: string } }>(
            `${base}/connectors/${connectorId}/app-call`,
            call,
          ),
        /** Read something of a connector's server for one of its pages. */
        appRead: (connectorId: string, uri: string) =>
          post<{ contents: Json[] }>(`${base}/connectors/${connectorId}/app-read`, { uri }),
        /** Say no, for now, to signing in to a connector the agent added. The agent is told. */
        dismissConnector: (connectorId: string) => post<{ ok: true }>(`${base}/connectors/${connectorId}/dismiss`),
        /** The secrets the agent has asked someone to type, and not been answered about. */
        secretRequests: async () => (await request<{ requests: SecretRequest[] }>(`${base}/secrets`)).requests,
        /**
         * Give the secrets the agent asked for. They are saved where it asked and are never
         * part of a chat: the agent is told only that they were saved.
         */
        answerSecretRequest: (
          requestId: string,
          values: Record<string, string>,
          /** For a login: the sites it is to be typed on, where they are more than the one that asked. */
          sites?: string[],
        ) =>
          post<{ ok: true }>(`${base}/secrets/${encodeURIComponent(requestId)}`, {
            values,
            sites,
          }),
        /** Say no to a request for secrets. The agent is told. */
        declineSecretRequest: (requestId: string) =>
          post<{ ok: true }>(`${base}/secrets/${encodeURIComponent(requestId)}/decline`),
        /** The agent's place in Slack, and what is needed to put it there. */
        slack: () => request<SlackState>(`${base}/slack`),
        /** Put the agent in Slack as the app these are the credentials of. */
        connectSlack: (input: ConnectSlackRequest) =>
          request<SlackState>(`${base}/slack`, { method: "PUT", body: JSON.stringify(input) }),
        disconnectSlack: () => request<{ ok: true }>(`${base}/slack`, { method: "DELETE" }),
        /** The agent's approval rules, what a rule can be set for, and what it is waiting on. */
        approvals: () => request<ApprovalsState>(`${base}/approvals`),
        /** Set rules by subject id. `allow` removes a rule. */
        setApprovalRules: (rules: Record<string, ApprovalRule>) =>
          patch<ApprovalsState>(`${base}/approvals/rules`, rules),
        /** Answer something the agent asked to do. */
        answerApproval: (
          requestId: string,
          decision: ApprovalDecision,
          /** What the request wanted typed with a yes: a card's security code. Kept nowhere. */
          typed?: string,
        ) =>
          post<{ ok: true }>(`${base}/approvals/${requestId}`, {
            decision,
            typed,
          }),
        /** What the agent has spent on models so far. */
        usage: () => request<AgentUsage>(`${base}/usage`),
        /** What its creature has been given and has on: its boxes, when the next is due, and its things. */
        creature: () => request<CreatureState>(`${base}/creature`),
        /** Give its creature a treat. There is always one to give. */
        feedCreature: () => post<CreatureState>(`${base}/creature/feed`),
        /** Open one of its creature's boxes. Answers with the id of what was inside. */
        openBox: () => post<{ item: string; creature: CreatureState }>(`${base}/creature/open`),
        /** Dress its creature, in things it has. */
        wear: (outfit: Outfit) =>
          request<CreatureState>(`${base}/creature/outfit`, {
            method: "PUT",
            body: JSON.stringify({ outfit }),
          }),
        library: async () => (await request<LibraryListing>(`${base}/library`)).files,
        /** The files, the deleted ones that can be brought back, and where files are viewed. */
        libraryListing: () => request<LibraryListing>(`${base}/library`),
        /**
         * Where a library file's bytes are served from; needs the same credentials as any call.
         * With `rev`, the content it had at that revision, which never changes.
         */
        libraryFileUrl: (fileId: string, rev?: number) =>
          `${options.baseUrl}${base}/library/${fileId}${rev === undefined ? "" : `?rev=${rev}`}`,
        /**
         * Where the file at `path` is served as what it is, so that an HTML document is a page
         * and the files it links to load. `view` comes with the listing and needs no session.
         */
        libraryViewUrl: (view: string, path: string) =>
          `${options.baseUrl}/d/${agentId}/${view}/${path.split("/").map(encodeURIComponent).join("/")}`,
        /** A file's content as text, as it is now or as it was at `rev`. */
        libraryText: (fileId: string, rev?: number) =>
          runRequest(libraryText(`${base}/library/${fileId}${rev === undefined ? "" : `?rev=${rev}`}`)),
        removeLibraryFile: (fileId: string) => request<{ ok: true }>(`${base}/library/${fileId}`, { method: "DELETE" }),
        /**
         * Put a file in the library. From a chat it goes with the uploads; `dir` names another
         * folder, and "" the top.
         */
        upload: (file: { name: string; type: string; body: BodyInit }, chatId?: string, dir?: string) =>
          request<LibraryFile>(
            `${base}/library?name=${encodeURIComponent(file.name)}${chatId ? `&chat=${chatId}` : ""}${
              dir === undefined ? "" : `&dir=${encodeURIComponent(dir)}`
            }`,
            {
              method: "POST",
              body: file.body,
              headers: { "content-type": file.type || "application/octet-stream" },
            },
          ),
        /** Start a document at `path`. If something is there already it gets the next free name. */
        createLibraryFile: (path: string, content: string) =>
          request<LibraryFile>(`${base}/library?path=${encodeURIComponent(path)}`, {
            method: "POST",
            body: content,
            headers: { "content-type": "application/octet-stream" },
          }),
        /**
         * Give a file new content. With `rev`, fails with the code `conflict` if the file has
         * changed since that revision, and saves nothing.
         */
        writeLibraryFile: (fileId: string, content: BodyInit, rev?: number) =>
          request<LibraryFile>(`${base}/library/${fileId}${rev === undefined ? "" : `?rev=${rev}`}`, {
            method: "PUT",
            body: content,
            headers: { "content-type": "application/octet-stream" },
          }),
        /** Rename a file, or move it to another folder, by giving its whole new path. */
        moveLibraryFile: (fileId: string, path: string) =>
          request<LibraryFile>(`${base}/library/${fileId}`, {
            method: "PATCH",
            body: JSON.stringify({ path }),
          }),
        libraryVersions: async (fileId: string) =>
          (await request<{ versions: LibraryVersion[] }>(`${base}/library/${fileId}/versions`)).versions,
        /** Make an earlier content the current one. */
        revertLibraryFile: (fileId: string, rev: number) =>
          post<LibraryFile>(`${base}/library/${fileId}/revert`, { rev }),
        restoreLibraryFile: (fileId: string) =>
          request<LibraryFile>(`${base}/library/deleted/${fileId}/restore`, { method: "POST" }),
        /** What is pinned to the agent, in the order it is shown. */
        pins: async () => (await request<{ pins: Pin[] }>(`${base}/pins`)).pins,
        /**
         * Pin a file of the library to the agent, by the file's own name or under a title.
         * Answers with all that is then pinned.
         */
        pin: async (fileId: string, title?: string) =>
          (
            await request<{ pins: Pin[] }>(`${base}/pins/${fileId}`, {
              method: "PUT",
              body: title === undefined ? undefined : JSON.stringify({ title }),
            })
          ).pins,
        /** Take a pin off, by the file it is of. The file stays in the library. */
        unpin: async (fileId: string) =>
          (await request<{ pins: Pin[] }>(`${base}/pins/${fileId}`, { method: "DELETE" })).pins,
        /** What of the library is shared as a website, newest first. */
        sites: async () => (await request<{ sites: SiteSummary[] }>(`${base}/sites`)).sites,
        /**
         * Share a page of the library, or a folder with a front page, as a website. One that is
         * shared already answers with the site it is.
         */
        shareSite: async (path: string, title?: string) =>
          (await post<{ site: SiteSummary }>(`${base}/sites`, { path, title })).site,
        /** Change a site's title, or whether anyone with its address can open it. */
        updateSite: async (siteId: string, change: { public?: boolean; title?: string }) =>
          (
            await request<{ site: SiteSummary }>(`${base}/sites/${siteId}`, {
              method: "PATCH",
              body: JSON.stringify(change),
            })
          ).site,
        /** Stop sharing a site. Its files stay in the library. */
        removeSite: (siteId: string) => request<{ ok: true }>(`${base}/sites/${siteId}`, { method: "DELETE" }),
        /** A site's address, for sending to someone. */
        siteUrl: (siteId: string) => `${options.baseUrl}${sitePath(siteId)}`,
        /** Calls `onState` with each new state of the chat, starting from its current one. */
        watchChat(
          chatId: string,
          onState: (state: ChatState) => void,
          onStatus?: (status: StreamStatus) => void,
        ): Subscription {
          return following === undefined
            ? chatStream(agentId, chatId, onState, onStatus)
            : following.watchChat(agentId, chatId, onState, onStatus);
        },
        /** Calls `onEvent` when something about the agent changed and should be refetched. */
        watch: (onEvent: (event: AgentEvent) => void, onStatus?: (status: StreamStatus) => void) =>
          following === undefined
            ? agentStream(agentId, onEvent, onStatus)
            : following.watch(agentId, onEvent, onStatus),
      };
    },
  };
}

export type Client = ReturnType<typeof createClient>;

export type AgentClient = ReturnType<Client["agent"]>;
