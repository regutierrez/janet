import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personalWorkspaceId } from "@do-computer/protocol";
import { openNodeAppDatabase } from "@do-computer/runtime/node";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readConfig } from "./platform.ts";
import { migrateAppDatabase } from "./schema.ts";

/** What stands in for the platform: a real database, and agents and machines that take notes. */
const world = vi.hoisted(() => ({
  db: undefined as unknown,
  /** Every call made to an agent, as `METHOD agent path`. */
  calls: [] as string[],
  bodies: [] as { agentId: string; path: string; body: unknown }[],
  destroyed: [] as string[],
  failDestroy: false,
  failInit: false,
  onModels: async (): Promise<void> => {},
  onTeam: async (): Promise<void> => {},
  onDestroy: async (): Promise<void> => {},
  invalidInit: false,
  rejectName: false,
  refuseDelete: false,
  library: Array.of<{ id: string; request: Request }>(),
  cancelled: false,
  household: null as string | null,
}));

vi.mock("#platform", () => ({
  getPlatform: () => ({
    target: "node",
    config: readConfig({
      DC_SANDBOX: "just-bash",
      DC_SANDBOX_KINDS: "just-bash,daytona,none",
      DAYTONA_API_KEY: "key",
    }),
    db: world.db,
    agents: {
      get: (agentId: string) => ({
        fetch: async (request: Request) => {
          const path = new URL(request.url).pathname;
          world.household = request.headers.get("x-janet-household");

          if (request.method === "PATCH" && path === "/" && world.rejectName) throw new Error("offline");

          if (path === "/destroy" && world.refuseDelete) return new Response("Try again", { status: 502 });
          if (path === "/init" && world.failInit) return new Response(null, { status: 502 });

          world.calls.push(`${request.method} ${agentId} ${path}`);
          if (request.method !== "GET") {
            world.bodies.push({ agentId, path, body: await request.json().catch(() => undefined) });
          }

          if (path === "/team") await world.onTeam();

          return Response.json({
            agent: {
              id: path === "/init" && world.invalidInit ? "other" : agentId,
              name: null,
              avatar: null,
              tagline: null,
              createdAt: 1,
              model: "echo",
              thinking: "medium",
              hatched: false,
              outfit: {},
            },
            computers: [],
          });
        },
      }),
    },
    libraries: {
      get: (id: string) => ({
        fetch: async (request: Request) => {
          world.library.push({ id, request });

          if (new URL(request.url).pathname.endsWith("/missing")) {
            return new Response(
              new ReadableStream({
                cancel() {
                  world.cancelled = true;
                },
              }),
              { status: 404 },
            );
          }

          return new Response("sample", { status: 206 });
        },
      }),
    },
    presence: { get: () => ({ fetch: async () => Response.json({ ok: true }) }) },
    // No workspace here is signed in to a model provider.
    modelAccess: {
      get: () => ({
        fetch: async () => {
          await world.onModels();

          return Response.json({ models: [] });
        },
      }),
    },
    machines: {
      kinds: [],
      default: "just-bash",
      create: (kind: string, key: string) =>
        kind === "daytona"
          ? {
              home: "/home/daytona",
              destroy: async () => {
                if (world.failDestroy) throw new Error("the provider is down");
                world.destroyed.push(key);
                await world.onDestroy();
              },
            }
          : undefined,
    },
  }),
}));

const { addableKinds, addMachineFor, removeMachineFor } = await import("./computers.ts");
const { deleteAgent } = await import("./agent-delete.ts");
const { moveAgent } = await import("./agent-move.ts");

const { createAgent, createAgentBeside, proxyToAgent, viewLibraryFile, MAX_AGENTS_PER_WORKSPACE } =
  await import("./agents.ts");
const { patchWorkspace, patchWorkspaceOptions, postInvitations, postWorkspace } = await import("./workspaces.ts");

const { computerDirectory } = await import("./computer-directory.ts");
type Row = import("./computer-access.ts").ComputerRow;
type Db = import("@do-computer/runtime").AppDatabase;

const db = () => world.db as Db;
const WORKSPACE = personalWorkspaceId("sawyer");

async function agent(id: string, ownerId = "sawyer", workspaceId = personalWorkspaceId(ownerId)) {
  await db().run(
    "INSERT INTO dc_agents (id, owner_id, workspace_id, created_at) VALUES (?, ?, ?, ?)",
    id,
    ownerId,
    workspaceId,
    Date.now(),
  );
}
const machines = () => db().all<Row>("SELECT * FROM dc_computers ORDER BY created_at, name");

beforeEach(async () => {
  world.db = openNodeAppDatabase(join(mkdtempSync(join(tmpdir(), "dc-requests-")), "app.sqlite")).app;
  world.calls.length = 0;
  world.bodies.length = 0;
  world.library.length = 0;
  world.cancelled = false;
  world.destroyed.length = 0;
  world.onModels = async () => {};

  world.onTeam = async () => {};

  world.onDestroy = async () => {};

  world.failInit = false;
  world.invalidInit = false;
  world.rejectName = false;
  world.refuseDelete = false;
  world.failDestroy = false;
  await migrateAppDatabase(db());
  // The accounts table is the sign-in library's, which these tests do without.
  await db().run("CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT, email TEXT, image TEXT)");
  await db().run("INSERT INTO user (id, name, email) VALUES ('sawyer', 'Sawyer', 's@example.com')");
  await agent("a1");
  await agent("a2");
});

describe("Janet Prime", () => {
  const user = (id: string) => ({ id, email: id + "@example.com", name: id });
  const create = (id: string, workspaceId = "household") =>
    createAgent(
      user(id),
      new Request("http://app/api/agents", {
        method: "POST",
        body: JSON.stringify({ workspaceId, prime: true }),
      }),
    );
  beforeEach(async () => {
    await db().run("INSERT INTO dc_workspaces VALUES ('household', 'Household', 'teal', 'sawyer', 1)");
    await db().run(
      "INSERT INTO dc_members VALUES ('household', 'sawyer', 'owner', 1), ('household', 'maya', 'member', 2), ('household', 'jon', 'admin', 3)",
    );
  });

  it("reserves a single shared identity even when two admins set it up at once", async () => {
    expect((await create("maya")).status).toBe(403);
    expect((await create("nobody")).status).toBe(404);
    expect((await create("sawyer", WORKSPACE)).status).toBe(400);
    const answers = await Promise.all([create("sawyer"), create("jon")]);
    expect(answers.map((response) => response.status).sort()).toEqual([201, 409]);
    expect(await db().all("SELECT id FROM dc_agents WHERE workspace_id = 'household'")).toEqual([
      { id: "janet-prime" },
    ]);
  });

  it("reserves the last Household slot only once across ordinary and Prime setup", async () => {
    for (let n = 1; n < MAX_AGENTS_PER_WORKSPACE; n++) await agent("shared-" + n, "sawyer", "household");
    const request = new Request("http://app/api/agents", { method: "POST", body: '{"workspaceId":"household"}' });
    const answers = await Promise.all([create("jon"), createAgent(user("maya"), request)]);

    expect(answers.map(({ status }) => status).sort((left, right) => left - right)).toEqual([201, 409]);
    expect(await db().all("SELECT id FROM dc_agents WHERE workspace_id = 'household'")).toHaveLength(
      MAX_AGENTS_PER_WORKSPACE,
    );
    expect(world.calls.filter((call) => call.endsWith(" /init"))).toHaveLength(1);
  });

  it("does not let an admin demoted during model lookup finish Prime setup", async () => {
    world.onModels = () => db().run("UPDATE dc_members SET role = 'member' WHERE user_id = 'jon'");
    expect((await create("jon")).status).toBe(403);
    expect(await db().all("SELECT id FROM dc_agents WHERE workspace_id = 'household'")).toEqual([]);
    expect(world.calls).toEqual([]);
  });

  it("does not create a shared Janet after its maker loses membership during model lookup", async () => {
    world.onModels = () => db().run("DELETE FROM dc_members WHERE user_id = 'maya'");
    const request = new Request("http://app/api/agents", { method: "POST", body: '{"workspaceId":"household"}' });

    expect((await createAgent(user("maya"), request)).status).toBe(404);
    expect(await db().all("SELECT id FROM dc_agents WHERE workspace_id = 'household'")).toEqual([]);
    expect(world.calls).toEqual([]);
  });

  it("does not create a neighbor in the workspace its caller left during model lookup", async () => {
    world.onModels = () => db().run("UPDATE dc_agents SET workspace_id = 'household' WHERE id = 'a1'");
    expect(await createAgentBeside("a1", { name: "Scout" })).toHaveProperty("error");
    expect(await db().all("SELECT id FROM dc_agents WHERE workspace_id = ?", WORKSPACE)).toEqual([{ id: "a2" }]);
    expect(world.calls).toEqual([]);
  });

  it("uses the current member for a neighbor and falls back to the maker only while still a member", async () => {
    await agent("shared", "sawyer", "household");

    for (const [by, ownerId] of [
      ["maya", "maya"],
      ["departed", "sawyer"],
    ] as const) {
      const result = await createAgentBeside("shared", { name: "Scout-" + by, by });

      if ("error" in result) throw new Error(result.error);
      expect(await db().get("SELECT owner_id, workspace_id FROM dc_agents WHERE id = ?", result.id)).toEqual({
        owner_id: ownerId,
        workspace_id: "household",
      });
      expect(world.bodies.find((sent) => sent.agentId === result.id && sent.path === "/")?.body).toEqual({
        name: result.name,
      });
    }

    await db().run("DELETE FROM dc_members WHERE user_id = 'sawyer'");
    expect(await createAgentBeside("shared", { name: "Extra", by: "departed" })).toEqual({
      error: "Nobody this Janet works for is in its workspace any more.",
    });
  });

  it("moves only one Janet into the last Household slot and restores the other's private identity", async () => {
    for (let n = 1; n < MAX_AGENTS_PER_WORKSPACE; n++) await agent("shared-" + n, "sawyer", "household");

    const responses = await Promise.all(["a1", "a2"].map((id) => moveAgent(user("sawyer"), id, "household")));

    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([200, 409]);
    expect(await db().all("SELECT id FROM dc_agents WHERE workspace_id = 'household'")).toHaveLength(
      MAX_AGENTS_PER_WORKSPACE,
    );
    const privateId = responses[0]?.status === 409 ? "a1" : "a2";
    expect(await db().all("SELECT id FROM dc_agents WHERE workspace_id = ?", WORKSPACE)).toEqual([{ id: privateId }]);
    expect(world.bodies.findLast((sent) => sent.path === "/team" && sent.agentId === privateId)?.body).toEqual({
      team: null,
    });
  });

  it("leaves a private Janet private if the destination removes the mover while the agent is being told", async () => {
    world.onTeam = () => db().run("DELETE FROM dc_members WHERE user_id = 'sawyer'");
    expect((await moveAgent(user("sawyer"), "a1", "household")).status).toBe(404);
    expect(await db().get("SELECT workspace_id FROM dc_agents WHERE id = 'a1'")).toEqual({ workspace_id: WORKSPACE });
    expect(world.bodies.map((sent) => sent.body)).toEqual([{ team: "Household" }, { team: null }]);
    expect(world.household).toBeNull();
  });

  it("restores Household chat rules if an admin loses permission during a move out", async () => {
    await agent("shared", "maya", "household");
    world.onTeam = () => db().run("UPDATE dc_members SET role = 'member' WHERE user_id = 'jon'");
    expect((await moveAgent(user("jon"), "shared", personalWorkspaceId("jon"))).status).toBe(403);
    expect(await db().get("SELECT workspace_id FROM dc_agents WHERE id = 'shared'")).toEqual({
      workspace_id: "household",
    });
    expect(world.bodies.map((sent) => sent.body)).toEqual([{ team: null }, { team: "Household" }]);
    expect(world.household).toBe("1");
  });

  it("does not overwrite an intervening move or restore an obsolete team", async () => {
    await db().run("INSERT INTO dc_workspaces VALUES ('tide', 'Tidewater', 'teal', 'maya', 1)");
    world.onTeam = () => db().run("UPDATE dc_agents SET workspace_id = 'tide' WHERE id = 'a1'");
    expect((await moveAgent(user("sawyer"), "a1", "household")).status).toBe(409);
    expect(await db().get("SELECT workspace_id FROM dc_agents WHERE id = 'a1'")).toEqual({ workspace_id: "tide" });
    expect(world.bodies.map((sent) => sent.body)).toEqual([{ team: "Household" }, { team: "Tidewater" }]);
  });

  it("restores the original team when the database cannot save the transfer", async () => {
    await db().run(
      "CREATE TRIGGER refuse BEFORE UPDATE OF workspace_id ON dc_agents BEGIN SELECT RAISE(ABORT, 'write failed'); END",
    );
    await expect(moveAgent(user("sawyer"), "a1", "household")).rejects.toThrow("write failed");
    expect(await db().get("SELECT workspace_id FROM dc_agents WHERE id = 'a1'")).toEqual({ workspace_id: WORKSPACE });
    expect(world.bodies.map((sent) => sent.body)).toEqual([{ team: "Household" }, { team: null }]);
  });

  it("checks access before malformed destinations and skips notifications for an unchanged workspace", async () => {
    expect((await moveAgent(user("maya"), "a1", null)).status).toBe(404);
    expect((await moveAgent(user("sawyer"), "a1", null)).status).toBe(400);
    expect((await moveAgent(user("sawyer"), "a1", personalWorkspaceId("maya"))).status).toBe(404);
    expect((await moveAgent(user("sawyer"), "a1", WORKSPACE)).status).toBe(200);
    expect(world.calls).toEqual([]);
  });

  it("does not move into a personal workspace filled by legacy agents", async () => {
    await agent("shared", "sawyer", "household");

    for (let n = 2; n < MAX_AGENTS_PER_WORKSPACE; n++) await agent("private-" + n);
    await db().run("UPDATE dc_agents SET workspace_id = NULL WHERE id = 'a1'");
    expect((await moveAgent(user("sawyer"), "shared", WORKSPACE)).status).toBe(409);
    expect(world.calls).toEqual([]);
  });

  it("does not rename or notify an agent when the team color is invalid", async () => {
    const patch = new Request("http://app/api/workspaces/tide", {
      method: "PATCH",
      body: JSON.stringify({ name: "Changed", color: "beige" }),
    });

    await db().run("INSERT INTO dc_workspaces VALUES ('tide', 'Tidewater', 'teal', 'sawyer', 1)");
    await db().run("INSERT INTO dc_members VALUES ('tide', 'sawyer', 'owner', 1)");
    await agent("boat", "sawyer", "tide");
    expect((await patchWorkspace(user("sawyer"), patch, "tide")).status).toBe(400);
    expect(await db().get("SELECT name, color FROM dc_workspaces WHERE id = 'tide'")).toEqual({
      name: "Tidewater",
      color: "teal",
    });
    expect(world.calls).toEqual([]);
  });

  it.each([
    { who: ["person@example.com"], role: "owner" },
    { who: [3] },
    { who: ["person@example.com"], note: 5 },
    { role: "admin" },
    { who: Array.from({ length: 21 }, (_, i) => "person" + i + "@example.com") },
    null,
  ])("leaves a private agent in place when the invitation is invalid: %j", async (invite) => {
    const request = new Request("http://app/api/workspaces", {
      method: "POST",
      body: JSON.stringify({ name: "Family", agentIds: ["a1"], invite }),
    });

    expect((await postWorkspace(user("sawyer"), request)).status).toBe(400);
    expect(await db().get("SELECT workspace_id FROM dc_agents WHERE id = 'a1'")).toEqual({ workspace_id: WORKSPACE });
    expect(await db().all("SELECT id FROM dc_workspaces WHERE id != 'household'")).toEqual([]);
    expect(world.calls).toEqual([]);
  });

  it.each([["a1", 3], ["a1", ""], "a1", null].map((agentIds) => ({ agentIds })))(
    "rejects malformed agent selections before creating a team: %j",
    async ({ agentIds }) => {
      const request = new Request("http://app/api/workspaces", {
        method: "POST",
        body: JSON.stringify({ name: "Family", agentIds }),
      });

      expect((await postWorkspace(user("sawyer"), request)).status).toBe(400);
      expect(await db().all("SELECT id FROM dc_workspaces WHERE id != 'household'")).toEqual([]);
      expect(world.calls).toEqual([]);
    },
  );

  it("checks access before rejecting malformed workspace changes", async () => {
    for (const handler of [patchWorkspace, patchWorkspaceOptions, postInvitations]) {
      for (const [id, status] of [
        ["sawyer", 400],
        ["maya", 403],
        ["outsider", 404],
      ] as const) {
        for (const body of ["{", "null", "[]"]) {
          const request = new Request("http://app/api/workspaces/household", { method: "PATCH", body });
          expect((await handler(user(id), request, "household")).status).toBe(status);
        }
      }
    }
  });

  it("accepts an empty private creation request but rejects malformed options without creating an agent", async () => {
    const post = (body: string) =>
      createAgent(user("sawyer"), new Request("http://app/api/agents", { method: "POST", body }));

    for (const body of ["{", "null", '{"workspaceId":42}', '{"workspaceId":"household","prime":"false"}']) {
      expect((await post(body)).status, body).toBe(400);
    }

    expect(world.calls).toEqual([]);
    const personal = await post("");
    expect(personal.status).toBe(201);
    expect(await personal.json()).toMatchObject({ agent: { workspaceId: WORKSPACE } });
  });

  it("releases the reservation if initialization reports another agent", async () => {
    world.invalidInit = true;
    expect((await create("sawyer")).status).toBe(502);
    expect(await db().all("SELECT id FROM dc_agents WHERE workspace_id = 'household'")).toEqual([]);
    world.invalidInit = false;
    expect((await create("jon")).status).toBe(201);
  });

  it("releases a failed reservation for an admin to retry", async () => {
    world.failInit = true;
    expect((await create("sawyer")).status).toBe(502);
    world.failInit = false;
    expect((await create("jon")).status).toBe(201);
  });

  const upload = (during: () => Promise<void>) => {
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          await during();
          controller.enqueue(new TextEncoder().encode('{"model":"echo"}'));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );

    const init = { method: "PATCH", body, duplex: "half" } as const;

    return new Request("http://app/", init);
  };

  it("checks Prime permissions again after reading a request body", async () => {
    await agent("janet-prime", "sawyer", "household");
    const request = upload(() => db().run("UPDATE dc_members SET role = 'member' WHERE user_id = 'jon'"));
    expect((await proxyToAgent(request, user("jon"), "janet-prime", "")).status).toBe(403);
    expect(world.calls).toEqual([]);
  });

  it("does not forward a request after the caller loses access during upload", async () => {
    await agent("shared", "sawyer", "household");
    const request = upload(() => db().run("DELETE FROM dc_members WHERE user_id = 'maya'"));
    expect((await proxyToAgent(request, user("maya"), "shared", "")).status).toBe(404);
    expect(world.calls).toEqual([]);
  });

  it("does not carry a private request into Household even when the sender belongs to both", async () => {
    const request = upload(() => db().run("UPDATE dc_agents SET workspace_id = 'household' WHERE id = 'a1'"));
    expect((await proxyToAgent(request, user("sawyer"), "a1", "")).status).toBe(409);
    expect(world.calls).toEqual([]);
  });

  it("rejects hidden routes and oversized requests before reading any bytes", async () => {
    let reads = 0;

    const request = upload(async () => {
      reads++;
    });

    expect((await proxyToAgent(request, user("sawyer"), "a1", "team")).status).toBe(404);
    request.headers.set("content-length", "1048577");
    expect((await proxyToAgent(request, user("sawyer"), "a1", "")).status).toBe(413);
    expect(reads).toBe(0);
    expect(world.calls).toEqual([]);
  });

  it("distinguishes malformed approvals from disallowed persistent rules", async () => {
    await agent("janet-prime", "sawyer", "household");

    const decide = (body: string) =>
      proxyToAgent(new Request("http://app/", { method: "POST", body }), user("maya"), "janet-prime", "approvals/1");

    expect((await decide("{")).status).toBe(400);
    expect((await decide("null")).status).toBe(403);
    expect((await decide('{"decision":"always"}')).status).toBe(403);
    expect((await decide('{"decision":"deny"}')).status).toBe(200);
    expect(world.calls).toEqual(["POST janet-prime /approvals/1"]);
  });

  it("keeps media ranges in the current library and releases an unused error response", async () => {
    await agent("shared", "sawyer", "household");

    const view = (name: string) =>
      viewLibraryFile(
        new Request("http://app/d/shared/" + name, { headers: { range: "bytes=1-6", cookie: "ignored" } }),
        "shared",
      );

    expect((await view("bad%?page")).status).toBe(404);
    expect(world.library).toEqual([]);
    const answer = await view("sample");
    expect(answer.status).toBe(206);
    expect(await answer.text()).toBe("sample");
    expect(world.library[0]?.id).toBe("household");
    expect(world.library[0]?.request.headers.get("range")).toBe("bytes=1-6");
    expect(world.library[0]?.request.headers.has("cookie")).toBe(false);
    const missing = await view("missing?page");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("Not found");
    expect(world.library[1]?.request.headers.has("range")).toBe(false);
    expect(world.cancelled).toBe(true);
  });

  it("checks the actual size and handles interruptions even without a declared length", async () => {
    const large = new Request("http://app/", { method: "PATCH", body: new Uint8Array(1024 * 1024 + 1) });
    expect((await proxyToAgent(large, user("sawyer"), "a1", "")).status).toBe(413);

    const cut = upload(async () => {
      throw new Error("connection closed");
    });

    expect((await proxyToAgent(cut, user("sawyer"), "a1", "")).status).toBe(400);
    expect(world.calls).toEqual([]);
  });

  const giveMachine = async () => {
    await agent("shared", "sawyer", "household");
    await db().run(
      "INSERT INTO dc_computers (id,owner_id,workspace_id,name,platform,hostname,read_only,created_at,kind,machine_key,access) VALUES ('box','sawyer','household','Box','linux','',0,1,'daytona','box','chosen')",
    );
    await db().run("INSERT INTO dc_computer_grants VALUES ('box','shared','sawyer',1)");
  };

  it("stops before destroying a moved Janet when its previous machine finishes shutting down", async () => {
    await giveMachine();
    world.onDestroy = () => db().run("UPDATE dc_agents SET workspace_id = ? WHERE id = 'shared'", WORKSPACE);
    expect((await deleteAgent(user("sawyer"), "shared")).status).toBe(409);
    expect(world.destroyed).toEqual(["box"]);
    expect(await machines()).toEqual([]);
    expect(world.calls).not.toContain("POST shared /destroy");
    expect(await db().get("SELECT workspace_id FROM dc_agents WHERE id = 'shared'")).toEqual({
      workspace_id: WORKSPACE,
    });
  });

  it("stops before destroying a shared Janet when shutdown outlasts administrator access", async () => {
    await giveMachine();
    world.onDestroy = () => db().run("UPDATE dc_members SET role = 'member' WHERE user_id = 'jon'");
    expect((await deleteAgent(user("jon"), "shared")).status).toBe(403);
    expect(world.calls).not.toContain("POST shared /destroy");
    expect(await db().get("SELECT id FROM dc_agents WHERE id = 'shared'")).toEqual({ id: "shared" });
  });

  it("keeps the agent and retained computer connected if the actor refuses destruction", async () => {
    await giveMachine();
    world.refuseDelete = true;
    const response = await deleteAgent(user("sawyer"), "shared", true);
    expect(response.status).toBe(502);
    expect(await response.text()).toBe("Try again");
    expect(await db().get("SELECT id FROM dc_agents WHERE id = 'shared'")).toEqual({ id: "shared" });
    expect(await db().all("SELECT agent_id FROM dc_computer_grants")).toEqual([{ agent_id: "shared" }]);
  });

  it("keeps a failed shutdown retryable and preserves a computer on request", async () => {
    await giveMachine();
    world.failDestroy = true;
    expect((await deleteAgent(user("sawyer"), "shared")).status).toBe(502);
    expect(await machines()).toHaveLength(1);
    expect(world.calls).not.toContain("POST shared /destroy");
    expect((await deleteAgent(user("sawyer"), "shared", true)).status).toBe(200);
    expect(await machines()).toHaveLength(1);
    expect(world.destroyed).toEqual([]);
    expect(await db().all("SELECT agent_id FROM dc_computer_grants")).toEqual([]);
    expect(await db().all("SELECT id FROM dc_agents WHERE id = 'shared'")).toEqual([]);
  });

  it("uses the actual workspace, never a caller-supplied household header", async () => {
    await agent("shared", "sawyer", "household");
    for (const [id, flag] of [
      ["shared", "1"],
      ["a1", null],
    ] as const) {
      const request = new Request("http://app/", {
        headers: { "x-janet-household": flag ? "0" : "1" },
      });
      expect((await proxyToAgent(request, user("sawyer"), id, "")).status).toBe(200);
      expect(world.household).toBe(flag);
    }
  });

  it("lets members talk but not change Prime or create a copy through another agent", async () => {
    await agent("janet-prime", "sawyer", "household");
    const ask = (id: string, path: string, method: string, body: object) =>
      proxyToAgent(new Request("http://app/", { method, body: JSON.stringify(body) }), user(id), "janet-prime", path);
    expect((await ask("maya", "chats/1/messages", "POST", { text: "Hello" })).status).toBe(200);
    expect((await ask("maya", "", "PATCH", { model: "other" })).status).toBe(403);
    expect((await ask("maya", "skills/install", "POST", {})).status).toBe(403);
    expect((await ask("maya", "approvals/rules", "PATCH", {})).status).toBe(403);
    expect((await ask("maya", "approvals/1", "POST", { decision: "always" })).status).toBe(403);
    expect((await ask("maya", "approvals/1", "POST", { decision: "once" })).status).toBe(200);
    expect((await ask("jon", "", "PATCH", { soul: "Hello" })).status).toBe(200);
    expect((await ask("nobody", "chats/1/messages", "POST", {})).status).toBe(404);
    expect(await createAgentBeside("janet-prime", { name: "JANET   Prime", by: "maya" })).toHaveProperty("error");
  });
});

describe("an agent adding a machine", () => {
  it("can add every kind that agents can share", () => {
    expect(addableKinds().map((kind) => kind.id)).toEqual(["daytona"]);
  });

  it("adds one to its workspace, open to its agents, for whoever it was working for", async () => {
    const added = await addMachineFor("a1", { name: "Build Box", by: "sawyer" });
    expect(added).toMatchObject({ name: "build-box", kind: "daytona" });
    expect(await machines()).toMatchObject([
      {
        workspace_id: WORKSPACE,
        owner_id: "sawyer",
        name: "build-box",
        kind: "daytona",
        access: "open",
        home: "/home/daytona",
        added_by_agent: "a1",
      },
    ]);
    // Every agent of the workspace is told what there is now.
    expect(world.calls).toEqual(expect.arrayContaining(["PUT a1 /computers", "PUT a2 /computers"]));
    // A name that is taken gets a number, as it does from the app.
    expect(await addMachineFor("a2", { name: "build box" })).toMatchObject({ name: "build-box-2" });
  });

  it("makes it the agent's maker's where the person it worked for is not in the workspace", async () => {
    await addMachineFor("a1", { by: "stranger" });
    expect(await machines()).toMatchObject([{ owner_id: "sawyer", name: "computer" }]);
  });

  it("refuses a kind there is not, and a machine too many", async () => {
    expect(await addMachineFor("a1", { kind: "just-bash" })).toEqual({
      error: 'There is no kind of machine "just-bash" to add. The kinds are: daytona.',
    });
    expect(await addMachineFor("gone", {})).toEqual({
      error: "This Janet is not in a workspace any more.",
    });
    for (let n = 0; n < 10; n++) expect(await addMachineFor("a1", {})).not.toHaveProperty("error");
    expect(await addMachineFor("a1", {})).toMatchObject({
      error: expect.stringContaining("already has 10 machines"),
    });
  });

  it("is told which machines it added, and removes only those", async () => {
    const mine = (await addMachineFor("a1", { name: "mine" })) as { id: string };
    const other = (await addMachineFor("a2", { name: "other" })) as { id: string };
    const directory = computerDirectory(db(), {
      get: () => ({ fetch: async () => Response.json({}) }),
    });
    expect((await directory.list("a1")).map((computer) => [computer.name, computer.mine === true])).toEqual([
      ["mine", true],
      ["other", false],
    ]);

    expect(await removeMachineFor("a1", other.id)).toMatchObject({
      error: expect.stringContaining("You can only remove a machine you added"),
    });
    await agent("elsewhere", "maya");
    expect(await removeMachineFor("elsewhere", mine.id)).toEqual({
      error: "There is no such machine in your workspace.",
    });
    expect(world.destroyed).toEqual([]);

    // One that could not be deleted at its provider is kept, so that it can be found again.
    world.failDestroy = true;
    expect(await removeMachineFor("a1", mine.id)).toEqual({
      error: "The machine could not be deleted, so it was kept: the provider is down",
    });
    expect((await machines()).length).toBe(2);
    world.failDestroy = false;
    expect(await removeMachineFor("a1", mine.id)).toEqual({ ok: true });
    expect(world.destroyed).toEqual([mine.id]);
    expect((await machines()).map((row) => row.name)).toEqual(["other"]);
  });
});

describe("an agent making another", () => {
  it("makes it in its own workspace, with the name and character asked for", async () => {
    const made = await createAgentBeside("a1", {
      name: "Scout",
      tagline: "Watches the news",
      personality: "You are brief.",
      by: "sawyer",
    });
    expect(made).toMatchObject({ name: "Scout" });
    const id = (made as { id: string }).id;
    expect(await db().get("SELECT owner_id, workspace_id FROM dc_agents WHERE id = ?", id)).toEqual({
      owner_id: "sawyer",
      workspace_id: WORKSPACE,
    });
    expect(world.bodies.find((sent) => sent.agentId === id && sent.path === "/init")?.body).toMatchObject({
      ownerId: "sawyer",
      team: null,
    });
    expect(world.bodies.find((sent) => sent.agentId === id && sent.path === "/")?.body).toEqual({
      name: "Scout",
      tagline: "Watches the news",
      soul: "You are brief.",
    });
  });

  it("reserves only the last private slot when two agents create neighbors together", async () => {
    for (let n = 3; n < MAX_AGENTS_PER_WORKSPACE; n++) await agent("more-" + n);

    const results = await Promise.all([
      createAgentBeside("a1", { name: "Scout" }),
      createAgentBeside("a2", { name: "Poppy" }),
    ]);

    expect(results.filter((made) => "error" in made)).toEqual([
      { error: `The workspace already has ${MAX_AGENTS_PER_WORKSPACE} Janets, which is the most it can have.` },
    ]);
    expect(await db().all("SELECT id FROM dc_agents WHERE workspace_id = ?", WORKSPACE)).toHaveLength(
      MAX_AGENTS_PER_WORKSPACE,
    );
    expect(world.calls.filter((call) => call.endsWith(" /init"))).toHaveLength(1);
    expect(world.calls.filter((call) => call.startsWith("PATCH "))).toHaveLength(1);
  });

  it("counts older agents without a workspace toward their owner's private limit", async () => {
    await db().run("UPDATE dc_agents SET workspace_id = NULL WHERE id = 'a1'");

    for (let n = 2; n < MAX_AGENTS_PER_WORKSPACE; n++) await agent("older-" + n);
    expect(await createAgentBeside("a1", { name: "Extra" })).toHaveProperty("error");
    expect(world.calls).toEqual([]);
  });

  it("explains how to finish setup when the new agent cannot be reached for naming", async () => {
    world.rejectName = true;
    expect(await createAgentBeside("a1", { name: "Scout" })).toEqual({
      error:
        "The Janet was made but could not be given its name: it did not answer. The person can name it in the app.",
    });
    expect(await db().all("SELECT id FROM dc_agents WHERE workspace_id = ?", WORKSPACE)).toHaveLength(3);
  });

  it("keeps to the number of agents a workspace can have", async () => {
    for (let n = 2; n < MAX_AGENTS_PER_WORKSPACE; n++) await agent(`more-${n}`);
    expect(await createAgentBeside("a1", { name: "Extra" })).toEqual({
      error: `The workspace already has ${MAX_AGENTS_PER_WORKSPACE} Janets, which is the most it can have.`,
    });
  });
});
