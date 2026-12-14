import { getPlatform } from "#platform";
import { CALLER_HEADER, encodeCaller } from "@do-computer/agent";
import { isPersonalWorkspace } from "@do-computer/protocol";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { socketUser } from "./auth.ts";
import { WorkspaceDatabase, workspaceRole } from "./teams.ts";

/** Where a member's browser connects to say where it is and hear where the others are. */
export const PRESENCE_PATH = "/api/presence/";

/** The team a presence request is for, or undefined when the path is not one. */
export function presenceWorkspace(pathname: string): string | undefined {
  if (!pathname.startsWith(PRESENCE_PATH)) return undefined;
  try {
    const workspaceId = decodeURIComponent(pathname.slice(PRESENCE_PATH.length));
    return workspaceId === "" || workspaceId.includes("/") ? undefined : workspaceId;
  } catch {
    return undefined;
  }
}

const admit = Effect.fn("Presence.admit")(function* (request: Request, workspaceId: string) {
  const user = Option.fromUndefinedOr(yield* Effect.promise(() => socketUser(request)));

  if (Option.isNone(user)) return Option.none<Request>();

  if (Option.isNone(yield* workspaceRole(user.value.id, workspaceId))) return Option.none<Request>();

  const headers = new Headers(request.headers);
  headers.set(CALLER_HEADER, encodeCaller({ id: user.value.id, name: user.value.name }));

  return Option.some(new Request(request, { headers }));
});

/**
 * Check a request to join a team's presence, or a person's own feed, and resolve with the
 * request to hand its actor: the same one, saying who is asking. Undefined when it is not a
 * member's, not the person's own, or carries neither a ticket nor a cookie from the
 * app itself.
 */
export async function admitToPresence(request: Request, workspaceId: string): Promise<Request | undefined> {
  const admitted = admit(request, workspaceId).pipe(Effect.provideService(WorkspaceDatabase, getPlatform().db));

  return Option.getOrUndefined(await Effect.runPromise(admitted));
}

const tell = Effect.fn("Presence.tell")(function* (workspaceId: string, path: string, body: string) {
  yield* Effect.tryPromise(() =>
    getPlatform()
      .presence.get(workspaceId)
      .fetch(
        new Request(`http://presence${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      ),
  ).pipe(Effect.ignore);
});

/**
 * Tell everyone who has a team open that it changed: its people, its agents or its name. A
 * courtesy, so it never fails what caused it; a tab that misses it sees the change on its next visit.
 */
export function announce(workspaceId: string): Promise<void> {
  return isPersonalWorkspace(workspaceId) ? Promise.resolve() : Effect.runPromise(tell(workspaceId, "/changed", "{}"));
}

/** Let go of the open tabs of someone who is no longer in a team. */
export function dismiss(workspaceId: string, userId: string): Promise<void> {
  return Effect.runPromise(tell(workspaceId, "/remove", JSON.stringify({ userId })));
}
