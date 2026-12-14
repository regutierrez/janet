import { getPlatform } from "#platform";
import {
  type AgentModels,
  createAgentModels,
  DEPLOYMENT_MODEL_ACCESS,
  type DeploymentModels,
  ECHO_MODEL,
  offeredModels,
} from "@do-computer/agent";
import { type ModelOption, personalWorkspaceId } from "@do-computer/protocol";
import { fail, json } from "./agents.ts";
import type { SessionUser } from "./auth.ts";
import { modelsSignedInTo } from "./model-access.ts";
import { signInsOf } from "./model-access-directory.ts";
import { roleIn } from "./teams.ts";

let catalog: AgentModels | undefined;

/**
 * The models this deployment offers everyone and the one it starts new agents on: what its key
 * gives, and what the deployment itself is signed in to, less whatever its settings leave out.
 * Asked each time, since the deployment can be signed in or out while the server runs.
 */
export function deploymentModels(): Promise<DeploymentModels> {
  if (catalog === undefined) {
    catalog = createAgentModels(getPlatform().config, {
      deployment: async () => getPlatform().modelAccess.get(DEPLOYMENT_MODEL_ACCESS),
    });
  }
  return catalog.offered();
}

/** The models of the sign-ins the Janets of a workspace run on (`signInsOf`). None where it has none. */
async function signedInFor(workspaceId: string): Promise<ModelOption[]> {
  const keeper = await signInsOf(getPlatform().db, workspaceId);
  return keeper === undefined ? [] : modelsSignedInTo(keeper);
}

/**
 * The models an agent in a workspace can be set to: the deployment's, then those of the
 * household's sign-ins where the workspace runs on them.
 */
export async function workspaceModels(workspaceId: string): Promise<ModelOption[]> {
  const [deployment, signedIn] = await Promise.all([deploymentModels(), signedInFor(workspaceId)]);
  return offeredModels(deployment.options, signedIn);
}

/**
 * Every model a user could set an agent to somewhere. Only Household and its members' own
 * workspaces run on sign-ins, the household's, so these are the models of the user's own.
 */
const modelsOf = (userId: string): Promise<ModelOption[]> => workspaceModels(personalWorkspaceId(userId));

export const offersModel = async (model: string, workspaceId: string) =>
  (await workspaceModels(workspaceId)).some((option) => option.id === model);

/** Whether a user could choose a model as the one their new agents start on. */
export const offersModelTo = async (model: string, userId: string) =>
  (await modelsOf(userId)).some((option) => option.id === model);

/**
 * The model a new agent in a workspace starts on when its maker's own choice cannot be had
 * there. The deployment's, unless that is the echo of a deployment with nothing to run and the
 * household's sign-ins that the workspace runs on are to something real.
 */
export async function defaultModelIn(workspaceId: string): Promise<string> {
  const deployment = (await deploymentModels()).defaultModel;
  if (deployment !== ECHO_MODEL) return deployment;
  const signedIn = await signedInFor(workspaceId);
  return (signedIn.find((option) => option.recommended === true) ?? signedIn[0])?.id ?? deployment;
}

/**
 * The models to choose from. With `workspaceId`, those an agent there can be set to; without,
 * every model the user could choose somewhere, which is what a default for new agents is
 * chosen from.
 */
export async function listModels(user: SessionUser, request: Request): Promise<Response> {
  const workspaceId = new URL(request.url).searchParams.get("workspaceId");
  if (workspaceId === null) return json({ models: await modelsOf(user.id) });
  if ((await roleIn(getPlatform().db, user.id, workspaceId)) === undefined) {
    return fail(404, "Team not found");
  }
  return json({ models: await workspaceModels(workspaceId) });
}
