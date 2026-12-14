import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  type AgentList,
  AgentSummary,
  ChatSummary,
  CreateAgentRequest,
  type CreatedAgent,
} from "@do-computer/protocol/requests";
import { getPlatform } from "#platform";
import {
  type ApiError,
  BodyTooLarge,
  declaredTooLarge,
  HOUSEHOLD_HEADER,
  HOUSEHOLD_WORKSPACE_ID,
  isJanetPrimeName,
  isPersonalWorkspace,
  LIBRARY_PAGE_PARAM,
  personalWorkspaceId,
  readLimited,
} from "@do-computer/protocol";
import {
  type AgentDirectory,
  APP_ORIGIN_HEADER,
  CALLER_HEADER,
  encodeCaller,
  LIBRARY_AGENT_HEADER,
} from "@do-computer/agent";
import type { ActorStub } from "@do-computer/runtime";
import { getAuth, getSignedIn, getUser, type SessionUser } from "./auth.ts";
import { giveOwnComputers, provideFor } from "./computers.ts";
import { announce } from "./presence.ts";
import { defaultModelFor } from "./settings.ts";
import { shownAs } from "./site-pages.tsx";
import {
  type AgentAccess,
  agentAccess,
  MAX_AGENTS_PER_WORKSPACE,
  mayConfigureAgent,
  PRIME_ADMIN_REQUIRED,
  Refusal,
  recheckAgent,
  requireAgent,
  requireCreator,
  reserveAgent,
  storedAgent,
  visibleWorkspaceIds,
  WorkspaceDatabase,
  workspaceRole,
} from "./teams.ts";
import { creatureRoute } from "./wardrobe.ts";

/** How many agents one workspace can hold: a person's own, or a team's. */
export { MAX_AGENTS_PER_WORKSPACE };

export const json = (value: unknown, status = 200) => Response.json(value, { status });
export const fail = (status: number, error: string, code?: string) => json({ error, code } satisfies ApiError, status);

export function answerAgent<A>(work: Effect.Effect<A, Refusal, WorkspaceDatabase>): Promise<Response> {
  return work.pipe(
    Effect.provideService(WorkspaceDatabase, getPlatform().db),
    Effect.match({ onFailure: ({ status, message }) => fail(status, message), onSuccess: (value) => json(value) }),
    Effect.runPromise,
  );
}

/**
 * Run `handle` for the signed-in user, or answer 401; and 403 for someone who is signed in and
 * still on the waiting list, so that the app can tell the two apart.
 */
export async function withUser(request: Request, handle: (user: SessionUser) => Promise<Response>): Promise<Response> {
  const user = await getUser(request);
  if (user !== undefined) return handle(user);
  if ((await getSignedIn(request)) !== undefined) {
    return fail(403, "You are on the waiting list. This opens when you are let in.", "waitlisted");
  }
  return fail(401, "Sign in first", "unauthenticated");
}

/** Run `handle` for whoever is signed in, on the waiting list or not; or answer 401. */
export async function withSignedIn(
  request: Request,
  handle: (user: SessionUser) => Promise<Response>,
): Promise<Response> {
  const user = await getSignedIn(request);
  if (user === undefined) return fail(401, "Sign in first", "unauthenticated");
  return handle(user);
}

type AgentRow = { id: string; owner_id: string; workspace_id: string | null; created_at: number };

/** Call an agent's actor. The path is relative to the actor, for example `/chats`. */
export function callAgent(agentId: string, path: string, init?: RequestInit): Promise<Response> {
  return getPlatform()
    .agents.get(agentId)
    .fetch(new Request(`http://agent${path}`, init));
}

/**
 * An agent the user may use: one in their own workspace, or in a team they are in. Decided here,
 * from the session and the app database, never from the client.
 */
export function agentFor(user: SessionUser, agentId: string): Promise<AgentAccess | undefined> {
  return agentAccess(getPlatform().db, user.id, agentId);
}

/** End existing subscriptions, which were admitted under the old membership. */
export async function reauthorize(actor: ActorStub): Promise<void> {
  const response = await actor.fetch(new Request("http://actor/reauthorize", { method: "POST" }));
  if (!response.ok) throw new Error("Could not reset workspace subscriptions: " + response.status);
}

/** The name of the team a workspace is, or null for someone's own. Agents are told this. */
export async function teamName(workspaceId: string): Promise<string | null> {
  if (isPersonalWorkspace(workspaceId)) return null;
  const row = await getPlatform().db.get<{ name: string }>("SELECT name FROM dc_workspaces WHERE id = ?", workspaceId);
  return row?.name ?? null;
}

function agentHeaders(workspaceId: string): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (workspaceId === HOUSEHOLD_WORKSPACE_ID) headers[HOUSEHOLD_HEADER] = "1";
  return headers;
}

/** Tell an agent which team it is in, or that it is one person's. */
export async function tellAgentItsTeam(agentId: string, workspaceId: string, team: string | null): Promise<Response> {
  return callAgent(agentId, "/team", {
    method: "PUT",
    headers: agentHeaders(workspaceId),
    body: JSON.stringify({ team }),
  });
}

/**
 * Actor routes only the gateway may call. `computers` is the agent's record of what is paired to
 * it, which must only ever say what the pairing table says. `peers` is where another agent's
 * messages arrive, which must only ever come from an agent of the same workspace. `slack` is
 * where what was said in Slack arrives, which must only ever be what Slack signed. `gifts` is
 * what its creature is given from outside the app, which must only ever be what was counted here.
 * `executor` is where Janet Prime lends its sign-in to the Executor, which must only ever be to a
 * Janet of the household.
 */
const INTERNAL = ["init", "destroy", "computers", "team", "peers", "slack", "gifts", "reauthorize", "executor"];

/** The largest body forwarded to an agent: a library upload, and everything else. */
const MAX_UPLOAD_BYTES = 26 * 1024 * 1024;
const MAX_BODY_BYTES = 1024 * 1024;
/** A message can carry a few scaled-down pictures with its words. */
const MAX_MESSAGE_BYTES = 3 * 1024 * 1024;

const readAgent = Schema.decodeUnknownEffect(Schema.Struct({ agent: AgentSummary }));

const writeInit = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ownerId: Schema.String,
      model: Schema.String,
      team: Schema.NullOr(Schema.String),
    }),
  ),
);

const readChat = Schema.decodeUnknownEffect(ChatSummary);
const readCreation = Schema.decodeUnknownEffect(Schema.fromJsonString(CreateAgentRequest));

const loadAgent = Effect.fn("Agents.load")(function* (row: AgentRow, seen: ReadonlyMap<string, number>) {
  const response = yield* Effect.promise(() => callAgent(row.id, "/"));

  if (!response.ok) return Option.none<AgentSummary>();
  const { agent } = yield* Effect.promise(() => response.json()).pipe(Effect.flatMap(readAgent));
  const seenAt = seen.get(row.id);
  const summary: AgentSummary = { ...agent, workspaceId: row.workspace_id ?? personalWorkspaceId(row.owner_id) };

  if (seenAt !== undefined) summary.seenAt = seenAt;

  return Option.some(summary);
});

const list = Effect.fn("Agents.list")(function* (userId: string) {
  const db = yield* WorkspaceDatabase;
  const workspaceIds = yield* visibleWorkspaceIds(userId);

  const rows = yield* Effect.promise(() =>
    db.all<AgentRow>(
      `SELECT id, owner_id, workspace_id, created_at FROM dc_agents
      WHERE workspace_id IN (${workspaceIds.map(() => "?").join(", ")}) ORDER BY created_at`,
      ...workspaceIds,
    ),
  );

  const activity = yield* Effect.promise(() =>
    db.all<{ agent_id: string; seen_at: number }>(
      "SELECT agent_id, seen_at FROM dc_agent_seen WHERE user_id = ?",
      userId,
    ),
  );

  const seen = new Map(activity.map((row) => [row.agent_id, row.seen_at]));
  const agents = yield* Effect.forEach(rows, (row) => loadAgent(row, seen), { concurrency: "unbounded" });

  return json({ agents: agents.flatMap(Option.toArray) } satisfies AgentList);
});

export function listAgents(user: SessionUser): Promise<Response> {
  return list(user.id).pipe(Effect.provideService(WorkspaceDatabase, getPlatform().db), Effect.runPromise);
}

const mainChatFor = Effect.fn("Agents.openMainChat")(
  function* (agentId: string, user: SessionUser) {
    const response = yield* Effect.tryPromise(() =>
      callAgent(agentId, "/chats/main", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CALLER_HEADER]: encodeCaller({ id: user.id, name: user.name }),
        },
      }),
    );

    if (!response.ok) return Option.none<ChatSummary>();

    return yield* Effect.tryPromise(() => response.json()).pipe(Effect.flatMap(readChat), Effect.option);
  },
  Effect.orElseSucceed(() => Option.none<ChatSummary>()),
);

const startFailed = () => new Refusal({ status: 502, message: "The Janet could not be started" });

const initialize = Effect.fn("Agents.initialize")(function* (id: string, workspaceId: string, body: string) {
  const response = yield* Effect.tryPromise({
    try: () => callAgent(id, "/init", { method: "POST", headers: agentHeaders(workspaceId), body }),
    catch: startFailed,
  });

  if (!response.ok) return yield* startFailed();

  const { agent } = yield* Effect.tryPromise(() => response.json()).pipe(
    Effect.flatMap(readAgent),
    Effect.mapError(startFailed),
  );

  if (agent.id !== id) return yield* startFailed();

  return agent;
});

const provision = Effect.fn("Agents.provision")(function* (
  ownerId: string,
  workspaceId: string,
  prime: boolean,
  beside: Option.Option<string> = Option.none(),
) {
  const db = yield* WorkspaceDatabase;
  const model = yield* Effect.promise(() => defaultModelFor(ownerId, workspaceId));
  const team = yield* Effect.promise(() => teamName(workspaceId));
  const body = yield* writeInit({ ownerId, team, model }).pipe(Effect.orDie);

  const id = yield* reserveAgent(ownerId, workspaceId, prime, beside);

  const agent = yield* initialize(id, workspaceId, body).pipe(
    Effect.onError(() => Effect.promise(() => db.run("DELETE FROM dc_agents WHERE id = ?", id))),
  );

  yield* Effect.promise(() => provideFor(id, workspaceId, ownerId));
  yield* Effect.promise(() => giveOwnComputers(id, workspaceId, ownerId));
  yield* Effect.promise(() => announce(workspaceId));

  return agent;
});

const create = Effect.fn("Agents.create")(function* (user: SessionUser, request: Request) {
  const invalid = () => new Refusal({ status: 400, message: "Invalid Janet creation options." });
  const text = yield* Effect.tryPromise({ try: () => request.text(), catch: invalid });
  const input = yield* readCreation(text === "" ? "{}" : text).pipe(Effect.mapError(invalid));
  const workspaceId = input.workspaceId ?? personalWorkspaceId(user.id);
  const prime = input.prime ?? false;

  yield* requireCreator(user.id, workspaceId, prime);
  const agent = yield* provision(user.id, workspaceId, prime);
  const chat = yield* mainChatFor(agent.id, user);

  return json({ agent: { ...agent, workspaceId }, chat: Option.getOrUndefined(chat) } satisfies CreatedAgent, 201);
});

export function createAgent(user: SessionUser, request: Request): Promise<Response> {
  return create(user, request).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.provideService(WorkspaceDatabase, getPlatform().db),
    Effect.catch((error) => Effect.succeed(fail(error.status, error.message))),
    Effect.runPromise,
  );
}

export function makeAgent(ownerId: string, workspaceId: string) {
  return provision(ownerId, workspaceId, false).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.provideService(WorkspaceDatabase, getPlatform().db),
    Effect.match({
      onFailure: ({ status, message }) => ({ status, error: message }),
      onSuccess: (agent) => ({ agent }),
    }),
    Effect.runPromise,
  );
}

type CreateBeside = NonNullable<AgentDirectory["create"]>;

const writeIdentity = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      tagline: Schema.OptionFromOptionalKey(Schema.String),
      soul: Schema.OptionFromOptionalKey(Schema.String),
    }),
  ),
);

const readNamingFailure = Schema.decodeUnknownEffect(Schema.Struct({ error: Schema.String }));

const namingFailed = (reason = "it did not answer") =>
  new Refusal({
    status: 502,
    message: `The Janet was made but could not be given its name: ${reason}. The person can name it in the app.`,
  });

const createBeside = Effect.fn("Agents.createBeside")(function* (agentId: string, input: Parameters<CreateBeside>[1]) {
  const found = yield* storedAgent(agentId);

  if (Option.isNone(found))
    return yield* new Refusal({ status: 404, message: "This Janet is not in a workspace any more." });
  const { workspaceId, ownerId: maker } = found.value;

  if (workspaceId === HOUSEHOLD_WORKSPACE_ID && isJanetPrimeName(input.name)) {
    return yield* new Refusal({ status: 403, message: "Janet Prime is reserved for Household." });
  }

  const ownerId =
    input.by !== undefined && input.by !== maker && Option.isSome(yield* workspaceRole(input.by, workspaceId))
      ? input.by
      : maker;

  if (ownerId === maker && Option.isNone(yield* workspaceRole(ownerId, workspaceId))) {
    return yield* new Refusal({ status: 404, message: "Nobody this Janet works for is in its workspace any more." });
  }

  const body = yield* writeIdentity({
    name: input.name,
    tagline: Option.fromUndefinedOr(input.tagline),
    soul: Option.fromUndefinedOr(input.personality),
  }).pipe(Effect.orDie);

  const agent = yield* provision(ownerId, workspaceId, false, Option.some(agentId));

  const named = yield* Effect.tryPromise({
    try: () => callAgent(agent.id, "/", { method: "PATCH", headers: agentHeaders(workspaceId), body }),
    catch: () => namingFailed(),
  });

  if (!named.ok) {
    const reason = yield* Effect.tryPromise(() => named.json()).pipe(
      Effect.flatMap(readNamingFailure),
      Effect.map(({ error }) => error),
      Effect.orElseSucceed(() => "it did not answer"),
    );

    return yield* namingFailed(reason);
  }

  yield* Effect.promise(() => announce(workspaceId));

  return { id: agent.id, name: input.name };
});

/**
 * An agent makes another in its own workspace, as someone in it could from the app, within the
 * same limit. `by` is who it was working for: the new agent is made as theirs, where they are
 * still in the workspace, and otherwise as whoever made the first one's. It is given the name
 * and character it was asked to have, so it starts as someone and not as a blank.
 */
export const createAgentBeside: CreateBeside = (agentId, input) =>
  createBeside(agentId, input).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.provideService(WorkspaceDatabase, getPlatform().db),
    Effect.catch(({ status, message }) =>
      Effect.succeed({
        error:
          status === 409
            ? `The workspace already has ${MAX_AGENTS_PER_WORKSPACE} Janets, which is the most it can have.`
            : message,
      }),
    ),
    Effect.runPromise,
  );

const readDecision = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const temporaryDecision = Schema.is(Schema.Struct({ decision: Schema.Literals(["once", "deny"]) }));

/** A member can chat with Prime and answer a prompt once, but cannot change its settings. */
const memberAction = Effect.fn("Agents.memberAction")(function* (
  method: string,
  route: readonly string[],
  body: ArrayBuffer,
) {
  if (route[0] === "library") return true;
  if (method !== "POST") return false;

  if (route[0] === "chats") {
    return (
      (route.length === 2 && route[1] === "main") ||
      (route.length === 3 && ["messages", "abort", "reset"].includes(route[2] ?? ""))
    );
  }

  if (route[0] !== "approvals" || route.length !== 2) return false;

  const action = yield* readDecision(new TextDecoder().decode(body)).pipe(
    Effect.mapError(() => new Refusal({ status: 400, message: "Invalid JSON." })),
  );

  return temporaryDecision(action);
});

const tooLarge = () => new Refusal({ status: 413, message: "That is too large to send." });

const readUpload = Effect.fn("Agents.readUpload")(function* (request: Request, route: readonly string[]) {
  const limit =
    route[0] === "library"
      ? MAX_UPLOAD_BYTES
      : route[0] === "chats" && route[2] === "messages" && route.length === 3
        ? MAX_MESSAGE_BYTES
        : MAX_BODY_BYTES;

  if (declaredTooLarge(request.headers, limit)) return yield* tooLarge();
  const declared = Number(request.headers.get("content-length") ?? "");

  const bytes = yield* Effect.tryPromise({
    try: () => readLimited(request.body, limit, declared),
    catch: (cause) =>
      cause instanceof BodyTooLarge
        ? tooLarge()
        : new Refusal({ status: 400, message: "The request was cut off before it was complete." }),
  });

  return bytes.buffer;
});

const forward = Effect.fn("Agents.forward")(function* (
  request: Request,
  user: SessionUser,
  agentId: string,
  path: string,
) {
  const initial = yield* requireAgent(user.id, agentId);
  // The route as the actor will read it, which is after the address has been parsed: `..`, an
  // encoded dot, a backslash or a doubled slash each change what comes first, and judging the
  // path as it was sent would let any of them past.
  const route = new URL(`http://agent/${path}`).pathname.split("/").filter(Boolean);

  // Routes the actor keeps for the gateway itself.
  if (route[0] !== undefined && INTERNAL.includes(route[0]))
    return yield* new Refusal({ status: 404, message: "Not found" });

  const url = new URL(request.url);

  const upload =
    request.method === "GET" || request.method === "HEAD"
      ? Option.none<ArrayBuffer>()
      : Option.some(yield* readUpload(request, route));

  const access = Option.isSome(upload) ? yield* recheckAgent(user.id, initial) : initial;

  if (
    Option.isSome(upload) &&
    !mayConfigureAgent(access) &&
    !(yield* memberAction(request.method, route, upload.value))
  ) {
    return yield* new Refusal({ status: 403, message: PRIME_ADMIN_REQUIRED });
  }

  const body = Option.getOrUndefined(upload);

  if (route[0] === "creature") return yield* Effect.promise(() => creatureRoute(access, route, request.method, body));
  // Built from nothing, so that who is asking is only ever what this gateway says.
  const headers: Record<string, string> = {
    ...agentHeaders(access.workspaceId),
    "content-type": request.headers.get("content-type") ?? "application/json",
    [CALLER_HEADER]: encodeCaller({ id: user.id, name: user.name }),
    // Where the app is, for a link the agent hands someone.
    [APP_ORIGIN_HEADER]: getPlatform().config.baseUrl ?? url.origin,
  };
  // So that a file the browser already has is not sent again, and one it wants a part of is
  // sent that part: a film is played, and moved about in, a part at a time.
  for (const name of ["if-none-match", "range", "if-range"]) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  // The library is its workspace's, which answers for itself. It is told which agent the
  // request came through: a file's chat is that agent's.
  if (route[0] === "library") {
    const library = getPlatform().libraries.get(access.workspaceId);

    const forwarded = new Request(`http://library/${route.join("/")}${url.search}`, {
      method: request.method,
      headers: { ...headers, [LIBRARY_AGENT_HEADER]: agentId },
      body,
      signal: request.signal,
    });

    return yield* Effect.promise(() => library.fetch(forwarded));
  }

  return yield* Effect.promise(() =>
    callAgent(agentId, `/${path}${url.search}`, {
      method: request.method,
      headers,
      body,
      signal: request.signal,
    }),
  );
});

export function proxyToAgent(request: Request, user: SessionUser, agentId: string, path: string): Promise<Response> {
  return forward(request, user, agentId, path).pipe(
    Effect.provideService(WorkspaceDatabase, getPlatform().db),
    Effect.catch(({ status, message }) => Effect.succeed(fail(status, message))),
    Effect.runPromise,
  );
}

const libraryView = Effect.fn("Agents.libraryView")(function* (request: Request, agentId: string) {
  const missing = () => new Response("Not found", { status: 404 });
  const known = yield* storedAgent(agentId);

  if (Option.isNone(known)) return missing();
  const { pathname, searchParams } = new URL(request.url);
  const rest = pathname.slice(`/d/${encodeURIComponent(agentId)}/`.length);
  const asPage = searchParams.has(LIBRARY_PAGE_PARAM);

  const name = asPage
    ? Option.liftThrowable(decodeURIComponent)(rest.split("/").findLast(Boolean) ?? "")
    : Option.none<string>();

  if (asPage && Option.isNone(name)) return missing();
  const headers: Record<string, string> = {};

  for (const key of asPage ? [] : ["if-none-match", "sec-fetch-dest", "range", "if-range"]) {
    const value = request.headers.get(key);

    if (value !== null) headers[key] = value;
  }

  const library = getPlatform().libraries.get(known.value.workspaceId);
  const view = new Request(`http://library/view/${rest}`, { headers, signal: request.signal });
  const response = yield* Effect.promise(() => library.fetch(view));

  if (response.status === 404) {
    const body = response.body;

    if (body !== null) yield* Effect.tryPromise(() => body.cancel()).pipe(Effect.ignore);

    return missing();
  }

  if (Option.isNone(name)) return response;
  const page = new Request(request.url, { headers: { "sec-fetch-dest": "document" } });

  return yield* Effect.promise(() =>
    shownAs(page, response, {
      title: name.value,
      name: name.value,
      own: encodeURIComponent(name.value),
    }),
  );
});

/**
 * Serve a library file as a page, to whoever holds an address for it. There is no session here:
 * a page is shown in a frame that is kept apart from the app, and so apart from its cookies, and
 * the address itself carries the permission, which the library checks.
 */
export function viewLibraryFile(request: Request, agentId: string): Promise<Response> {
  return libraryView(request, agentId).pipe(
    Effect.provideService(WorkspaceDatabase, getPlatform().db),
    Effect.runPromise,
  );
}

export { getAuth };
