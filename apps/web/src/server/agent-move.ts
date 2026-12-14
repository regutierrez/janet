import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { getPlatform } from "#platform";
import { isPersonalWorkspace } from "@do-computer/protocol";
import { AgentSummary } from "@do-computer/protocol/requests";
import { callAgent, fail, json, reauthorize, teamName, tellAgentItsTeam } from "./agents.ts";
import type { SessionUser } from "./auth.ts";
import { moveMachinesOf, removeMisfitComputersOf } from "./computers.ts";
import { defaultModelIn, offersModel } from "./models.ts";
import { announce } from "./presence.ts";
import { checkMove, Refusal, storedAgent, transferAgent, WorkspaceDatabase } from "./teams.ts";
import { addToWardrobe } from "./wardrobe.ts";

const modelChoice = Schema.Struct({ model: AgentSummary.fields.model });
const readModel = Schema.decodeUnknownEffect(Schema.Struct({ agent: modelChoice }));
const writeModel = Schema.encodeEffect(Schema.fromJsonString(modelChoice));
const readOutfit = Schema.decodeUnknownEffect(Schema.Struct({ outfit: AgentSummary.fields.outfit }));
const readTarget = Schema.decodeUnknownOption(Schema.String);

/**
 * An agent runs on a model of a provider its workspace is signed in to only while it is there.
 * Moved to a workspace that is not signed in to it, it is set to that workspace's usual model,
 * so that it goes on answering.
 */
const keepRunnable = Effect.fn("Agents.keepRunnable")(function* (agentId: string, workspaceId: string) {
  const response = yield* Effect.tryPromise(() => callAgent(agentId, "/"));

  if (!response.ok) return yield* Effect.void;
  const { agent } = yield* Effect.tryPromise(() => response.json()).pipe(Effect.flatMap(readModel));

  if (yield* Effect.promise(() => offersModel(agent.model, workspaceId))) return yield* Effect.void;
  const model = yield* Effect.promise(() => defaultModelIn(workspaceId));
  const body = yield* writeModel({ model }).pipe(Effect.orDie);

  yield* Effect.tryPromise(() =>
    callAgent(agentId, "/", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body,
    }),
  );

  return yield* Effect.void;
});

/**
 * The wardrobe stays with the workspace an agent leaves, as the library does, and it keeps on
 * what it has on: those things go into the wardrobe where it arrives, as found by it.
 */
const bringWhatItWears = Effect.fn("Agents.bringWhatItWears")(function* (agentId: string, workspaceId: string) {
  const response = yield* Effect.tryPromise(() => callAgent(agentId, "/creature"));

  if (!response.ok) return yield* Effect.void;
  const { outfit } = yield* Effect.tryPromise(() => response.json()).pipe(Effect.flatMap(readOutfit));

  yield* Effect.tryPromise(() => addToWardrobe(workspaceId, Object.values(outfit ?? {}), agentId));

  return yield* Effect.void;
});

const finishMove = Effect.fn("Agents.finishMove")(function* (id: string, source: string, target: string) {
  yield* keepRunnable(id, target).pipe(Effect.ignore);
  yield* Effect.promise(() => moveMachinesOf(id, target));
  yield* Effect.promise(() => removeMisfitComputersOf(id));
  yield* bringWhatItWears(id, target).pipe(Effect.ignore);
  yield* Effect.promise(() => announce(source));
  yield* Effect.promise(() => announce(target));
});

const unreachable = () => new Refusal({ status: 502, message: "The Janet could not be told. Try again." });

const tell = Effect.fn("Agents.tellTeam")(function* (id: string, workspaceId: string) {
  const team = yield* Effect.promise(() => teamName(workspaceId));
  const response = yield* Effect.tryPromise({ try: () => tellAgentItsTeam(id, workspaceId, team), catch: unreachable });

  if (response.status === 409) return yield* Effect.fail(response);

  if (!response.ok) return yield* unreachable();

  return yield* Effect.void;
});

const restoreTeam = Effect.fn("Agents.restoreTeam")(function* (id: string) {
  const current = yield* storedAgent(id);

  if (Option.isSome(current)) yield* tell(id, current.value.workspaceId);
});

const move = Effect.fn("Agents.move")(function* (userId: string, id: string, workspaceId: Option.Option<string>) {
  const { source, target } = yield* checkMove(userId, id, workspaceId);

  if (source === target) return yield* Effect.void;

  yield* tell(id, target);
  yield* transferAgent(userId, id, source, target).pipe(Effect.tapCause(() => restoreTeam(id)));

  const reset = isPersonalWorkspace(source)
    ? Effect.void
    : Effect.promise(() => reauthorize(getPlatform().agents.get(id)));

  yield* reset.pipe(Effect.ensuring(finishMove(id, source, target)));

  return yield* Effect.void;
});

/**
 * Move an agent to another of the user's workspaces, with what is its own: its memory, chats,
 * skills and connectors, and the machines that only it can use. The library it wrote in stays
 * with the workspace it leaves, and where it arrives it has that workspace's. Whoever could
 * delete it where it is can move it, to anywhere they are a member.
 */
export async function moveAgent(user: SessionUser, agentId: string, workspaceId: unknown): Promise<Response> {
  const result = await move(user.id, agentId, readTarget(workspaceId)).pipe(
    Effect.provideService(WorkspaceDatabase, getPlatform().db),
    Effect.result,
    Effect.runPromise,
  );

  if (Result.isSuccess(result)) return json({ ok: true });
  const error = result.failure;

  return error instanceof Response ? error : fail(error.status, error.message);
}
