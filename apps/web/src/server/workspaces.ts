import { AgentSummary, WorkspaceRole } from "@do-computer/protocol/requests";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { letInByInvitation } from "./waitlist.ts";
import { getPlatform } from "#platform";
import type { InvitationPreview, WorkspacesState } from "@do-computer/protocol";
import { moveAgent } from "./agent-move.ts";
import { callAgent, fail, json, MAX_AGENTS_PER_WORKSPACE, reauthorize, tellAgentItsTeam } from "./agents.ts";
import type { SessionUser } from "./auth.ts";
import { removeComputersOfMember, removeComputersOfWorkspace } from "./computers.ts";
import { sendEmail } from "./email.ts";
import { findGithubUser } from "./github.ts";
import { removeModelAccessOf, removeModelSignInsOf } from "./model-access.ts";
import { announce, dismiss } from "./presence.ts";
import {
  changeWorkspace,
  decline,
  dropWorkspace,
  ensureHousehold,
  getOptions,
  invitationFor,
  inviteMembers,
  type InviteDeps,
  listTeams,
  pendingInvitations,
  readCreation,
  readInvite,
  readSettings,
  readUpdate,
  redeem,
  Refusal,
  removeMember,
  renew,
  sendInvitations,
  setOptions,
  setRole,
  startWorkspace,
  waitingFor,
  withdraw,
  WorkspaceDatabase,
} from "./teams.ts";
import { withSavedLogins } from "./passwords-directory.ts";

function answer<A>(work: Effect.Effect<A, Refusal, WorkspaceDatabase | SecureRandom.SecureRandom>, status = 200) {
  return work.pipe(
    Effect.provideService(WorkspaceDatabase, getPlatform().db),
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.match({
      onFailure: (error) => fail(error.status, error.message),
      onSuccess: (value) => json(value ?? { ok: true }, status),
    }),
    Effect.runPromise,
  );
}

function read(request: Request) {
  return Effect.tryPromise<unknown, Refusal>({
    try: () => request.json(),
    catch: () => new Refusal({ status: 400, message: "Invalid workspace request." }),
  });
}

const notify = (workspaceId: string) => Effect.promise(() => announce(workspaceId));

function inviteDeps(request: Request): InviteDeps {
  const { config } = getPlatform();

  return {
    origin: config.baseUrl ?? new URL(request.url).origin,
    github: (login) => findGithubUser(config, login),
    email: (message) => sendEmail(config, message),
  };
}

const readAgent = Schema.decodeUnknownEffect(Schema.Struct({ agent: AgentSummary }));

const invitedAgent = Effect.fn("Workspaces.invitedAgent")(function* (id: string) {
  const response = yield* Effect.tryPromise(() => callAgent(id, "/"));

  if (!response.ok) return [];
  const { agent } = yield* Effect.tryPromise(() => response.json()).pipe(Effect.flatMap(readAgent));

  return [{ id: agent.id, name: agent.name, avatar: agent.avatar, hatched: agent.hatched }];
});

const withAgents = Effect.fn("Workspaces.withAgents")(function* (preview: InvitationPreview) {
  const db = yield* WorkspaceDatabase;

  const rows = yield* Effect.promise(() =>
    db.all<{ id: string }>("SELECT id FROM dc_agents WHERE workspace_id = ? ORDER BY created_at", preview.workspace.id),
  );

  const agents = yield* Effect.forEach(rows, ({ id }) => invitedAgent(id).pipe(Effect.orElseSucceed(() => [])), {
    concurrency: "unbounded",
  });

  return Struct.assign(preview, { agents: agents.flat() }) satisfies InvitationPreview;
});

const workspaceState = Effect.fn("Workspaces.state")(function* (user: SessionUser) {
  const db = yield* WorkspaceDatabase;
  const { config } = getPlatform();

  if (config.ownerKey === undefined) yield* ensureHousehold();
  const invitations = yield* waitingFor(user);
  const entries = yield* listTeams(user);
  const workspaces = yield* Effect.promise(() => withSavedLogins(db, config, entries));

  const previews = yield* Effect.forEach(invitations, withAgents, {
    concurrency: "unbounded",
  });

  return { workspaces, invitations: previews } satisfies WorkspacesState;
});

export function getWorkspaces(user: SessionUser): Promise<Response> {
  return answer(workspaceState(user));
}

const create = Effect.fn("Workspaces.createWithAgents")(function* (user: SessionUser, request: Request) {
  const input = yield* read(request).pipe(Effect.flatMap(readCreation));
  const { id, invitation } = yield* startWorkspace(user, input);

  for (const agentId of input.agentIds?.slice(0, MAX_AGENTS_PER_WORKSPACE) ?? []) {
    yield* Effect.promise(() => moveAgent(user, agentId, id));
  }

  const invited = yield* invitation.pipe(
    Option.filter(({ entries }) => entries.length > 0),
    Option.map((prepared) => sendInvitations(user, id, prepared, inviteDeps(request))),
    Effect.transposeOption,
  );

  const entries = yield* listTeams(user);
  const workspace = entries.find((entry) => entry.id === id);

  if (workspace === undefined) return yield* new Refusal({ status: 404, message: "Team not found" });

  return { workspace, invited: Option.getOrUndefined(invited) };
});

export function postWorkspace(user: SessionUser, request: Request): Promise<Response> {
  return answer(create(user, request), 201);
}

const update = Effect.fn("Workspaces.updateAndNotify")(function* (
  user: SessionUser,
  request: Request,
  workspaceId: string,
) {
  const change = yield* changeWorkspace(user, workspaceId, read(request).pipe(Effect.flatMap(readUpdate)));

  if (change.renamed) {
    const db = yield* WorkspaceDatabase;

    const agents = yield* Effect.promise(() =>
      db.all<{ id: string }>("SELECT id FROM dc_agents WHERE workspace_id = ?", workspaceId),
    );

    for (const agent of agents) {
      yield* Effect.tryPromise(() => tellAgentItsTeam(agent.id, workspaceId, change.name)).pipe(Effect.ignore);
    }
  }

  yield* notify(workspaceId);
});

export function patchWorkspace(user: SessionUser, request: Request, workspaceId: string): Promise<Response> {
  return answer(update(user, request, workspaceId));
}

export function getWorkspaceOptions(user: SessionUser, workspaceId: string): Promise<Response> {
  return answer(getOptions(user, workspaceId));
}

export function patchWorkspaceOptions(user: SessionUser, request: Request, workspaceId: string): Promise<Response> {
  return answer(
    setOptions(user, workspaceId, read(request).pipe(Effect.flatMap(readSettings))).pipe(
      Effect.andThen(notify(workspaceId)),
    ),
  );
}

const remove = Effect.fn("Workspaces.remove")(function* (user: SessionUser, workspaceId: string) {
  yield* dropWorkspace(user, workspaceId);
  yield* Effect.promise(() => removeComputersOfWorkspace(workspaceId));
  const library = getPlatform().libraries.get(workspaceId);

  yield* Effect.tryPromise(() => library.fetch(new Request("http://library/destroy", { method: "POST" }))).pipe(
    Effect.ignore,
  );
  yield* Effect.promise(() => removeModelAccessOf(workspaceId));
  yield* notify(workspaceId);
});

export function removeWorkspace(user: SessionUser, workspaceId: string): Promise<Response> {
  return answer(remove(user, workspaceId));
}

export function getInvitations(user: SessionUser, workspaceId: string): Promise<Response> {
  return answer(pendingInvitations(user, workspaceId).pipe(Effect.map((invitations) => ({ invitations }))));
}

export function postInvitations(user: SessionUser, request: Request, workspaceId: string): Promise<Response> {
  const input = read(request).pipe(Effect.flatMap(readInvite));

  return answer(
    inviteMembers(user, workspaceId, input, inviteDeps(request)).pipe(Effect.tap(notify(workspaceId))),
    201,
  );
}

export function renewInvite(
  user: SessionUser,
  request: Request,
  workspaceId: string,
  invitationId: string,
): Promise<Response> {
  return answer(renew(user, workspaceId, invitationId, inviteDeps(request)));
}

export function withdrawInvite(user: SessionUser, workspaceId: string, invitationId: string): Promise<Response> {
  return answer(withdraw(user, workspaceId, invitationId).pipe(Effect.andThen(notify(workspaceId))));
}

const readRoleChange = Schema.decodeUnknownEffect(Schema.Struct({ role: WorkspaceRole }));

export function patchMember(
  user: SessionUser,
  request: Request,
  workspaceId: string,
  userId: string,
): Promise<Response> {
  return answer(
    read(request).pipe(
      Effect.flatMap(readRoleChange),
      Effect.map((change) => change.role),
      Effect.option,
      Effect.flatMap((role) => setRole(user, workspaceId, userId, role)),
      Effect.andThen(notify(workspaceId)),
    ),
  );
}

const resetSubscriptions = Effect.fn("Workspaces.resetSubscriptions")(function* (workspaceId: string) {
  const db = yield* WorkspaceDatabase;
  const { agents, libraries } = getPlatform();

  const rows = yield* Effect.promise(() =>
    db.all<{ id: string }>("SELECT id FROM dc_agents WHERE workspace_id = ?", workspaceId),
  );

  const subscriptions = [libraries.get(workspaceId), ...rows.map(({ id }) => agents.get(id))];

  yield* Effect.forEach(subscriptions, (actor) => Effect.promise(() => reauthorize(actor)), {
    concurrency: "unbounded",
    discard: true,
  });
});

const revokeAccess = Effect.fn("Workspaces.revokeAccess")(function* (workspaceId: string, userId: string) {
  yield* Effect.all(
    [
      Effect.promise(() => removeComputersOfMember(userId, workspaceId)),
      Effect.promise(() => removeModelSignInsOf(userId, workspaceId)),
      Effect.promise(() => dismiss(workspaceId, userId)),
    ],
    { concurrency: "unbounded", discard: true },
  );

  yield* Effect.promise(() => announce(workspaceId));
});

export function deleteMember(user: SessionUser, workspaceId: string, userId: string): Promise<Response> {
  return answer(
    removeMember(user, workspaceId, userId).pipe(
      Effect.andThen(() => resetSubscriptions(workspaceId).pipe(Effect.ensuring(revokeAccess(workspaceId, userId)))),
    ),
  );
}

const invitationPreview = Effect.fn("Workspaces.invitationPreview")(function* (
  user: SessionUser | undefined,
  key: string,
) {
  const preview = yield* invitationFor(key, Option.fromUndefinedOr(user));

  if (Option.isNone(preview)) {
    return yield* new Refusal({ status: 404, message: "That invitation is no longer good. Ask for a new one." });
  }

  return yield* withAgents(preview.value);
});

export function getInvitation(user: SessionUser | undefined, key: string): Promise<Response> {
  return answer(invitationPreview(user, key));
}

export function acceptInvite(user: SessionUser, key: string): Promise<Response> {
  return answer(
    redeem(user, key).pipe(
      Effect.tap(() => Effect.promise(() => letInByInvitation(user.id))),
      Effect.tap(({ workspaceId }) => notify(workspaceId)),
    ),
  );
}

export function declineInvite(user: SessionUser, invitationId: string): Promise<Response> {
  return answer(decline(user, invitationId));
}
