import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { getPlatform } from "#platform";
import { CALLER_HEADER, encodeCaller } from "@do-computer/agent";
import { HOUSEHOLD_HEADER, HOUSEHOLD_WORKSPACE_ID } from "@do-computer/protocol";
import { accessFor, WorkspaceDatabase } from "./teams.ts";
import { socketUser } from "./auth.ts";

/**
 * Where a browser connects to follow an agent, and to follow the library of the agent's
 * workspace: `/api/agents/<id>/socket` and `/api/agents/<id>/library/socket`.
 */
const SOCKET_PATH = /^\/api\/agents\/([^/]+)\/(socket|library\/socket)$/;

/** The agent a socket request is for and what of it, or undefined when the path is not one. */
export function agentSocket(pathname: string): { agentId: string; library: boolean } | undefined {
  const match = SOCKET_PATH.exec(pathname);

  if (match?.[1] === undefined) return undefined;

  return Option.liftThrowable(decodeURIComponent)(match[1]).pipe(
    Option.filter((id) => id !== "" && !id.includes("/")),
    Option.map((agentId) => ({ agentId, library: match[2] !== "socket" })),
    Option.getOrUndefined,
  );
}

const admit = Effect.fn("Agents.admitSocket")(function* (request: Request, agentId: string) {
  const session = yield* Effect.promise(() => socketUser(request)).pipe(Effect.map(Option.fromUndefinedOr));

  if (Option.isNone(session)) return Option.none();
  const user = session.value;
  const access = yield* accessFor(user.id, agentId);

  if (Option.isNone(access)) return Option.none();
  const { workspaceId } = access.value;
  const headers = new Headers(request.headers);

  if (workspaceId === HOUSEHOLD_WORKSPACE_ID) headers.set(HOUSEHOLD_HEADER, "1");
  else headers.delete(HOUSEHOLD_HEADER);
  headers.set(CALLER_HEADER, encodeCaller({ id: user.id, name: user.name }));

  return Option.some({ request: new Request(request, { headers }), workspaceId });
});

/**
 * Check a request to follow an agent, and resolve with the request to hand on, saying who is
 * asking, and the workspace the agent is in. Undefined when it is not from someone who may use
 * the agent, or carries neither a ticket nor a cookie from the app itself.
 */
export function admitToAgent(
  request: Request,
  agentId: string,
): Promise<{ request: Request; workspaceId: string } | undefined> {
  return admit(request, agentId).pipe(
    Effect.provideService(WorkspaceDatabase, getPlatform().db),
    Effect.map(Option.getOrUndefined),
    Effect.runPromise,
  );
}
