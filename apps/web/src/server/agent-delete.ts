import * as Effect from "effect/Effect";
import { getPlatform } from "#platform";
import { callAgent, fail, json } from "./agents.ts";
import type { SessionUser } from "./auth.ts";
import { deleteMachinesOf, forgetComputersOf, forgetMachines } from "./computers.ts";
import { announce } from "./presence.ts";
import { mayRemoveAgent, recheckAgent, Refusal, requireAgent, WorkspaceDatabase } from "./teams.ts";

const remove = Effect.fn("Agents.delete")(function* (userId: string, agentId: string, keepComputers: boolean) {
  const db = yield* WorkspaceDatabase;
  const access = yield* requireAgent(userId, agentId);
  const denied = () => new Refusal({ status: 403, message: "Only an admin can delete a team's Janet." });

  if (!mayRemoveAgent(access)) return yield* denied();
  const gone = yield* Effect.promise(() => deleteMachinesOf(agentId, keepComputers));

  if (gone instanceof Response) return yield* Effect.fail(gone);

  yield* Effect.promise(() => forgetMachines(gone));
  const current = yield* recheckAgent(userId, access);

  if (!mayRemoveAgent(current)) return yield* denied();

  const response = yield* Effect.promise(() => callAgent(agentId, "/destroy", { method: "POST" }));

  if (!response.ok) return yield* Effect.fail(response);

  yield* Effect.promise(() => forgetComputersOf(agentId));
  yield* Effect.promise(() =>
    db.batch([
      { sql: "DELETE FROM dc_oauth_states WHERE agent_id = ?", params: [agentId] },
      { sql: "DELETE FROM dc_slack_apps WHERE agent_id = ?", params: [agentId] },
      { sql: "DELETE FROM dc_agent_seen WHERE agent_id = ?", params: [agentId] },
      { sql: "DELETE FROM dc_agents WHERE id = ?", params: [agentId] },
    ]),
  );
  yield* Effect.promise(() => announce(access.workspaceId));

  return yield* Effect.void;
});

/**
 * Delete an agent for good: its access to computers, and everything it has stored. The machines
 * that only it could use are deleted too, unless `keepComputers` says to leave them in the
 * workspace. Its files in the workspace's library stay: they are the workspace's. The row that
 * makes it reachable goes last, so a failure leaves something to retry.
 */
export function deleteAgent(user: SessionUser, agentId: string, keepComputers = false): Promise<Response> {
  return remove(user.id, agentId, keepComputers).pipe(
    Effect.provideService(WorkspaceDatabase, getPlatform().db),
    Effect.match({
      onFailure: (error) => (error instanceof Response ? error : fail(error.status, error.message)),
      onSuccess: () => json({ ok: true }),
    }),
    Effect.runPromise,
  );
}
