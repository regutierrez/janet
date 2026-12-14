import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { personalWorkspaceId } from "@do-computer/protocol";
import { getPlatform } from "#platform";
import { answerAgent } from "./agents.ts";
import type { SessionUser } from "./auth.ts";
import { notifyPerson } from "./feed.ts";
import { Refusal, WorkspaceDatabase } from "./teams.ts";

const seen = Effect.fn("Agents.seen")(function* (userId: string, agentId: string) {
  const db = yield* WorkspaceDatabase;
  const now = yield* Clock.currentTimeMillis;

  const row = yield* Effect.promise(() =>
    db.get<{ seen_at: number }>(
      `INSERT INTO dc_agent_seen (user_id,agent_id,seen_at)
       SELECT ?,id,? FROM dc_agents a WHERE id = ? AND (
         workspace_id = ? OR (workspace_id IS NULL AND owner_id = ?)
         OR EXISTS (SELECT 1 FROM dc_members WHERE workspace_id = a.workspace_id AND user_id = ?)
       )
       ON CONFLICT (user_id,agent_id) DO UPDATE SET seen_at = MAX(seen_at,excluded.seen_at)
       RETURNING seen_at`,
      userId,
      now,
      agentId,
      personalWorkspaceId(userId),
      userId,
      userId,
    ),
  );

  if (row === undefined) return yield* new Refusal({ status: 404, message: "Janet not found" });
  const seenAt = row.seen_at;

  yield* notifyPerson(getPlatform().presence, userId, { type: "seen", agentId, seenAt });

  return { seenAt };
});

/**
 * The user is looking at an agent now. What it says from here on is new to them, and what it
 * said before is not. The time is this server's, never the client's, so that it can be compared
 * with when the agent said something. It is kept for each person apart: one member of a team
 * looking at an agent leaves it unread for the others.
 */
export function markAgentSeen(user: SessionUser, agentId: string): Promise<Response> {
  return answerAgent(seen(user.id, agentId));
}
