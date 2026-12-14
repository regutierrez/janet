import {
  HOUSEHOLD_WORKSPACE_ID,
  isHouseholdAdmin,
  JANET_PRIME_ID,
  JANET_PRIME_NAME,
  newAgentLabel,
} from "@do-computer/protocol";
import { PlusIcon, SparkleIcon, UserPlusIcon } from "@phosphor-icons/react";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useState } from "react";
import { WorkspaceTile } from "@/components/people";
import { InviteDialog } from "@/components/team/invite";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { listedAgents } from "@/lib/collections";
import { useNewAgent } from "@/lib/new-agent";
import { useListedAgent, useWorkspace } from "@/lib/workspaces";

/**
 * A team has no page of its own: opening one goes to its first agent, where the sidebar lists the
 * rest. Only a team with no agents yet stops here, to make its first.
 */
export const Route = createFileRoute("/_app/w/$workspaceId/")({
  beforeLoad: async ({ params, search }) => {
    // The list the sidebar shows, asked for again only if it is no longer good.
    const agents = await listedAgents();
    const first = agents
      .filter((agent) => agent.workspaceId === params.workspaceId)
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    if (first !== undefined) {
      throw redirect({ to: "/a/$agentId", params: { agentId: first.id }, search, replace: true });
    }
  },
  component: EmptyTeam,
});

function EmptyTeam() {
  const { workspaceId } = Route.useParams();
  const workspace = useWorkspace(workspaceId);
  const newAgent = useNewAgent(workspaceId);
  const prime = useListedAgent(JANET_PRIME_ID);
  const household = workspaceId === HOUSEHOLD_WORKSPACE_ID;
  const [inviting, setInviting] = useState(false);
  if (workspace === undefined) return null;
  return (
    <div className="grid h-full place-items-center overflow-y-auto p-8">
      <div className="flex max-w-sm flex-col items-center gap-3 text-center">
        <WorkspaceTile workspace={workspace} className="size-14" />
        <h1 className="text-xl font-semibold tracking-tight">{workspace.name}</h1>
        <p className="text-sm font-medium text-muted-foreground">
          {workspace.members.length} {workspace.members.length === 1 ? "person" : "people"} · 0 Janets
        </p>
        <p className="text-sm text-muted-foreground">
          {household
            ? "Everyone in Household can use the Janets you make here and read their chats. Your private Janets stay in Personal."
            : "This team has no Janets yet. Everyone in it can use the ones made here, and read their chats."}
        </p>
        <div className="mt-2 flex flex-wrap justify-center gap-2">
          <Button
            disabled={newAgent.making}
            aria-busy={newAgent.making && !newAgent.makingPrime}
            onClick={() => void newAgent.create()}
          >
            {newAgent.making && !newAgent.makingPrime ? <Spinner /> : <PlusIcon />}
            {newAgentLabel(workspace, household) ?? "New Janet for the team"}
          </Button>
          {isHouseholdAdmin(workspace) && prime === undefined ? (
            <Button
              variant="outline"
              disabled={newAgent.making}
              aria-busy={newAgent.makingPrime}
              onClick={() => void newAgent.create(true)}
            >
              {newAgent.makingPrime ? <Spinner /> : <SparkleIcon />} Set up {JANET_PRIME_NAME}
            </Button>
          ) : null}
          {workspace.role === "member" ? null : (
            <Button variant="outline" onClick={() => setInviting(true)}>
              <UserPlusIcon /> Invite people
            </Button>
          )}
        </div>
        {newAgent.error === undefined ? null : (
          <p role="alert" className="text-sm text-destructive">
            {newAgent.error}
          </p>
        )}
      </div>
      <InviteDialog workspace={workspace} open={inviting} onOpenChange={setInviting} />
    </div>
  );
}
