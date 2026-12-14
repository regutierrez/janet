import { CreateWorkspaceRequest, InviteRequest, UpdateWorkspaceRequest } from "@do-computer/protocol/requests";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { flow } from "effect/Function";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  canConfigureAgent,
  canManageCredentials,
  HOUSEHOLD_WORKSPACE_ID,
  type Invitation,
  type InvitationPreview,
  type InviteResult,
  isPersonalWorkspace,
  JANET_PRIME_ID,
  type Person,
  personalWorkspaceId,
  type SentInvitation,
  WORKSPACE_COLORS,
  type WorkspaceMember,
  type WorkspaceOptions,
  type WorkspaceRole,
  type WorkspaceSummary,
} from "@do-computer/protocol";
import type { AppDatabase } from "@do-computer/runtime";

/**
 * Teams, their members and their invitations, as rows in the app database. Nothing here knows
 * about requests or the platform, so that who may do what can be tested against a database alone.
 */

const MAX_TEAMS_PER_USER = 20;
export const MAX_AGENTS_PER_WORKSPACE = 20;
const MAX_MEMBERS = 50;
const MAX_PENDING_INVITATIONS = 50;
const MAX_NAME_CHARS = 60;
const MAX_NOTE_CHARS = 500;
/** How many people one request may invite. Each GitHub username is looked up at GitHub. */
const MAX_INVITED_AT_ONCE = 20;
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60_000;

/** Something the caller may not do, or asked for wrongly. Answered with its status and words. */
export class Refusal extends Schema.TaggedError<Refusal>()("Refusal", {
  status: Schema.Int,
  message: Schema.String,
}) {}

export class WorkspaceDatabase extends Context.Service<WorkspaceDatabase, AppDatabase>()(
  "@do-computer/web/WorkspaceDatabase",
) {}

/** The signed-in user, as far as teams need to know them. */
export type Who = {
  id: string;
  email: string;
  name: string;
  image?: string | null | undefined;
  /** Whether the address is known to be theirs. Only then does an invitation to it find them. */
  emailVerified?: boolean | undefined;
};

export type GithubUser = { id: string; login: string; name: string | null };

/** What inviting needs from outside the database. */
export type InviteDeps = {
  /** The app's public address, for the link. */
  origin: string;
  now?: () => number;
  /** Look a GitHub username up. Undefined when there is no such account. */
  github: (login: string) => Promise<GithubUser | undefined>;
  /** Send the invitation by email. Resolves false when no mail is set up or it did not go. */
  email: (message: { to: string; subject: string; text: string }) => Promise<boolean>;
};

const RANK: Record<WorkspaceRole, number> = { member: 1, admin: 2, owner: 3 };
const atLeast = (role: WorkspaceRole, wanted: WorkspaceRole) => RANK[role] >= RANK[wanted];

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const invitationToken = Effect.fn("Workspaces.invitationToken")(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const token = Base64Url.encode(yield* random.randomBytes(32));
  const hash = yield* Effect.promise(() => sha256(token));

  return { token, hash };
});

export const workspaceRole = Effect.fn("Workspaces.role")(function* (userId: string, workspaceId: string) {
  if (isPersonalWorkspace(workspaceId)) {
    return workspaceId === personalWorkspaceId(userId)
      ? Option.some<WorkspaceRole>("owner")
      : Option.none<WorkspaceRole>();
  }

  const db = yield* WorkspaceDatabase;

  const row = yield* Effect.promise(() =>
    db.get<{ role: WorkspaceRole }>(
      "SELECT role FROM dc_members WHERE workspace_id = ? AND user_id = ?",
      workspaceId,
      userId,
    ),
  );

  return Option.fromUndefinedOr(row?.role);
});

function lookup<A>(db: AppDatabase, work: Effect.Effect<Option.Option<A>, never, WorkspaceDatabase>) {
  return work.pipe(Effect.map(Option.getOrUndefined), Effect.provideService(WorkspaceDatabase, db), Effect.runPromise);
}

export function roleIn(db: AppDatabase, userId: string, workspaceId: string) {
  return lookup(db, workspaceRole(userId, workspaceId));
}

export type AgentAccess = {
  id: string;
  /** Who made it. */
  ownerId: string;
  workspaceId: string;
  createdAt: number;
  /** What the user is in the agent's workspace. */
  role: WorkspaceRole;
};

const StoredAgent = Schema.Struct({
  id: Schema.String,
  owner_id: Schema.String,
  workspace_id: Schema.OptionFromNullOr(Schema.String),
  created_at: Schema.Finite,
});

interface StoredAgent extends Schema.Schema.Type<typeof StoredAgent> {}

const readStoredAgent = Schema.decodeUnknownEffect(StoredAgent);

export const storedAgent = Effect.fn("Workspaces.storedAgent")(function* (agentId: string) {
  const db = yield* WorkspaceDatabase;

  const record = yield* Effect.promise(() =>
    db.get("SELECT id, owner_id, workspace_id, created_at FROM dc_agents WHERE id = ?", agentId),
  );

  if (record === undefined) return Option.none<Omit<AgentAccess, "role">>();
  const row: StoredAgent = yield* readStoredAgent(record).pipe(Effect.orDie);

  return Option.some({
    id: row.id,
    ownerId: row.owner_id,
    workspaceId: Option.getOrElse(row.workspace_id, () => personalWorkspaceId(row.owner_id)),
    createdAt: row.created_at,
  });
});

export const accessFor = Effect.fn("Workspaces.agentAccess")(function* (userId: string, agentId: string) {
  const found = yield* storedAgent(agentId);

  if (Option.isNone(found)) return Option.none<AgentAccess>();
  const agent = found.value;
  const membership = yield* workspaceRole(userId, agent.workspaceId);

  return Option.map(membership, (role) => ({ ...agent, role }));
});

export const requireAgent = Effect.fn("Workspaces.requireAgent")(function* (userId: string, agentId: string) {
  const access = yield* accessFor(userId, agentId);

  if (Option.isNone(access)) return yield* new Refusal({ status: 404, message: "Janet not found" });

  return access.value;
});

export const recheckAgent = Effect.fn("Workspaces.recheckAgent")(function* (userId: string, previous: AgentAccess) {
  const access = yield* requireAgent(userId, previous.id);

  if (access.workspaceId !== previous.workspaceId) {
    return yield* new Refusal({ status: 409, message: "This Janet has moved. Try again." });
  }

  return access;
});

export function agentAccess(db: AppDatabase, userId: string, agentId: string) {
  return lookup(db, accessFor(userId, agentId));
}

/** Whether the user may delete the agent or move it elsewhere: its team's admins, or its owner. */
export const mayRemoveAgent = (access: AgentAccess) => access.id !== JANET_PRIME_ID && atLeast(access.role, "admin");

export const mayConfigureAgent = (access: Pick<AgentAccess, "id" | "workspaceId" | "role">) =>
  canConfigureAgent(access.id, { id: access.workspaceId, role: access.role });

export const mayManageCredentials = (workspaceId: string, role: WorkspaceRole) =>
  canManageCredentials({ id: workspaceId, role });

export const PRIME_ADMIN_REQUIRED = "Only a Household admin can set up Janet Prime.";

const checkPrimeWorkspace = (workspaceId: string, prime: boolean) =>
  prime && workspaceId !== HOUSEHOLD_WORKSPACE_ID
    ? Effect.fail(new Refusal({ status: 400, message: "Janet Prime belongs in Household." }))
    : Effect.void;

export const requireCreator = Effect.fn("Workspaces.requireCreator")(function* (
  userId: string,
  workspaceId: string,
  prime: boolean,
) {
  const role = yield* workspaceRole(userId, workspaceId);

  if (Option.isNone(role)) return yield* new Refusal({ status: 404, message: "Team not found" });

  yield* checkPrimeWorkspace(workspaceId, prime);

  if (prime && !mayConfigureAgent({ id: JANET_PRIME_ID, workspaceId, role: role.value })) {
    return yield* new Refusal({ status: 403, message: PRIME_ADMIN_REQUIRED });
  }

  return yield* Effect.void;
});

const agentCount = `(SELECT COUNT(*) FROM dc_agents WHERE workspace_id = destination
                      OR (personal AND workspace_id IS NULL AND owner_id = maker))`;

const destination = `(SELECT ? AS maker, ? AS destination, ? AS personal, ? AS prime)`;

const canReceive = `(personal OR EXISTS (
    SELECT 1 FROM dc_members WHERE workspace_id = destination AND user_id = maker
      AND (NOT prime OR role IN ('owner', 'admin'))
  )) AND ${agentCount} < ?`;

const destinationParams = (userId: string, workspaceId: string, prime: boolean) => [
  userId,
  workspaceId,
  Number(workspaceId === personalWorkspaceId(userId)),
  Number(prime),
  MAX_AGENTS_PER_WORKSPACE,
];

export const reserveAgent = Effect.fn("Workspaces.reserveAgent")(function* (
  ownerId: string,
  workspaceId: string,
  prime: boolean,
  beside: Option.Option<string>,
) {
  const db = yield* WorkspaceDatabase;
  const now = yield* Clock.currentTimeMillis;
  const id = prime ? JANET_PRIME_ID : yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const personal = workspaceId === personalWorkspaceId(ownerId);

  yield* checkPrimeWorkspace(workspaceId, prime);

  const inserted = yield* Effect.promise(() =>
    db.get<{ id: string }>(
      `INSERT INTO dc_agents (id, owner_id, workspace_id, created_at)
       SELECT ?, maker, destination, ?
       FROM ${destination}
       WHERE ${canReceive}
         AND (? IS NULL OR EXISTS (
                SELECT 1 FROM dc_agents WHERE id = ? AND
                  (workspace_id = destination OR (personal AND workspace_id IS NULL AND owner_id = maker))
              ))
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      id,
      now,
      ...destinationParams(ownerId, workspaceId, prime),
      Option.getOrNull(beside),
      Option.getOrNull(beside),
    ),
  );

  if (inserted !== undefined) return inserted.id;

  yield* requireCreator(ownerId, workspaceId, prime);

  if (prime && Option.isSome(yield* storedAgent(id))) {
    return yield* new Refusal({ status: 409, message: "Janet Prime is already set up." });
  }

  if (Option.isSome(beside)) {
    const caller = yield* storedAgent(beside.value);

    if (Option.isNone(caller) || caller.value.workspaceId !== workspaceId) {
      return yield* new Refusal({ status: 404, message: "This Janet is not in that workspace any more." });
    }
  }

  return yield* new Refusal({
    status: 409,
    message: personal
      ? `An account can have at most ${MAX_AGENTS_PER_WORKSPACE} Janets`
      : `A team can have at most ${MAX_AGENTS_PER_WORKSPACE} Janets`,
  });
});

const moveDenied = () => new Refusal({ status: 403, message: "Only an admin can move a team's Janet." });

const full = () =>
  new Refusal({ status: 409, message: `It is full there: at most ${MAX_AGENTS_PER_WORKSPACE} Janets.` });

export const checkMove = Effect.fn("Workspaces.checkMove")(function* (
  userId: string,
  agentId: string,
  requested: Option.Option<string>,
) {
  const access = yield* requireAgent(userId, agentId);

  if (Option.isNone(requested)) return yield* invalid("Say which workspace to move it to.");

  if (!mayRemoveAgent(access)) return yield* moveDenied();

  const target = requested.value;

  if (Option.isNone(yield* workspaceRole(userId, target))) {
    return yield* new Refusal({ status: 404, message: "Team not found" });
  }

  const source = access.workspaceId;

  if (source !== target) {
    const db = yield* WorkspaceDatabase;

    const space = yield* Effect.promise(() =>
      db.get(`SELECT 1 FROM ${destination} WHERE ${canReceive}`, ...destinationParams(userId, target, false)),
    );

    if (space === undefined) return yield* full();
  }

  return { source, target };
});

export const transferAgent = Effect.fn("Workspaces.transferAgent")(function* (
  userId: string,
  agentId: string,
  source: string,
  target: string,
) {
  const db = yield* WorkspaceDatabase;
  const personal = Number(source === personalWorkspaceId(userId));

  const moved = yield* Effect.promise(() =>
    db.get(
      `UPDATE dc_agents SET workspace_id = ?
     WHERE id = ? AND id <> ?
       AND (workspace_id = ? OR (? AND workspace_id IS NULL AND owner_id = ?))
       AND (? OR EXISTS (SELECT 1 FROM dc_members WHERE workspace_id = ? AND user_id = ? AND role IN ('owner', 'admin')))
       AND EXISTS (SELECT 1 FROM ${destination} WHERE ${canReceive})
     RETURNING id`,
      target,
      agentId,
      JANET_PRIME_ID,
      source,
      personal,
      userId,
      personal,
      source,
      userId,
      ...destinationParams(userId, target, false),
    ),
  );

  if (moved !== undefined) return yield* Effect.void;
  const current = yield* storedAgent(agentId);

  if (Option.isNone(current)) return yield* new Refusal({ status: 404, message: "Janet not found" });

  if (current.value.workspaceId === source) yield* checkMove(userId, agentId, Option.some(target));

  return yield* new Refusal({ status: 409, message: "This Janet has moved. Try again." });
});

/** The ids of every workspace the user is in, their own first. */
export const visibleWorkspaceIds = Effect.fn("Workspaces.ids")(function* (userId: string) {
  const db = yield* WorkspaceDatabase;

  const rows = yield* Effect.promise(() =>
    db.all<{ workspace_id: string }>(
      "SELECT workspace_id FROM dc_members WHERE user_id = ? ORDER BY created_at",
      userId,
    ),
  );

  return [personalWorkspaceId(userId), ...rows.map((row) => row.workspace_id)];
});

export function workspaceIdsOf(db: AppDatabase, userId: string) {
  return run(db, visibleWorkspaceIds(userId));
}

/** Everyone who should hear from an agent: its owner, or the members of its team. */
const audience = Effect.fn("Workspaces.audience")(function* (agentId: string) {
  const found = yield* storedAgent(agentId);

  if (Option.isNone(found)) return [];
  const { workspaceId, ownerId } = found.value;

  if (isPersonalWorkspace(workspaceId)) return [ownerId];
  const db = yield* WorkspaceDatabase;

  const members = yield* Effect.promise(() =>
    db.all<{ user_id: string }>("SELECT user_id FROM dc_members WHERE workspace_id = ?", workspaceId),
  );

  return members.map((member) => member.user_id);
});

export function peopleOfAgent(db: AppDatabase, agentId: string) {
  return run(db, audience(agentId));
}

type MemberRow = {
  workspace_id: string;
  user_id: string;
  role: WorkspaceRole;
  created_at: number;
  name: string | null;
  email: string | null;
  image: string | null;
};

const membersOf = Effect.fn("Workspaces.members")(function* (workspaceIds: readonly string[]) {
  const db = yield* WorkspaceDatabase;
  const byWorkspace = new Map<string, WorkspaceMember[]>();

  if (workspaceIds.length === 0) return byWorkspace;

  const rows = yield* Effect.promise(() =>
    db.all<MemberRow>(
      `SELECT m.workspace_id, m.user_id, m.role, m.created_at, u.name, u.email, u.image
       FROM dc_members m LEFT JOIN user u ON u.id = m.user_id
      WHERE m.workspace_id IN (${workspaceIds.map(() => "?").join(", ")})
      ORDER BY m.created_at, m.rowid`,
      ...workspaceIds,
    ),
  );

  for (const row of rows) {
    const list = byWorkspace.get(row.workspace_id) ?? [];
    list.push({
      id: row.user_id,
      name: row.name ?? "Someone",
      email: row.email ?? "",
      image: row.image,
      role: row.role,
      joinedAt: row.created_at,
    });
    byWorkspace.set(row.workspace_id, list);
  }

  return byWorkspace;
});

type WorkspaceRow = {
  id: string;
  name: string;
  color: string;
  created_by: string;
  created_at: number;
};

/** The user's workspaces: their own, then their teams in the order they joined them. */
export const listTeams = Effect.fn("Workspaces.list")(function* (who: Who) {
  const db = yield* WorkspaceDatabase;

  const rows = yield* Effect.promise(() =>
    db.all<WorkspaceRow & { role: WorkspaceRole }>(
      `SELECT w.id, w.name, w.color, w.created_by, w.created_at, m.role
       FROM dc_members m JOIN dc_workspaces w ON w.id = m.workspace_id
      WHERE m.user_id = ? ORDER BY m.created_at`,
      who.id,
    ),
  );

  const members = yield* membersOf(rows.map((row) => row.id));

  return [
    {
      id: personalWorkspaceId(who.id),
      name: "Personal",
      color: WORKSPACE_COLORS[0].id,
      kind: "personal",
      role: "owner",
      members: [
        {
          id: who.id,
          name: who.name,
          email: who.email,
          image: who.image ?? null,
          role: "owner",
          joinedAt: 0,
        },
      ],
      createdAt: 0,
    },
    ...rows.map((row): WorkspaceSummary => ({
      id: row.id,
      name: row.name,
      color: row.color,
      kind: "team",
      role: row.role,
      members: members.get(row.id) ?? [],
      createdAt: row.created_at,
    })),
  ] satisfies WorkspaceSummary[];
});

export function listWorkspaces(db: AppDatabase, who: Who): Promise<WorkspaceSummary[]> {
  return run(db, listTeams(who));
}

function invalid(message: string) {
  return new Refusal({ status: 400, message });
}

const SettingsChange = Schema.Struct({ showBrowser: Schema.optionalKey(Schema.Boolean) });

interface SettingsChange extends Schema.Schema.Type<typeof SettingsChange> {}

function decode<A>(schema: Schema.Decoder<A>, message: string) {
  return flow(
    Schema.decodeUnknownEffect(schema),
    Effect.mapError(() => invalid(message)),
  );
}

export const readCreation = decode(CreateWorkspaceRequest, "Check the team name, color, Janets and invitations.");
export const readUpdate = decode(UpdateWorkspaceRequest, "Check the team name and color.");
export const readSettings = decode(SettingsChange, "Whether the browser is shown is true or false.");
export const readInvite = decode(InviteRequest, "Invite members or admins by email address or GitHub username.");

function cleanName(value: string) {
  const name = value.trim().slice(0, MAX_NAME_CHARS);

  return name === "" ? Effect.fail(invalid("A team needs a name.")) : Effect.succeed(name);
}

function cleanColor(value: string) {
  if (WORKSPACE_COLORS.some((color) => color.id === value)) return Effect.succeed(value);

  return Effect.fail(invalid(`A team's color is one of: ${WORKSPACE_COLORS.map((c) => c.id).join(", ")}.`));
}

const prepareInvitation = Effect.fn("Workspaces.prepareInvitation")(function* (input: InviteRequest) {
  const entries = [...new Set(input.who.map((entry) => entry.trim()).filter(Boolean))];

  if (entries.length > MAX_INVITED_AT_ONCE) {
    return yield* invalid(`Invite at most ${MAX_INVITED_AT_ONCE} people at a time.`);
  }

  const note = Option.fromUndefinedOr(input.note?.trim().slice(0, MAX_NOTE_CHARS)).pipe(
    Option.filter((text) => text !== ""),
  );

  return { entries, note, role: input.role ?? "member" };
});

function run<A>(db: AppDatabase, work: Effect.Effect<A, Refusal, WorkspaceDatabase>) {
  return work.pipe(Effect.provideService(WorkspaceDatabase, db), Effect.runPromise);
}

export const ensureHousehold = Effect.fn("Workspaces.ensureHousehold")(function* () {
  const db = yield* WorkspaceDatabase;

  const owner = yield* Effect.promise(() =>
    db.get<{ id: string }>(
      `SELECT id FROM user WHERE NOT EXISTS (SELECT 1 FROM dc_workspaces WHERE id = ?)
      ORDER BY createdAt, id LIMIT 1`,
      HOUSEHOLD_WORKSPACE_ID,
    ),
  );
  if (owner === undefined) return;
  const now = yield* Clock.currentTimeMillis;
  yield* Effect.promise(() =>
    db.batch([
      {
        sql: `INSERT INTO dc_members (workspace_id, user_id, role, created_at)
            SELECT ?, ?, 'owner', ? WHERE NOT EXISTS (SELECT 1 FROM dc_workspaces WHERE id = ?)`,
        params: [HOUSEHOLD_WORKSPACE_ID, owner.id, now, HOUSEHOLD_WORKSPACE_ID],
      },
      {
        sql: `INSERT INTO dc_workspaces (id, name, color, created_by, created_at)
            VALUES (?, 'Household', 'moss', ?, ?) ON CONFLICT (id) DO NOTHING`,
        params: [HOUSEHOLD_WORKSPACE_ID, owner.id, now],
      },
    ]),
  );
});

export const startWorkspace = Effect.fn("Workspaces.create")(function* (
  who: Who,
  input: CreateWorkspaceRequest,
  time: Effect.Effect<number> = Clock.currentTimeMillis,
) {
  const name = yield* cleanName(input.name);
  const color = yield* cleanColor(input.color ?? WORKSPACE_COLORS[0].id);

  const invitation = yield* Option.fromUndefinedOr(input.invite).pipe(
    Option.map(prepareInvitation),
    Effect.transposeOption,
  );

  const db = yield* WorkspaceDatabase;
  const id = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const now = yield* time;

  const [created] = yield* Effect.promise(() =>
    db.batch([
      {
        sql: `INSERT INTO dc_workspaces (id, name, color, created_by, created_at)
            SELECT ?, ?, ?, ?, ? WHERE
            (SELECT COUNT(*) FROM dc_members WHERE user_id = ? AND workspace_id != ?) < ?`,
        params: [id, name, color, who.id, now, who.id, HOUSEHOLD_WORKSPACE_ID, MAX_TEAMS_PER_USER],
      },
      {
        sql: `INSERT INTO dc_members (workspace_id, user_id, role, created_at)
            SELECT id, created_by, 'owner', created_at FROM dc_workspaces WHERE id = ?`,
        params: [id],
      },
    ]),
  );

  if (created !== 1) {
    return yield* new Refusal({ status: 409, message: `An account can be in at most ${MAX_TEAMS_PER_USER} teams.` });
  }

  return { id, invitation };
});

type TeamChange = Partial<{ name: unknown; color: unknown }>;

export function createWorkspace(db: AppDatabase, who: Who, input: TeamChange, now = Date.now()) {
  return run(
    db,
    readCreation(input).pipe(
      Effect.flatMap((request) => startWorkspace(who, request, Effect.succeed(now))),
      Effect.map(({ id }) => id),
      Effect.provide(SecureRandom.layerWebCrypto),
    ),
  );
}

const requireRole = Effect.fn("Workspaces.requireRole")(function* (
  userId: string,
  workspaceId: string,
  wanted: WorkspaceRole,
) {
  if (isPersonalWorkspace(workspaceId)) return yield* new Refusal({ status: 404, message: "Team not found" });

  const role = yield* workspaceRole(userId, workspaceId);

  if (Option.isNone(role)) return yield* new Refusal({ status: 404, message: "Team not found" });

  if (!atLeast(role.value, wanted)) {
    return yield* new Refusal({
      status: 403,
      message: wanted === "owner" ? "Only the team's owner can do that." : "Only an admin can do that.",
    });
  }

  return role.value;
});

export const changeWorkspace = Effect.fn("Workspaces.update")(function* (
  who: Who,
  workspaceId: string,
  request: Effect.Effect<UpdateWorkspaceRequest, Refusal>,
) {
  yield* requireRole(who.id, workspaceId, "admin");
  const input = yield* request;

  if (input.name !== undefined && workspaceId === HOUSEHOLD_WORKSPACE_ID && input.name !== "Household") {
    return yield* new Refusal({ status: 409, message: "Household cannot be renamed." });
  }

  const name = yield* Option.fromUndefinedOr(input.name).pipe(Option.map(cleanName), Effect.transposeOption);
  const color = yield* Option.fromUndefinedOr(input.color).pipe(Option.map(cleanColor), Effect.transposeOption);
  const db = yield* WorkspaceDatabase;

  const row = yield* Effect.promise(() =>
    db.get<{ name: string }>(
      `UPDATE dc_workspaces SET name = COALESCE(?, name), color = COALESCE(?, color)
     WHERE id = ? RETURNING name`,
      Option.getOrNull(name),
      Option.getOrNull(color),
      workspaceId,
    ),
  );

  if (row === undefined) return yield* new Refusal({ status: 404, message: "Team not found" });

  return { name: row.name, renamed: Option.isSome(name) };
});

export function updateWorkspace(db: AppDatabase, who: Who, workspaceId: string, input: TeamChange) {
  return run(db, changeWorkspace(who, workspaceId, readUpdate(input)).pipe(Effect.map(({ name }) => ({ name }))));
}

/**
 * Whether the browser a workspace's agents use on a computer opens in a window its owner can
 * watch. It does until someone there says otherwise.
 */
const browserVisible = Effect.fn("Workspaces.browserVisible")(function* (workspaceId: string) {
  const db = yield* WorkspaceDatabase;

  const row = yield* Effect.promise(() =>
    db.get<{ show_browser: number }>(
      "SELECT show_browser FROM dc_workspace_settings WHERE workspace_id = ?",
      workspaceId,
    ),
  );

  return row === undefined || row.show_browser !== 0;
});

export function showsBrowser(db: AppDatabase, workspaceId: string) {
  return run(db, browserVisible(workspaceId));
}

const settingsRole = Effect.fn("Workspaces.settingsRole")(function* (who: Who, workspaceId: string) {
  const role = yield* workspaceRole(who.id, workspaceId);

  if (Option.isNone(role)) return yield* new Refusal({ status: 404, message: "Workspace not found" });

  return role.value;
});

export const getOptions = Effect.fn("Workspaces.getOptions")(function* (who: Who, workspaceId: string) {
  const role = yield* settingsRole(who, workspaceId);
  const showBrowser = yield* browserVisible(workspaceId);

  return { showBrowser, canChange: atLeast(role, "admin") } satisfies WorkspaceOptions;
});

export function workspaceOptions(db: AppDatabase, who: Who, workspaceId: string) {
  return run(db, getOptions(who, workspaceId));
}

export const setOptions = Effect.fn("Workspaces.setOptions")(function* (
  who: Who,
  workspaceId: string,
  request: Effect.Effect<SettingsChange, Refusal>,
) {
  const role = yield* settingsRole(who, workspaceId);

  if (!atLeast(role, "admin")) return yield* new Refusal({ status: 403, message: "Only an admin can do that." });
  const { showBrowser } = yield* request;

  if (showBrowser === undefined) return yield* Effect.void;
  const db = yield* WorkspaceDatabase;

  return yield* Effect.promise(() =>
    db.run(
      `INSERT INTO dc_workspace_settings (workspace_id, show_browser) VALUES (?, ?)
       ON CONFLICT (workspace_id) DO UPDATE SET show_browser = excluded.show_browser`,
      workspaceId,
      showBrowser ? 1 : 0,
    ),
  );
});

type OptionsChange = Partial<{ showBrowser: unknown }>;

export function updateWorkspaceOptions(db: AppDatabase, who: Who, workspaceId: string, input: OptionsChange) {
  return run(db, setOptions(who, workspaceId, readSettings(input)));
}

export const dropWorkspace = Effect.fn("Workspaces.delete")(function* (who: Who, workspaceId: string) {
  yield* requireRole(who.id, workspaceId, "owner");

  if (workspaceId === HOUSEHOLD_WORKSPACE_ID) {
    return yield* new Refusal({ status: 409, message: "Household cannot be deleted." });
  }

  const db = yield* WorkspaceDatabase;

  const [removed] = yield* Effect.promise(() =>
    db.batch([
      {
        sql: `DELETE FROM dc_workspaces WHERE id = ? AND NOT EXISTS (SELECT 1 FROM dc_agents WHERE workspace_id = ?)`,
        params: [workspaceId, workspaceId],
      },
      ...["dc_invitations", "dc_members", "dc_workspace_settings", "dc_sites"].map((table) => ({
        sql: `DELETE FROM ${table} WHERE workspace_id = ? AND NOT EXISTS (SELECT 1 FROM dc_workspaces WHERE id = ?)`,
        params: [workspaceId, workspaceId],
      })),
    ]),
  );

  if (removed !== 1) return yield* new Refusal({ status: 409, message: "Move or delete the team's Janets first." });

  return yield* Effect.void;
});

export function deleteWorkspace(db: AppDatabase, who: Who, workspaceId: string) {
  return run(db, dropWorkspace(who, workspaceId));
}

export const setRole = Effect.fn("Workspaces.setRole")(function* (
  who: Who,
  workspaceId: string,
  userId: string,
  input: Option.Option<WorkspaceRole>,
) {
  yield* requireRole(who.id, workspaceId, "owner");

  if (Option.isNone(input)) return yield* new Refusal({ status: 400, message: "A role is owner, admin or member." });
  const role = input.value;

  if (userId === who.id)
    return yield* new Refusal({ status: 409, message: "Hand the team to someone else to change your own role." });

  if (Option.isNone(yield* workspaceRole(userId, workspaceId))) {
    return yield* new Refusal({ status: 404, message: "They are not in this team." });
  }

  const db = yield* WorkspaceDatabase;
  const change = {
    sql: "UPDATE dc_members SET role = ? WHERE workspace_id = ? AND user_id = ?",
    params: [role, workspaceId, userId],
  };

  return yield* Effect.promise(() =>
    db.batch(
      role === "owner"
        ? [
            {
              sql: "UPDATE dc_members SET role = 'admin' WHERE workspace_id = ? AND user_id = ?",
              params: [workspaceId, who.id],
            },
            change,
          ]
        : [change],
    ),
  ).pipe(Effect.asVoid);
});

export const removeMember = Effect.fn("Workspaces.removeMember")(function* (
  who: Who,
  workspaceId: string,
  userId: string,
) {
  const mine = yield* requireRole(who.id, workspaceId, "member");
  const theirs = yield* workspaceRole(userId, workspaceId);

  if (Option.isNone(theirs)) return yield* new Refusal({ status: 404, message: "They are not in this team." });

  if (theirs.value === "owner") {
    return yield* new Refusal({
      status: 409,
      message:
        userId === who.id
          ? "Hand the team to someone else before you leave it."
          : "The team's owner cannot be removed.",
    });
  }

  if (userId !== who.id && !(atLeast(mine, "admin") && RANK[mine] > RANK[theirs.value])) {
    return yield* new Refusal({
      status: 403,
      message: "Only an admin can remove someone, and only the owner an admin.",
    });
  }

  const db = yield* WorkspaceDatabase;

  return yield* Effect.promise(() =>
    db.run("DELETE FROM dc_members WHERE workspace_id = ? AND user_id = ?", workspaceId, userId),
  );
});

type InvitationRow = {
  id: string;
  token_hash: string;
  workspace_id: string;
  email: string | null;
  github_id: string | null;
  github_login: string | null;
  role: "admin" | "member";
  note: string | null;
  invited_by: string;
  created_at: number;
  expires_at: number;
  inviter_name: string | null;
  inviter_image: string | null;
};

const INVITATION_COLUMNS = `i.id, i.token_hash, i.workspace_id, i.email, i.github_id, i.github_login, i.role, i.note,
  i.invited_by, i.created_at, i.expires_at, u.name AS inviter_name, u.image AS inviter_image`;
const INVITATIONS = `SELECT ${INVITATION_COLUMNS} FROM dc_invitations i LEFT JOIN user u ON u.id = i.invited_by`;

const inviter = (row: InvitationRow): Person => ({
  id: row.invited_by,
  name: row.inviter_name ?? "Someone",
  image: row.inviter_image,
});

const invitation = (row: InvitationRow): Invitation => ({
  id: row.id,
  workspaceId: row.workspace_id,
  email: row.email,
  githubLogin: row.github_login,
  role: row.role,
  note: row.note,
  invitedBy: inviter(row),
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

export const pendingInvitations = Effect.fn("Workspaces.listInvitations")(function* (
  who: Who,
  workspaceId: string,
  time: Effect.Effect<number> = Clock.currentTimeMillis,
) {
  yield* requireRole(who.id, workspaceId, "member");
  const db = yield* WorkspaceDatabase;
  const now = yield* time;

  const rows = yield* Effect.promise(() =>
    db.all<InvitationRow>(
      `${INVITATIONS} WHERE i.workspace_id = ? AND i.expires_at >= ? ORDER BY i.created_at`,
      workspaceId,
      now,
    ),
  );

  return rows.map(invitation);
});

export function listInvitations(db: AppDatabase, who: Who, workspaceId: string, now = Date.now()) {
  return run(db, pendingInvitations(who, workspaceId, Effect.succeed(now)));
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** GitHub's own rule: letters, digits and single hyphens, not at either end, up to 39. */
const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;

function invitationText(
  team: string,
  from: string,
  link: string,
  note: string | null,
): { subject: string; text: string } {
  return {
    subject: `${from} invited you to ${team} on Janet`,
    text: [
      `${from} invited you to join ${team} on Janet, where you would share its Janets and their chats.`,
      ...(note === null ? [] : ["", `"${note}"`]),
      "",
      `Join here: ${link}`,
      "",
      "The link works for seven days. If you were not expecting this, you can ignore it.",
    ].join("\n"),
  };
}

const recipient = Effect.fn("Workspaces.recipient")(function* (
  entry: string,
  members: readonly WorkspaceMember[],
  deps: InviteDeps,
) {
  const alreadyIn = "They are already in this team.";

  if (EMAIL.test(entry)) {
    const address = entry.toLowerCase();

    if (members.some((member) => member.email.toLowerCase() === address)) return yield* Effect.fail(alreadyIn);

    return { email: Option.some(address), github: Option.none<GithubUser>() };
  }

  const login = entry.replace(/^@/, "");

  if (!GITHUB_LOGIN.test(login)) return yield* Effect.fail("That is not an email address or a GitHub username.");

  const github = yield* Effect.tryPromise({
    try: () => deps.github(login),
    catch: () => "GitHub could not be asked about that username just now. Try again.",
  });

  if (github === undefined) return yield* Effect.fail("There is no GitHub account with that username.");
  const db = yield* WorkspaceDatabase;

  const linked = yield* Effect.promise(() =>
    db.get<{ userId: string }>("SELECT userId FROM account WHERE providerId = 'github' AND accountId = ?", github.id),
  );

  if (linked !== undefined && members.some((member) => member.id === linked.userId))
    return yield* Effect.fail(alreadyIn);

  return { email: Option.none<string>(), github: Option.some(github) };
});

const deliver = Effect.fn("Workspaces.deliverInvitation")(function* (
  deps: InviteDeps,
  team: string,
  details: Invitation,
  token: string,
) {
  const link = `${deps.origin}/invite/${token}`;
  const { email, invitedBy, note } = details;

  const emailed =
    email === null
      ? false
      : yield* Effect.tryPromise(() =>
          deps.email({ to: email, ...invitationText(team, invitedBy.name, link, note) }),
        ).pipe(Effect.orElseSucceed(() => false));

  return { ...details, link, emailed } satisfies SentInvitation;
});

type PreparedInvitation = Effect.Success<ReturnType<typeof prepareInvitation>>;

const storeInvitation = Effect.fn("Workspaces.storeInvitation")(function* (
  who: Who,
  workspaceId: string,
  target: Effect.Success<ReturnType<typeof recipient>>,
  input: PreparedInvitation,
  now: number,
) {
  const db = yield* WorkspaceDatabase;
  const id = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const { token, hash } = yield* invitationToken();
  const email = Option.getOrNull(target.email);
  const githubId = Option.getOrNull(Option.map(target.github, (user) => user.id));
  const githubLogin = Option.getOrNull(Option.map(target.github, (user) => user.login));
  const note = Option.getOrNull(input.note);
  const expiresAt = now + INVITATION_TTL_MS;

  const [, inserted] = yield* Effect.promise(() =>
    db.batch([
      { sql: "DELETE FROM dc_invitations WHERE expires_at < ?", params: [now] },
      {
        sql: `INSERT INTO dc_invitations
              (id, workspace_id, email, github_id, github_login, role, note, invited_by, token_hash, created_at, expires_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            FROM (SELECT COUNT(*) AS pending FROM dc_invitations
                  WHERE workspace_id = ? AND NOT (email IS ? AND github_id IS ?))
            WHERE pending < ? AND pending + (SELECT COUNT(*) FROM dc_members WHERE workspace_id = ?) < ?
              AND EXISTS (SELECT 1 FROM dc_members WHERE workspace_id = ? AND user_id = ? AND role IN ('admin', 'owner'))`,
        params: [
          id,
          workspaceId,
          email,
          githubId,
          githubLogin,
          input.role,
          note,
          who.id,
          hash,
          now,
          expiresAt,
          workspaceId,
          email,
          githubId,
          MAX_PENDING_INVITATIONS,
          workspaceId,
          MAX_MEMBERS,
          workspaceId,
          who.id,
        ],
      },
      {
        sql: `DELETE FROM dc_invitations WHERE workspace_id = ? AND email IS ? AND github_id IS ? AND id != ?
            AND EXISTS (SELECT 1 FROM dc_invitations WHERE id = ?)`,
        params: [workspaceId, email, githubId, id, id],
      },
    ]),
  );

  if (inserted !== 1) {
    yield* requireRole(who.id, workspaceId, "admin");

    return Option.none<{ details: Invitation; token: string }>();
  }

  const details: Invitation = {
    id,
    workspaceId,
    email,
    githubLogin,
    role: input.role,
    note,
    invitedBy: { id: who.id, name: who.name, image: who.image ?? null },
    createdAt: now,
    expiresAt,
  };

  return Option.some({ details, token });
});

export const sendInvitations = Effect.fn("Workspaces.sendInvitations")(function* (
  who: Who,
  workspaceId: string,
  input: PreparedInvitation,
  deps: InviteDeps,
) {
  const db = yield* WorkspaceDatabase;
  const now = deps.now?.() ?? (yield* Clock.currentTimeMillis);

  const team = yield* Effect.promise(() =>
    db.get<{ name: string }>("SELECT name FROM dc_workspaces WHERE id = ?", workspaceId),
  );

  if (team === undefined) return yield* new Refusal({ status: 404, message: "Team not found" });
  const members = (yield* membersOf([workspaceId])).get(workspaceId) ?? [];
  const result: InviteResult = { invitations: [], problems: [] };

  for (const entry of input.entries) {
    const target = yield* recipient(entry, members, deps).pipe(Effect.result);

    if (Result.isFailure(target)) {
      result.problems.push({ who: entry, error: target.failure });
      continue;
    }

    const stored = yield* storeInvitation(who, workspaceId, target.success, input, now);

    if (Option.isNone(stored)) {
      result.problems.push({ who: entry, error: `A team can have at most ${MAX_MEMBERS} people.` });
      continue;
    }

    result.invitations.push(yield* deliver(deps, team.name, stored.value.details, stored.value.token));
  }

  return result;
});

export const inviteMembers = Effect.fn("Workspaces.invite")(function* (
  who: Who,
  workspaceId: string,
  request: Effect.Effect<InviteRequest, Refusal>,
  deps: InviteDeps,
) {
  yield* requireRole(who.id, workspaceId, "admin");
  const input = yield* request.pipe(Effect.flatMap(prepareInvitation));

  return yield* sendInvitations(who, workspaceId, input, deps);
});

export function invite(db: AppDatabase, who: Who, workspaceId: string, input: InviteRequest, deps: InviteDeps) {
  return run(
    db,
    inviteMembers(who, workspaceId, readInvite(input), deps).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
  );
}

export const renew = Effect.fn("Workspaces.renewInvitation")(function* (
  who: Who,
  workspaceId: string,
  invitationId: string,
  deps: InviteDeps,
) {
  yield* requireRole(who.id, workspaceId, "admin");
  const db = yield* WorkspaceDatabase;
  const now = deps.now?.() ?? (yield* Clock.currentTimeMillis);
  const expiresAt = now + INVITATION_TTL_MS;
  const gone = () => new Refusal({ status: 404, message: "That invitation is gone." });

  const row = yield* Effect.promise(() =>
    db.get<InvitationRow & { team: string }>(
      `SELECT ${INVITATION_COLUMNS}, w.name AS team FROM dc_invitations i
     JOIN dc_workspaces w ON w.id = i.workspace_id LEFT JOIN user u ON u.id = i.invited_by
     WHERE i.id = ? AND i.workspace_id = ?`,
      invitationId,
      workspaceId,
    ),
  );

  if (row === undefined) return yield* gone();
  const { token, hash } = yield* invitationToken();

  const updated = yield* Effect.promise(() =>
    db.get(
      "UPDATE dc_invitations SET token_hash = ?, expires_at = ? WHERE id = ? AND token_hash = ? RETURNING id",
      hash,
      expiresAt,
      row.id,
      row.token_hash,
    ),
  );

  if (updated === undefined) return yield* gone();

  return yield* deliver(deps, row.team, { ...invitation(row), expiresAt }, token);
});

export function renewInvitation(
  db: AppDatabase,
  who: Who,
  workspaceId: string,
  invitationId: string,
  deps: InviteDeps,
) {
  return run(db, renew(who, workspaceId, invitationId, deps).pipe(Effect.provide(SecureRandom.layerWebCrypto)));
}

export const withdraw = Effect.fn("Workspaces.withdrawInvitation")(function* (
  who: Who,
  workspaceId: string,
  invitationId: string,
) {
  yield* requireRole(who.id, workspaceId, "admin");
  const db = yield* WorkspaceDatabase;

  yield* Effect.promise(() =>
    db.run("DELETE FROM dc_invitations WHERE id = ? AND workspace_id = ?", invitationId, workspaceId),
  );
});

export function withdrawInvitation(db: AppDatabase, who: Who, workspaceId: string, invitationId: string) {
  return run(db, withdraw(who, workspaceId, invitationId));
}

/** The user's GitHub account ids, as Better Auth recorded them when they signed in with GitHub. */
const githubIdsOf = Effect.fn("Workspaces.githubIds")(function* (userId: string) {
  const db = yield* WorkspaceDatabase;

  const rows = yield* Effect.promise(() =>
    db.all<{ accountId: string }>("SELECT accountId FROM account WHERE providerId = 'github' AND userId = ?", userId),
  );

  return rows.map((row) => row.accountId);
});

/**
 * Whether an invitation was sent to this user. An email address only counts once it is known to
 * be theirs: anyone can sign up with an address they do not hold.
 */
function addressedTo(row: InvitationRow, who: Who, githubIds: readonly string[]): boolean {
  if (row.github_id !== null) return githubIds.includes(row.github_id);
  return who.emailVerified === true && row.email === who.email.toLowerCase();
}

const findInvitation = Effect.fn("Workspaces.findInvitation")(function* (
  key: string,
  who: Option.Option<Who>,
  now: number,
) {
  const db = yield* WorkspaceDatabase;
  const hash = yield* Effect.promise(() => sha256(key));

  const byToken = yield* Effect.promise(() =>
    db.get<InvitationRow>(`${INVITATIONS} WHERE i.token_hash = ? AND i.expires_at >= ?`, hash, now),
  );

  if (byToken !== undefined || Option.isNone(who)) return Option.fromUndefinedOr(byToken);

  const byId = yield* Effect.promise(() =>
    db.get<InvitationRow>(`${INVITATIONS} WHERE i.id = ? AND i.expires_at >= ?`, key, now),
  );

  if (byId === undefined) return Option.none<InvitationRow>();
  const githubIds = yield* githubIdsOf(who.value.id);

  return addressedTo(byId, who.value, githubIds) ? Option.some(byId) : Option.none<InvitationRow>();
});

const preview = Effect.fn("Workspaces.preview")(function* (row: InvitationRow) {
  const db = yield* WorkspaceDatabase;

  const team = yield* Effect.promise(() =>
    db.get<WorkspaceRow>(
      "SELECT id, name, color, created_by, created_at FROM dc_workspaces WHERE id = ?",
      row.workspace_id,
    ),
  );

  if (team === undefined) return Option.none<InvitationPreview>();
  const members = (yield* membersOf([team.id])).get(team.id) ?? [];

  return Option.some<InvitationPreview>({
    id: row.id,
    workspace: { id: team.id, name: team.name, color: team.color },
    invitedBy: inviter(row),
    note: row.note,
    role: row.role,
    members: members.map(({ id, name, image }) => ({ id, name, image })),
    agents: [],
    expiresAt: row.expires_at,
  });
});

export const invitationFor = Effect.fn("Workspaces.invitationFor")(function* (
  key: string,
  who: Option.Option<Who>,
  time: Effect.Effect<number> = Clock.currentTimeMillis,
) {
  const row = yield* findInvitation(key, who, yield* time);

  if (Option.isNone(row)) return Option.none<InvitationPreview>();

  return yield* preview(row.value);
});

export function previewInvitation(
  db: AppDatabase,
  key: string,
  who: Who | undefined,
  now = Date.now(),
): Promise<InvitationPreview | undefined> {
  return lookup(db, invitationFor(key, Option.fromUndefinedOr(who), Effect.succeed(now)));
}

export const waitingFor = Effect.fn("Workspaces.waitingFor")(function* (
  who: Who,
  time: Effect.Effect<number> = Clock.currentTimeMillis,
) {
  const db = yield* WorkspaceDatabase;
  const now = yield* time;
  const githubIds = yield* githubIdsOf(who.id);

  const rows = yield* Effect.promise(() =>
    db.all<InvitationRow>(
      `${INVITATIONS} WHERE i.expires_at >= ? AND (i.email = ? OR i.github_id IN (${
        githubIds.length === 0 ? "NULL" : githubIds.map(() => "?").join(", ")
      })) ORDER BY i.created_at`,
      now,
      who.email.toLowerCase(),
      ...githubIds,
    ),
  );

  const previews: InvitationPreview[] = [];

  for (const row of rows) {
    if (!addressedTo(row, who, githubIds)) continue;

    if (Option.isSome(yield* workspaceRole(who.id, row.workspace_id))) continue;
    const one = yield* preview(row);

    if (Option.isSome(one)) previews.push(one.value);
  }

  return previews;
});

export function invitationsFor(db: AppDatabase, who: Who, now = Date.now()) {
  return run(db, waitingFor(who, Effect.succeed(now)));
}

export const redeem = Effect.fn("Workspaces.redeemInvitation")(function* (
  who: Who,
  key: string,
  time: Effect.Effect<number> = Clock.currentTimeMillis,
) {
  const now = yield* time;
  const db = yield* WorkspaceDatabase;
  const found = yield* findInvitation(key, Option.some(who), now);
  const expired = () => new Refusal({ status: 404, message: "That invitation is no longer good. Ask for a new one." });

  if (Option.isNone(found)) return yield* expired();
  const row = found.value;
  const claim = [row.id, row.token_hash, now] as const;

  const [, consumed] = yield* Effect.promise(() =>
    db.batch([
      {
        sql: `INSERT INTO dc_members (workspace_id, user_id, role, created_at)
            SELECT workspace_id, ?, role, ? FROM dc_invitations
            WHERE id = ? AND token_hash = ? AND expires_at >= ?
              AND (SELECT COUNT(*) FROM dc_members WHERE workspace_id = ?) < ?
            ON CONFLICT (workspace_id, user_id) DO NOTHING`,
        params: [who.id, now, ...claim, row.workspace_id, MAX_MEMBERS],
      },
      {
        sql: `DELETE FROM dc_invitations WHERE id = ? AND token_hash = ? AND expires_at >= ?
            AND EXISTS (SELECT 1 FROM dc_members WHERE workspace_id = ? AND user_id = ?)`,
        params: [...claim, row.workspace_id, who.id],
      },
    ]),
  );

  if (consumed === 1) return { workspaceId: row.workspace_id };

  const stillValid = yield* Effect.promise(() =>
    db.get("SELECT id FROM dc_invitations WHERE id = ? AND token_hash = ? AND expires_at >= ?", ...claim),
  );

  if (stillValid === undefined) return yield* expired();

  return yield* new Refusal({ status: 409, message: `That team is full: it can have at most ${MAX_MEMBERS} people.` });
});

export function acceptInvitation(db: AppDatabase, who: Who, key: string, now = Date.now()) {
  return run(db, redeem(who, key, Effect.succeed(now)));
}

export const decline = Effect.fn("Workspaces.declineInvitation")(function* (
  who: Who,
  invitationId: string,
  time: Effect.Effect<number> = Clock.currentTimeMillis,
) {
  const db = yield* WorkspaceDatabase;
  const now = yield* time;
  const gone = () => new Refusal({ status: 404, message: "That invitation is gone." });

  const row = yield* Effect.promise(() =>
    db.get<InvitationRow>(`${INVITATIONS} WHERE i.id = ? AND i.expires_at >= ?`, invitationId, now),
  );

  if (row === undefined) return yield* gone();
  const githubIds = yield* githubIdsOf(who.id);

  if (!addressedTo(row, who, githubIds)) return yield* gone();

  const removed = yield* Effect.promise(() =>
    db.get("DELETE FROM dc_invitations WHERE id = ? AND token_hash = ? RETURNING id", row.id, row.token_hash),
  );

  if (removed === undefined) return yield* gone();

  return yield* Effect.void;
});

export function declineInvitation(db: AppDatabase, who: Who, invitationId: string, now = Date.now()) {
  return run(db, decline(who, invitationId, Effect.succeed(now)));
}

/**
 * Whether someone who has no account yet was invited to a team, so that a deployment where
 * sign-up is by invitation lets them in.
 */
const hasInvitation = Effect.fn("Workspaces.hasInvitation")(function* (
  email: Option.Option<string>,
  githubId: Option.Option<string>,
  now: number,
) {
  if (Option.isNone(email) && Option.isNone(githubId)) return false;
  const db = yield* WorkspaceDatabase;

  const row = yield* Effect.promise(() =>
    db.get(
      "SELECT id FROM dc_invitations WHERE (github_id = ? OR email = ?) AND expires_at >= ? LIMIT 1",
      Option.getOrNull(githubId),
      Option.getOrNull(email),
      now,
    ),
  );

  return row !== undefined;
});

export function isInvited(
  db: AppDatabase,
  identity: { email?: string | undefined; githubId?: string | undefined },
  now = Date.now(),
): Promise<boolean> {
  const email = Option.fromUndefinedOr(identity.email?.toLowerCase()).pipe(Option.filter((value) => value !== ""));

  return run(db, hasInvitation(email, Option.fromUndefinedOr(identity.githubId), now));
}
