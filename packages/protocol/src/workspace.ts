import type { AgentSummary } from "./agent.ts";
import type {
  FeedEvent,
  InvitationPreview,
  Person,
  Presence,
  PresenceEvent,
  WorkspaceKind,
  WorkspaceMember,
  WorkspaceRole,
  WorkspaceSummary,
  WorkspacesState,
} from "./requests.ts";

export type {
  FeedEvent,
  InvitationPreview,
  Person,
  Presence,
  PresenceEvent,
  WorkspaceKind,
  WorkspaceMember,
  WorkspaceRole,
  WorkspaceSummary,
  WorkspacesState,
};

export const HOUSEHOLD_WORKSPACE_ID = "household";
export const JANET_PRIME_ID = "janet-prime";
export const JANET_PRIME_NAME = "Janet Prime";
export const HOUSEHOLD_HEADER = "x-janet-household";
export const isJanetPrimeName = (name: string): boolean => name.replace(/\s+/gu, "").toLowerCase() === "janetprime";

/** The id of a user's personal workspace. It has no record of its own: it is the user. */
export const personalWorkspaceId = (userId: string) => `personal:${userId}`;
export const isPersonalWorkspace = (workspaceId: string) => workspaceId.startsWith("personal:");

/** The colors a team's tile can be: the app's own teal, and the colors agents come in. */
export const WORKSPACE_COLORS = [
  { id: "teal", label: "Teal", hex: "#1d7a7d" },
  { id: "clay", label: "Clay", hex: "#b8674a" },
  { id: "moss", label: "Moss", hex: "#5f8a4e" },
  { id: "plum", label: "Plum", hex: "#7d5a9a" },
  { id: "honey", label: "Honey", hex: "#c9952c" },
  { id: "rose", label: "Rose", hex: "#c0607a" },
  { id: "ink", label: "Ink", hex: "#2f3a52" },
] as const;

export const workspaceColor = (id: string): string =>
  WORKSPACE_COLORS.find((color) => color.id === id)?.hex ?? WORKSPACE_COLORS[0].hex;

export const isHouseholdAdmin = (workspace: Pick<WorkspaceSummary, "id" | "role"> | undefined): boolean =>
  workspace?.id === HOUSEHOLD_WORKSPACE_ID && (workspace.role === "owner" || workspace.role === "admin");

export const canConfigureAgent = (
  agentId: string,
  workspace: Pick<WorkspaceSummary, "id" | "role"> | undefined,
): boolean => agentId !== JANET_PRIME_ID || isHouseholdAdmin(workspace);

export const canManageCredentials = (workspace: Pick<WorkspaceSummary, "id" | "role">): boolean =>
  workspace.id !== HOUSEHOLD_WORKSPACE_ID || isHouseholdAdmin(workspace);

export function householdMention(agentId: string, agent: Pick<AgentSummary, "workspaceId" | "name"> | undefined) {
  if (agentId === JANET_PRIME_ID) return "@Janet";
  return agent?.workspaceId === HOUSEHOLD_WORKSPACE_ID && agent.name ? `@${agent.name}` : undefined;
}

export function newAgentLabel(workspace: Pick<WorkspaceSummary, "id" | "kind">, hasHousehold: boolean) {
  if (workspace.id === HOUSEHOLD_WORKSPACE_ID) return "New shared Janet";
  if (hasHousehold && workspace.kind === "personal") return "New private Janet";
}

/** Someone asked to join a team who has not answered yet. Addressed by email or GitHub username. */
export type Invitation = {
  id: string;
  workspaceId: string;
  email: string | null;
  githubLogin: string | null;
  role: Exclude<WorkspaceRole, "owner">;
  note: string | null;
  invitedBy: Person;
  createdAt: number;
  expiresAt: number;
};

/** An invitation as its sender gets it back: the link is shown this once, and is not kept. */
export type SentInvitation = Invitation & {
  link: string;
  /** Whether an email went out. False for a GitHub username, and where no mail is set up. */
  emailed: boolean;
};

export type InviteRequest = {
  /** Email addresses and GitHub usernames. A username may start with `@`. */
  who: string[];
  role?: Exclude<WorkspaceRole, "owner">;
  note?: string;
};

export type InviteResult = {
  invitations: SentInvitation[];
  /** The entries that could not be invited, each with why. */
  problems: { who: string; error: string }[];
};

export type CreateWorkspaceRequest = {
  name: string;
  color?: string;
  /** Agents of the user's own to move into the new team. */
  agentIds?: string[];
  invite?: InviteRequest;
};

export type UpdateWorkspaceRequest = { name?: string; color?: string };

/** What a workspace has chosen for all its agents. */
export type WorkspaceOptions = {
  /**
   * Whether the browser its agents use on a computer opens in a window the computer's owner can
   * watch, as opposed to working out of sight.
   */
  showBrowser: boolean;
  /** Whether the signed-in user may change any of this. */
  canChange: boolean;
};

/** What a client tells the team about itself. Sent whenever it changes. */
export type PresenceUpdate = { agentId: string | null; chatId: string | null; typing?: boolean };
