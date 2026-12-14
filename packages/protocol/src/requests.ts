import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { THINKING_LEVELS } from "./agent.ts";
import { WEAR_SLOTS } from "./wardrobe.ts";

export const CreateAgentRequest = Schema.Struct({
  workspaceId: Schema.optionalKey(Schema.String),
  prime: Schema.optionalKey(Schema.Boolean),
});

export interface CreateAgentRequest extends Schema.Schema.Type<typeof CreateAgentRequest> {}

const writable = Struct.map(Schema.mutableKey);

export const Avatar = Schema.Struct({
  color: Schema.String,
  seed: Schema.optionalKey(Schema.String),
}).mapFields(writable);

export interface Avatar extends Schema.Schema.Type<typeof Avatar> {}

export const AgentIdentity = Schema.Struct({
  name: Schema.NullOr(Schema.String),
  avatar: Schema.NullOr(Avatar),
  tagline: Schema.NullOr(Schema.String),
}).mapFields(writable);

export interface AgentIdentity extends Schema.Schema.Type<typeof AgentIdentity> {}

export const AgentLatest = Schema.Struct({
  kind: Schema.Literals(["said", "reply", "scheduled", "asked", "agent", "slack"]),
  at: Schema.Finite,
  text: Schema.String,
  by: Schema.optionalKey(Schema.String),
  from: Schema.optionalKey(Schema.String),
  chatId: Schema.optionalKey(Schema.String),
}).mapFields(writable);

export interface AgentLatest extends Schema.Schema.Type<typeof AgentLatest> {}

export const AgentActivity = Schema.Struct({
  latest: Schema.optionalKey(AgentLatest),
  working: Schema.Boolean,
  asking: Schema.Boolean,
}).mapFields(writable);

export interface AgentActivity extends Schema.Schema.Type<typeof AgentActivity> {}

export const AgentSummary = Schema.Struct({
  ...AgentIdentity.fields,
  id: Schema.String,
  createdAt: Schema.Finite,
  model: Schema.String,
  thinking: Schema.Literals(THINKING_LEVELS),
  hatched: Schema.Boolean,
  outfit: Schema.optionalKey(
    Schema.Record(Schema.Literals(WEAR_SLOTS), Schema.optionalKey(Schema.mutableKey(Schema.String))),
  ),
  workspaceId: Schema.optionalKey(Schema.String),
  latest: Schema.optionalKey(AgentLatest),
  working: Schema.optionalKey(Schema.Boolean),
  asking: Schema.optionalKey(Schema.Boolean),
  seenAt: Schema.optionalKey(Schema.Finite),
}).mapFields(writable);

export interface AgentSummary extends Schema.Schema.Type<typeof AgentSummary> {}

export const SlackPlace = Schema.Struct({
  channel: Schema.NullOr(Schema.String),
  direct: Schema.Boolean,
  url: Schema.NullOr(Schema.String),
}).mapFields(writable);

export interface SlackPlace extends Schema.Schema.Type<typeof SlackPlace> {}

export const ChatSummary = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  kind: Schema.Literals(["chat", "schedule", "subagent", "agent", "slack"]),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  archived: Schema.Boolean,
  main: Schema.optionalKey(Schema.Boolean),
  createdBy: Schema.optionalKey(Schema.String),
  parentId: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Literals(["working", "waiting", "done", "stopped", "failed"])),
  peer: Schema.optionalKey(
    Schema.Struct({ agentId: Schema.String, name: Schema.String, chatId: Schema.String }).mapFields(writable),
  ),
  slack: Schema.optionalKey(SlackPlace),
}).mapFields(writable);

export interface ChatSummary extends Schema.Schema.Type<typeof ChatSummary> {}

export const CreatedAgent = Schema.Struct({ agent: AgentSummary, chat: Schema.optionalKey(ChatSummary) });

export interface CreatedAgent extends Schema.Schema.Type<typeof CreatedAgent> {}

export const AgentList = Schema.Struct({ agents: Schema.mutable(Schema.Array(AgentSummary)) });

export interface AgentList extends Schema.Schema.Type<typeof AgentList> {}

export const WorkspaceRole = Schema.Literals(["owner", "admin", "member"]);

export type WorkspaceRole = Schema.Schema.Type<typeof WorkspaceRole>;

export const WorkspaceKind = Schema.Literals(["personal", "team"]);

export type WorkspaceKind = Schema.Schema.Type<typeof WorkspaceKind>;

export const Person = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  image: Schema.NullOr(Schema.String),
}).mapFields(writable);

export interface Person extends Schema.Schema.Type<typeof Person> {}

export const WorkspaceMember = Schema.Struct({
  ...Person.fields,
  email: Schema.String,
  role: WorkspaceRole,
  joinedAt: Schema.Finite,
}).mapFields(writable);

export interface WorkspaceMember extends Schema.Schema.Type<typeof WorkspaceMember> {}

const workspaceFields = { id: Schema.String, name: Schema.String, color: Schema.String };

export const WorkspaceSummary = Schema.Struct({
  ...workspaceFields,
  kind: WorkspaceKind,
  role: WorkspaceRole,
  members: Schema.mutable(Schema.Array(WorkspaceMember)),
  createdAt: Schema.Finite,
  savedLogins: Schema.optionalKey(Schema.Literal(true)),
  savedCards: Schema.optionalKey(Schema.Literal(true)),
}).mapFields(writable);

export interface WorkspaceSummary extends Schema.Schema.Type<typeof WorkspaceSummary> {}

const invitedAgent = Schema.Struct({
  id: AgentSummary.fields.id,
  name: AgentSummary.fields.name,
  avatar: AgentSummary.fields.avatar,
  hatched: AgentSummary.fields.hatched,
});

export const InvitationPreview = Schema.Struct({
  id: Schema.String,
  workspace: Schema.Struct(workspaceFields).mapFields(writable),
  invitedBy: Person,
  note: Schema.NullOr(Schema.String),
  role: WorkspaceRole.pick(["admin", "member"]),
  members: Schema.mutable(Schema.Array(Person)),
  agents: Schema.mutable(Schema.Array(invitedAgent)),
  expiresAt: Schema.Finite,
}).mapFields(writable);

export interface InvitationPreview extends Schema.Schema.Type<typeof InvitationPreview> {}

export const WorkspacesState = Schema.Struct({
  workspaces: Schema.mutable(Schema.Array(WorkspaceSummary)),
  invitations: Schema.mutable(Schema.Array(InvitationPreview)),
}).mapFields(writable);

export interface WorkspacesState extends Schema.Schema.Type<typeof WorkspacesState> {}

export const Presence = Schema.Struct({
  userId: Schema.String,
  agentId: Schema.NullOr(Schema.String),
  chatId: Schema.NullOr(Schema.String),
  typing: Schema.Boolean,
}).mapFields(writable);

export interface Presence extends Schema.Schema.Type<typeof Presence> {}

export const PresenceEvent = Schema.Union([
  Schema.Struct({ type: Schema.tag("presence"), here: Schema.mutable(Schema.Array(Presence)) }).mapFields(writable),
  Schema.Struct({ type: Schema.tag("changed") }).mapFields(writable),
]);

export type PresenceEvent = Schema.Schema.Type<typeof PresenceEvent>;

export const FeedEvent = Schema.Union([
  Schema.Struct({ type: Schema.tag("agent"), agentId: Schema.String, ...AgentActivity.fields }).mapFields(writable),
  Schema.Struct({ type: Schema.tag("seen"), agentId: Schema.String, seenAt: Schema.Finite }).mapFields(writable),
  Schema.Struct({
    type: Schema.tag("order"),
    workspaceId: Schema.String,
    ids: Schema.NullOr(Schema.mutable(Schema.Array(Schema.String))),
  }).mapFields(writable),
]);

export type FeedEvent = Schema.Schema.Type<typeof FeedEvent>;
