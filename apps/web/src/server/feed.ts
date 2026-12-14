import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type AgentActivity, isPersonalWorkspace, personalWorkspaceId } from "@do-computer/protocol";
import { FeedEvent, Presence } from "@do-computer/protocol/requests";
import type { ActorNamespace, AppDatabase } from "@do-computer/runtime";
import { peopleOfAgent } from "./teams.ts";

const writeEvent = Schema.encodeEffect(Schema.fromJsonString(FeedEvent));
const readPresence = Schema.decodeUnknownEffect(Schema.Struct({ here: Schema.Array(Presence) }));

export const notifyPerson = Effect.fn("Feed.notifyPerson")(function* (
  presence: ActorNamespace,
  userId: string,
  event: FeedEvent,
) {
  const body = yield* writeEvent(event).pipe(Effect.orDie);

  yield* Effect.tryPromise(() =>
    presence.get(personalWorkspaceId(userId)).fetch(
      new Request("http://feed/tell", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
    ),
  ).pipe(Effect.ignore);
});

/**
 * Tell a person's open tabs something about their agents. Each person has a feed of their own:
 * the actor at the presence address of their personal workspace, which their tabs hold a socket
 * to. A courtesy, so it never fails what caused it; a tab that misses it asks for the list of
 * agents the next time it connects.
 */
export function tellPerson(presence: ActorNamespace, userId: string, event: FeedEvent): Promise<void> {
  return Effect.runPromise(notifyPerson(presence, userId, event));
}

const typing = Effect.fn("Feed.typing")(function* (
  db: AppDatabase,
  presence: ActorNamespace,
  agentId: string,
  chatId: string,
) {
  const row = yield* Effect.tryPromise(() =>
    db.get<{ workspace_id: string }>(
      "SELECT workspace_id FROM dc_agents WHERE id = ? AND workspace_id IS NOT NULL",
      agentId,
    ),
  );

  const workspace = Option.fromUndefinedOr(row?.workspace_id);

  if (Option.isNone(workspace) || isPersonalWorkspace(workspace.value)) return false;

  const response = yield* Effect.tryPromise(() => presence.get(workspace.value).fetch(new Request("http://presence/")));

  if (!response.ok) return false;
  const { here } = yield* Effect.tryPromise(() => response.json()).pipe(Effect.flatMap(readPresence));

  return here.some((person) => person.agentId === agentId && person.chatId === chatId && person.typing);
});

/**
 * Whether someone is writing a message in one of an agent's chats right now. Only a team's
 * presence says who is typing; in a personal workspace nobody is known to be. Never fails: what
 * cannot be asked is taken as nobody typing.
 */
export function typingIn(db: AppDatabase, presence: ActorNamespace, agentId: string, chatId: string): Promise<boolean> {
  return typing(db, presence, agentId, chatId).pipe(
    Effect.orElseSucceed(() => false),
    Effect.runPromise,
  );
}

const notifyPeople = Effect.fn("Feed.notifyPeople")(function* (
  db: AppDatabase,
  presence: ActorNamespace,
  change: { agentId: string } & AgentActivity,
) {
  const people = yield* Effect.tryPromise(() => peopleOfAgent(db, change.agentId));
  const { agentId, ...activity } = change;
  const event: FeedEvent = { type: "agent", agentId, ...activity };

  yield* Effect.forEach(people, (userId) => notifyPerson(presence, userId, event), {
    concurrency: "unbounded",
    discard: true,
  });
});

/**
 * Tell everyone an agent works for what it is up to now: its owner, or everyone in its team. It
 * runs where the agent does, which is not always where requests are served, so it is handed the
 * database and the feeds instead of finding the platform.
 */
export function tellPeopleOfAgent(
  db: AppDatabase,
  presence: ActorNamespace,
  change: { agentId: string } & AgentActivity,
): Promise<void> {
  return notifyPeople(db, presence, change).pipe(Effect.ignore, Effect.runPromise);
}
