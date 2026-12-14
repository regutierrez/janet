import { HOUSEHOLD_WORKSPACE_ID, isPersonalWorkspace, personalWorkspaceId } from "@do-computer/protocol";
import type { ActorNamespace, ActorStub, AppDatabase } from "@do-computer/runtime";

/**
 * Where the Janets of a workspace find their sign-ins to model providers. They are made once,
 * for the whole household, in Janet Prime's settings, and kept by Household: its own Janets
 * run on them, and so do those in the own workspace of anyone in Household. Any other
 * workspace has none, and its Janets run on what the deployment offers. The same Janets, and
 * no others, are the household's in all else, such as Janet Prime's sign-in to the Executor.
 * Asked of the database each time, since someone can join or leave Household.
 */
export async function signInsOf(db: AppDatabase, workspaceId: string): Promise<string | undefined> {
  if (workspaceId === HOUSEHOLD_WORKSPACE_ID) return HOUSEHOLD_WORKSPACE_ID;
  if (!isPersonalWorkspace(workspaceId)) return undefined;
  const member = await db.get<{ user_id: string }>(
    "SELECT user_id FROM dc_members WHERE workspace_id = ? AND user_id = ?",
    HOUSEHOLD_WORKSPACE_ID,
    workspaceId.slice(personalWorkspaceId("").length),
  );
  return member === undefined ? undefined : HOUSEHOLD_WORKSPACE_ID;
}

/** Where an agent finds its sign-ins: those of the workspace it is in now. */
export async function signInsOfAgent(db: AppDatabase, agentId: string): Promise<string | undefined> {
  const row = await db.get<{ owner_id: string; workspace_id: string | null }>(
    "SELECT owner_id, workspace_id FROM dc_agents WHERE id = ?",
    agentId,
  );
  return row === undefined ? undefined : signInsOf(db, row.workspace_id ?? personalWorkspaceId(row.owner_id));
}

/**
 * The actor that keeps an agent's sign-ins to model providers. It runs where the agent does,
 * which is not always where requests are served, so it is handed the database and the actors
 * instead of finding the platform. Looked up each time, since an agent can be moved; undefined
 * for an agent that has none, or that the record does not have.
 */
export function modelAccessDirectory(
  db: AppDatabase,
  modelAccess: ActorNamespace,
): (agentId: string) => Promise<ActorStub | undefined> {
  return async (agentId) => {
    const keeper = await signInsOfAgent(db, agentId);
    return keeper === undefined ? undefined : modelAccess.get(keeper);
  };
}

/**
 * Have the actor of every workspace other than Household let go of the sign-ins it kept from
 * when each workspace signed in for itself. Each does that the first time it is asked about
 * them; this asks every one of them once, so that none keeps one only because nobody asked.
 * What else they keep, the logins and cards saved for Janets, stays.
 */
export async function forgetWorkspaceSignIns(db: AppDatabase, modelAccess: ActorNamespace): Promise<void> {
  const users = await db.all<{ id: string }>("SELECT id FROM user");
  const teams = await db.all<{ id: string }>("SELECT id FROM dc_workspaces WHERE id != ?", HOUSEHOLD_WORKSPACE_ID);
  for (const name of [...users.map((user) => personalWorkspaceId(user.id)), ...teams.map((team) => team.id)]) {
    try {
      const response = await modelAccess.get(name).fetch(new Request("http://models/providers"));
      await response.body?.cancel();
    } catch (error) {
      // One that cannot be asked now lets go of them when it is next asked.
      console.error(`[model access ${name}] old sign-ins were not let go of`, error);
    }
  }
}
