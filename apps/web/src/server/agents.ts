import * as Clock from "effect/Clock";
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
  JANET_PRIME_ID,
  LIBRARY_PAGE_PARAM,
  personalWorkspaceId,
  readLimited,
} from "@do-computer/protocol";
import { APP_ORIGIN_HEADER, CALLER_HEADER, encodeCaller, LIBRARY_AGENT_HEADER } from "@do-computer/agent";
import type { ActorStub } from "@do-computer/runtime";
import { getAuth, getSignedIn, getUser, type SessionUser } from "./auth.ts";
import { giveOwnComputers, provideFor } from "./computers.ts";
import { announce } from "./presence.ts";
import { defaultModelFor } from "./settings.ts";
import { shownAs } from "./site-pages.tsx";
import {
  type AgentAccess,
  agentAccess,
  mayConfigureAgent,
  PRIME_ADMIN_REQUIRED,
  Refusal,
  WorkspaceDatabase,
  workspaceRole,
  roleIn,
  workspaceIdsOf,
} from "./teams.ts";
import { creatureRoute } from "./wardrobe.ts";

/** How many agents one workspace can hold: a person's own, or a team's. */
export const MAX_AGENTS_PER_WORKSPACE = 20;

export const json = (value: unknown, status = 200) => Response.json(value, { status });
export const fail = (status: number, error: string, code?: string) => json({ error, code } satisfies ApiError, status);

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
 */
const INTERNAL = ["init", "destroy", "computers", "team", "peers", "slack", "gifts", "reauthorize"];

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
  const workspaceIds = yield* Effect.promise(() => workspaceIdsOf(db, userId));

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

const provision = Effect.fn("Agents.provision")(function* (ownerId: string, workspaceId: string, prime: boolean) {
  const db = yield* WorkspaceDatabase;

  const count = yield* Effect.promise(() =>
    db.get<{ n: number }>("SELECT COUNT(*) AS n FROM dc_agents WHERE workspace_id = ?", workspaceId),
  );

  if (count === undefined) return yield* Effect.die(new Error("Missing workspace agent count"));

  if (count.n >= MAX_AGENTS_PER_WORKSPACE) {
    return yield* new Refusal({
      status: 409,
      message: isPersonalWorkspace(workspaceId)
        ? `An account can have at most ${MAX_AGENTS_PER_WORKSPACE} Janets`
        : `A team can have at most ${MAX_AGENTS_PER_WORKSPACE} Janets`,
    });
  }

  const id = prime ? JANET_PRIME_ID : yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const model = yield* Effect.promise(() => defaultModelFor(ownerId, workspaceId));
  const team = yield* Effect.promise(() => teamName(workspaceId));
  const body = yield* writeInit({ ownerId, team, model }).pipe(Effect.orDie);
  const now = yield* Clock.currentTimeMillis;

  const inserted = yield* Effect.promise(() =>
    db.get<{ id: string }>(
      `INSERT INTO dc_agents (id, owner_id, workspace_id, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (id) DO NOTHING RETURNING id`,
      id,
      ownerId,
      workspaceId,
      now,
    ),
  );

  if (inserted === undefined) return yield* new Refusal({ status: 409, message: "Janet Prime is already set up." });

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
  const role = yield* workspaceRole(user.id, workspaceId);

  if (Option.isNone(role)) return yield* new Refusal({ status: 404, message: "Team not found" });
  const prime = input.prime ?? false;

  if (prime && workspaceId !== HOUSEHOLD_WORKSPACE_ID)
    return yield* new Refusal({ status: 400, message: "Janet Prime belongs in Household." });

  if (prime && !mayConfigureAgent({ id: JANET_PRIME_ID, workspaceId, role: role.value }))
    return yield* new Refusal({ status: 403, message: PRIME_ADMIN_REQUIRED });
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

/**
 * An agent makes another in its own workspace, as someone in it could from the app, within the
 * same limit. `by` is who it was working for: the new agent is made as theirs, where they are
 * still in the workspace, and otherwise as whoever made the first one's. It is given the name
 * and character it was asked to have, so it starts as someone and not as a blank.
 */
export async function createAgentBeside(
  agentId: string,
  input: { name: string; tagline?: string; personality?: string; by?: string },
): Promise<{ id: string; name: string } | { error: string }> {
  const { db } = getPlatform();
  const row = await db.get<AgentRow>(
    "SELECT id, owner_id, workspace_id, created_at FROM dc_agents WHERE id = ?",
    agentId,
  );
  if (row === undefined) return { error: "This Janet is not in a workspace any more." };
  const workspaceId = row.workspace_id ?? personalWorkspaceId(row.owner_id);
  if (workspaceId === HOUSEHOLD_WORKSPACE_ID && isJanetPrimeName(input.name)) {
    return { error: "Janet Prime is reserved for Household." };
  }
  const ownerId =
    input.by !== undefined && (await roleIn(db, input.by, workspaceId)) !== undefined ? input.by : row.owner_id;
  if ((await roleIn(db, ownerId, workspaceId)) === undefined) {
    return { error: "Nobody this Janet works for is in its workspace any more." };
  }
  const made = await makeAgent(ownerId, workspaceId);
  if ("error" in made) {
    return {
      error:
        made.status === 409
          ? `The workspace already has ${MAX_AGENTS_PER_WORKSPACE} Janets, which is the most it can have.`
          : made.error,
    };
  }
  const named = await callAgent(made.agent.id, "/", {
    method: "PATCH",
    headers: agentHeaders(workspaceId),
    body: JSON.stringify({
      name: input.name,
      ...(input.tagline === undefined ? {} : { tagline: input.tagline }),
      ...(input.personality === undefined ? {} : { soul: input.personality }),
    }),
  });
  if (!named.ok) {
    const { error } = (await named.json().catch(() => ({}))) as { error?: string };
    return {
      error: `The Janet was made but could not be given its name: ${error ?? "it did not answer"}. The person can name it in the app.`,
    };
  }
  await announce(workspaceId);
  return { id: made.agent.id, name: input.name };
}

/** A member can chat with Prime and answer a prompt once, but cannot change its settings. */
function memberAction(method: string, route: string[], body: ArrayBuffer): boolean {
  if (route[0] === "library") return true;
  if (method !== "POST") return false;
  if (route[0] === "chats") {
    return (
      (route.length === 2 && route[1] === "main") ||
      (route.length === 3 && ["messages", "abort", "reset"].includes(route[2] ?? ""))
    );
  }
  if (route[0] === "approvals" && route.length === 2) {
    const input: unknown = JSON.parse(new TextDecoder().decode(body));
    return (
      typeof input === "object" &&
      input !== null &&
      "decision" in input &&
      (input.decision === "once" || input.decision === "deny")
    );
  }
  return false;
}

/** Forward a request to one of the user's agents. `path` is what follows the agent id. */
export async function proxyToAgent(
  request: Request,
  user: SessionUser,
  agentId: string,
  path: string,
): Promise<Response> {
  const access = await agentFor(user, agentId);
  if (access === undefined) return fail(404, "Janet not found");
  // The route as the actor will read it, which is after the address has been parsed: `..`, an
  // encoded dot, a backslash or a doubled slash each change what comes first, and judging the
  // path as it was sent would let any of them past.
  const route = new URL(`http://agent/${path}`).pathname.split("/").filter(Boolean);
  // Routes the actor keeps for the gateway itself.
  if (route[0] !== undefined && INTERNAL.includes(route[0])) return fail(404, "Not found");
  const url = new URL(request.url);
  let body: ArrayBuffer | undefined;
  if (request.method !== "GET" && request.method !== "HEAD") {
    // Every user's requests share this process's memory, so a body is read only up to a limit.
    const limit =
      route[0] === "library"
        ? MAX_UPLOAD_BYTES
        : route[0] === "chats" && route[2] === "messages" && route.length === 3
          ? MAX_MESSAGE_BYTES
          : MAX_BODY_BYTES;
    if (declaredTooLarge(request.headers, limit)) return fail(413, "That is too large to send.");
    try {
      // The length the browser gave is passed on so that an upload is held in memory once.
      // What is read is a buffer of its own, so it is handed on as it is and not copied.
      const declared = Number(request.headers.get("content-length") ?? "");
      body = (await readLimited(request.body, limit, declared)).buffer;
    } catch (error) {
      if (error instanceof BodyTooLarge) return fail(413, "That is too large to send.");
      // The client went away mid-upload. Nobody is left to answer; this only keeps it quiet.
      return fail(400, "The request was cut off before it was complete.");
    }
  }
  if (body !== undefined && !mayConfigureAgent(access)) {
    try {
      if (!memberAction(request.method, route, body)) return fail(403, PRIME_ADMIN_REQUIRED);
    } catch (error) {
      if (error instanceof SyntaxError) return fail(400, "Invalid JSON.");
      throw error;
    }
  }
  // Its creature is its own and its workspace's wardrobe's, which is kept here.
  if (route[0] === "creature") return creatureRoute(access, route, request.method, body);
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
    return getPlatform()
      .libraries.get(access.workspaceId)
      .fetch(
        // The path as it was parsed, which is as the library will read it.
        new Request(`http://library/${route.join("/")}${url.search}`, {
          method: request.method,
          headers: { ...headers, [LIBRARY_AGENT_HEADER]: agentId },
          body,
          signal: request.signal,
        }),
      );
  }
  return callAgent(agentId, `/${path}${url.search}`, {
    method: request.method,
    headers,
    body,
    signal: request.signal,
  });
}

/**
 * Serve a library file as a page, to whoever holds an address for it. There is no session here:
 * a page is shown in a frame that is kept apart from the app, and so apart from its cookies, and
 * the address itself carries the permission, which the library checks.
 */
export async function viewLibraryFile(request: Request, agentId: string): Promise<Response> {
  const missing = () => new Response("Not found", { status: 404 });
  // The library is the one of the agent's workspace. An agent the record does not have has none.
  const known = await getPlatform().db.get<{ owner_id: string; workspace_id: string | null }>(
    "SELECT owner_id, workspace_id FROM dc_agents WHERE id = ?",
    agentId,
  );
  if (known === undefined) return missing();
  const { pathname, searchParams } = new URL(request.url);
  const rest = pathname.slice(`/d/${encodeURIComponent(agentId)}/`.length);
  // Asked for as a page whatever it is: the file is had whole, and a page is made of it here.
  const asPage = searchParams.has(LIBRARY_PAGE_PARAM);
  const headers: Record<string, string> = {};
  // `range` and `if-range` are how a player asks for a part of a film or a sound.
  for (const name of asPage ? [] : ["if-none-match", "sec-fetch-dest", "range", "if-range"]) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  const response = await getPlatform()
    .libraries.get(known.workspace_id ?? personalWorkspaceId(known.owner_id))
    .fetch(new Request(`http://library/view/${rest}`, { headers, signal: request.signal }));
  // The library answers in JSON, for the app. This is read by a browser.
  if (response.status === 404) return missing();
  if (!asPage) return response;
  let name = "";
  try {
    name = decodeURIComponent(rest.split("/").filter(Boolean).at(-1) ?? "");
  } catch {
    return missing();
  }
  // Whoever asks is taken to be going there, which is what asking for the page says.
  return shownAs(new Request(request.url, { headers: { "sec-fetch-dest": "document" } }), response, {
    title: name,
    name,
    own: encodeURIComponent(name),
  });
}

export { getAuth };
