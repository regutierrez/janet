import { type DoodOrder, personalWorkspaceId, readOrderIds } from "@do-computer/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { getPlatform } from "#platform";
import { answerAgent } from "./agents.ts";
import type { SessionUser } from "./auth.ts";
import { notifyPerson } from "./feed.ts";
import { Refusal, WorkspaceDatabase, workspaceRole } from "./teams.ts";

const OrderRequest = Schema.Struct({ ids: Schema.Array(Schema.String), carried: Schema.optionalKey(Schema.Boolean) });

interface OrderRequest extends Schema.Schema.Type<typeof OrderRequest> {}

const readOrder = Schema.decodeEffect(Schema.fromJsonString(OrderRequest));
const idList = Schema.fromJsonString(Schema.mutable(Schema.Array(Schema.String)));
const readList = Schema.decodeOption(idList);
const writeList = Schema.encodeEffect(idList);

const savedIds = (text: string) =>
  readList(text).pipe(Option.flatMap((ids) => Option.fromUndefinedOr(readOrderIds(ids))));

const missing = () => new Refusal({ status: 404, message: "Workspace not found" });
const malformed = () => new Refusal({ status: 400, message: "An order is a list of the Janets' ids" });

const list = Effect.fn("AgentOrder.list")(function* (userId: string) {
  const db = yield* WorkspaceDatabase;

  const rows = yield* Effect.promise(() =>
    db.all<{ workspace_id: string; agent_ids: string }>(
      `SELECT workspace_id, agent_ids FROM dc_agent_order o WHERE user_id = ?
       AND (workspace_id = ? OR EXISTS (SELECT 1 FROM dc_members WHERE workspace_id = o.workspace_id AND user_id = o.user_id))`,
      userId,
      personalWorkspaceId(userId),
    ),
  );

  const order: Record<string, string[]> = {};

  for (const row of rows) {
    const ids = savedIds(row.agent_ids);

    if (Option.isSome(ids)) order[row.workspace_id] = ids.value;
  }

  return { order: order satisfies DoodOrder };
});

/**
 * The order the user put each of their workspaces' Janets in by hand. A workspace they have left
 * since is not in it, and one they never put in order is not either. An id that is no longer a
 * Janet of its workspace is left for the app to pass over, which it must do anyway for a Janet
 * moved or deleted since.
 */
export function readAgentOrder(user: SessionUser): Promise<Response> {
  return answerAgent(list(user.id));
}

const member = `(? OR EXISTS (SELECT 1 FROM dc_members WHERE workspace_id = ? AND user_id = ?))`;

const membership = (userId: string, workspaceId: string) => [
  Number(workspaceId === personalWorkspaceId(userId)),
  workspaceId,
  userId,
];

const save = Effect.fn("AgentOrder.save")(function* (userId: string, workspaceId: string, request: Request) {
  if (Option.isNone(yield* workspaceRole(userId, workspaceId))) return yield* missing();

  const input: OrderRequest = yield* Effect.tryPromise(() => request.text()).pipe(
    Effect.flatMap(readOrder),
    Effect.mapError(malformed),
  );

  const asked = Option.fromUndefinedOr(readOrderIds(input.ids));

  if (Option.isNone(asked)) return yield* malformed();

  const encoded = yield* writeList(asked.value).pipe(Effect.orDie);
  const now = yield* Clock.currentTimeMillis;
  const db = yield* WorkspaceDatabase;
  const guard = membership(userId, workspaceId);

  const conflict = input.carried
    ? "NOTHING"
    : "UPDATE SET agent_ids = excluded.agent_ids, updated_at = excluded.updated_at";

  const saved = yield* Effect.promise(() =>
    db.get<{ agent_ids: string }>(
      `INSERT INTO dc_agent_order (user_id,workspace_id,agent_ids,updated_at)
       SELECT ?,?,(SELECT json_group_array(value) FROM (
         SELECT j.value FROM json_each(?) j JOIN dc_agents a ON a.id = j.value
         WHERE a.workspace_id = ? OR (a.workspace_id IS NULL AND a.owner_id = ? AND ?)
         ORDER BY j.key
       )),? WHERE ${member}
       ON CONFLICT (user_id,workspace_id) DO ${conflict} RETURNING agent_ids`,
      userId,
      workspaceId,
      encoded,
      workspaceId,
      userId,
      Number(workspaceId === personalWorkspaceId(userId)),
      now,
      ...guard,
    ),
  );

  if (saved === undefined) {
    if (!input.carried) return yield* missing();

    const kept = yield* Effect.promise(() =>
      db.get<{ agent_ids: string }>(
        `SELECT agent_ids FROM dc_agent_order WHERE user_id = ? AND workspace_id = ? AND ${member}`,
        userId,
        workspaceId,
        ...guard,
      ),
    );

    if (kept === undefined) return yield* missing();

    return { ids: Option.getOrElse(savedIds(kept.agent_ids), () => []) };
  }

  const ids = yield* Schema.decodeEffect(idList)(saved.agent_ids).pipe(Effect.orDie);

  yield* notifyPerson(getPlatform().presence, userId, { type: "order", workspaceId, ids });

  return { ids };
});

/**
 * Keep the order the user put a workspace's Janets in: `ids`, the top one first. Only the
 * workspace's own Janets are kept of it, so that what is kept says nothing of anyone else's.
 *
 * With `carried` it is an order this browser kept before the server did, carried up once: it
 * stands only where the user has no order for the workspace yet, so that a second browser
 * carrying its own does not undo the first. Either way the answer is what is kept now.
 */
export function writeAgentOrder(user: SessionUser, workspaceId: string, request: Request): Promise<Response> {
  return answerAgent(save(user.id, workspaceId, request));
}

const reset = Effect.fn("AgentOrder.reset")(function* (userId: string, workspaceId: string) {
  const db = yield* WorkspaceDatabase;

  if (Option.isNone(yield* workspaceRole(userId, workspaceId))) return yield* missing();

  yield* Effect.promise(() =>
    db.run(
      `DELETE FROM dc_agent_order WHERE user_id = ? AND workspace_id = ? AND ${member}`,
      userId,
      workspaceId,
      ...membership(userId, workspaceId),
    ),
  );
  yield* notifyPerson(getPlatform().presence, userId, { type: "order", workspaceId, ids: null });

  return { ids: null };
});

/** Give up the order the user put a workspace's Janets in: they are latest-first again. */
export function forgetAgentOrder(user: SessionUser, workspaceId: string): Promise<Response> {
  return answerAgent(reset(user.id, workspaceId));
}
