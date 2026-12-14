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

export const InviteRequest = Schema.Struct({
  who: Schema.mutable(Schema.Array(Schema.String)),
  role: Schema.optionalKey(WorkspaceRole.pick(["admin", "member"])),
  note: Schema.optionalKey(Schema.String),
}).mapFields(writable);

export interface InviteRequest extends Schema.Schema.Type<typeof InviteRequest> {}

export const UpdateWorkspaceRequest = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  color: Schema.optionalKey(Schema.String),
}).mapFields(writable);

export interface UpdateWorkspaceRequest extends Schema.Schema.Type<typeof UpdateWorkspaceRequest> {}

export const CreateWorkspaceRequest = Schema.Struct({
  name: Schema.String,
  color: UpdateWorkspaceRequest.fields.color,
  agentIds: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.NonEmptyString.check(Schema.isTrimmed())))),
  invite: Schema.optionalKey(InviteRequest),
}).mapFields(writable);

export interface CreateWorkspaceRequest extends Schema.Schema.Type<typeof CreateWorkspaceRequest> {}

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

export const AgentDocument = Schema.Literals([
  "identity",
  "chats",
  "schedules",
  "skills",
  "computers",
  "connectors",
  "approvals",
  "library",
  "memory",
  "secrets",
  "creature",
  "jobs",
  "pins",
]);

export const AgentEvent = Schema.Union([
  Schema.Struct({ type: Schema.tag("ready") }).mapFields(writable),
  Schema.Struct({ type: Schema.tag("changed"), what: AgentDocument }).mapFields(writable),
]);

export type AgentEvent = Schema.Schema.Type<typeof AgentEvent>;

const ToolStatus = Schema.Literals(["pending", "running", "done", "error"]);

export type ToolStatus = Schema.Schema.Type<typeof ToolStatus>;

const TextPart = Schema.Struct({ type: Schema.tag("text"), text: Schema.String }).mapFields(writable);

export interface TextPart extends Schema.Schema.Type<typeof TextPart> {}

const ThinkingPart = Schema.Struct({
  type: Schema.tag("thinking"),
  text: Schema.String,
  written: Schema.optionalKey(Schema.Literal(true)),
}).mapFields(writable);

export interface ThinkingPart extends Schema.Schema.Type<typeof ThinkingPart> {}

const ToolPart = Schema.Struct({
  type: Schema.tag("tool"),
  toolCallId: Schema.String,
  name: Schema.String,
  args: Schema.MutableJson,
  status: ToolStatus,
  output: Schema.optionalKey(Schema.String),
  details: Schema.optionalKey(Schema.MutableJson),
}).mapFields(writable);

export interface ToolPart extends Schema.Schema.Type<typeof ToolPart> {}

const ImagePart = Schema.Struct({ type: Schema.tag("image"), mimeType: Schema.String, data: Schema.String }).mapFields(
  writable,
);

export interface ImagePart extends Schema.Schema.Type<typeof ImagePart> {}

const JobStatus = Schema.Literals(["running", "done", "failed", "stopped", "timed_out", "lost"]);

export type JobStatus = Schema.Schema.Type<typeof JobStatus>;

const CallLine = Schema.Struct({ who: Schema.Literals(["you", "dood"]), text: Schema.String }).mapFields(writable);

export interface CallLine extends Schema.Schema.Type<typeof CallLine> {}

const NoticePart = Schema.Struct({
  type: Schema.tag("notice"),
  kind: Schema.Literals([
    "reset",
    "compaction",
    "branch",
    "error",
    "schedule",
    "subagent",
    "computer",
    "agent",
    "secret",
    "connector",
    "command",
    "call",
    "approval",
    "automation",
    "asked",
    "slack",
  ]),
  text: Schema.String,
  approved: Schema.optionalKey(Schema.Boolean),
  by: Schema.optionalKey(Schema.String),
  chatId: Schema.optionalKey(Schema.String),
  agentId: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(Schema.Literals(["reported", "failed", "stopped"])),
  detail: Schema.optionalKey(Schema.String),
  job: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      computer: Schema.String,
      status: JobStatus,
      exitCode: Schema.optionalKey(Schema.Finite),
      ms: Schema.Finite,
    }).mapFields(writable),
  ),
  call: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      seconds: Schema.Finite,
      summary: Schema.mutable(Schema.Array(Schema.String)),
      lines: Schema.mutable(Schema.Array(CallLine)),
      chatId: Schema.optionalKey(Schema.String),
      by: Schema.optionalKey(Schema.String),
    }).mapFields(writable),
  ),
}).mapFields(writable);

export interface NoticePart extends Schema.Schema.Type<typeof NoticePart> {}

const MessagePart = Schema.Union([TextPart, ThinkingPart, ToolPart, ImagePart, NoticePart]);

export type MessagePart = Schema.Schema.Type<typeof MessagePart>;

const Sender = Schema.Struct({ id: Schema.String, name: Schema.String }).mapFields(writable);

const ChatMessage = Schema.Struct({
  id: Schema.String,
  role: Schema.Literals(["user", "assistant", "notice"]),
  parts: Schema.mutable(Schema.Array(MessagePart)),
  status: Schema.Literals(["streaming", "done", "error", "aborted"]),
  error: Schema.optionalKey(Schema.String),
  createdAt: Schema.optionalKey(Schema.Finite),
  model: Schema.optionalKey(Schema.String),
  author: Schema.optionalKey(Sender),
  agent: Schema.optionalKey(Sender),
  slack: Schema.optionalKey(Sender),
  spoken: Schema.optionalKey(Schema.Struct({ call: Schema.String, request: Schema.String }).mapFields(writable)),
  notSent: Schema.optionalKey(Schema.String),
  sent: Schema.optionalKey(Schema.Literals(["sending", "sent"])),
  done: Schema.optionalKey(Schema.Literal(true)),
}).mapFields(writable);

export interface ChatMessage extends Schema.Schema.Type<typeof ChatMessage> {}

const QueuedInput = Schema.Struct({
  id: Schema.String,
  mode: Schema.Literals(["steer", "followUp"]),
  text: Schema.String,
}).mapFields(writable);

export interface QueuedInput extends Schema.Schema.Type<typeof QueuedInput> {}

const ChatUsage = Schema.Struct({
  inputTokens: Schema.Finite,
  outputTokens: Schema.Finite,
  cost: Schema.Finite,
}).mapFields(writable);

export interface ChatUsage extends Schema.Schema.Type<typeof ChatUsage> {}

const ChatState = Schema.Struct({
  messages: Schema.mutable(Schema.Array(ChatMessage)),
  busy: Schema.Boolean,
  queued: Schema.mutable(Schema.Array(QueuedInput)),
  usage: ChatUsage,
}).mapFields(writable);

export interface ChatState extends Schema.Schema.Type<typeof ChatState> {}

export const ChatEvent = Schema.Union([
  Schema.Struct({ type: Schema.tag("snapshot"), state: ChatState }).mapFields(writable),
  Schema.Struct({
    type: Schema.tag("message"),
    message: ChatMessage,
    replaces: Schema.optionalKey(Schema.String),
  }).mapFields(writable),
  Schema.Struct({
    type: Schema.tag("delta"),
    messageId: Schema.String,
    index: Schema.Natural,
    text: Schema.String,
  }).mapFields(writable),
  Schema.Struct({
    type: Schema.tag("part"),
    messageId: Schema.String,
    index: Schema.Natural,
    part: MessagePart,
  }).mapFields(writable),
  Schema.Struct({
    type: Schema.tag("tool"),
    toolCallId: Schema.String,
    status: Schema.optionalKey(ToolStatus),
    output: Schema.optionalKey(
      Schema.Union([
        Schema.Struct({ set: Schema.String }).mapFields(writable),
        Schema.Struct({
          trimStart: Schema.optionalKey(Schema.Natural),
          append: Schema.optionalKey(Schema.String),
        }).mapFields(writable),
      ]),
    ),
    details: Schema.optionalKey(Schema.MutableJson),
  }).mapFields(writable),
  Schema.Struct({ type: Schema.tag("busy"), busy: Schema.Boolean }).mapFields(writable),
  Schema.Struct({ type: Schema.tag("queued"), queued: ChatState.fields.queued }).mapFields(writable),
  Schema.Struct({ type: Schema.tag("usage"), usage: ChatUsage }).mapFields(writable),
]);

export type ChatEvent = Schema.Schema.Type<typeof ChatEvent>;

const Digests = Schema.Record(Schema.String, Schema.mutableKey(Schema.String));

export const AgentSocketMessage = Schema.Union([
  Schema.Struct({
    type: Schema.tag("agent"),
    event: AgentEvent,
    docs: Schema.optionalKey(Digests),
    at: Schema.optionalKey(Schema.String),
  }).mapFields(writable),
  Schema.Struct({ type: Schema.tag("chat"), chat: Schema.String, event: ChatEvent }).mapFields(writable),
  Schema.Struct({ type: Schema.tag("gone"), chat: Schema.String }).mapFields(writable),
  Schema.Struct({ type: Schema.tag("resumed"), docs: Digests, chats: Digests }).mapFields(writable),
]);

export type AgentSocketMessage = Schema.Schema.Type<typeof AgentSocketMessage>;

export const LibrarySocketMessage = Schema.Struct({ type: Schema.tag("at"), rev: Schema.Finite }).mapFields(writable);

export interface LibrarySocketMessage extends Schema.Schema.Type<typeof LibrarySocketMessage> {}
