import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentModels, createModelAccessActor, loginMethods, workspaceCredentials } from "@do-computer/agent";
import {
  HOUSEHOLD_WORKSPACE_ID,
  type ModelLogin,
  type ModelOption,
  type ModelProvidersState,
  personalWorkspaceId,
} from "@do-computer/protocol";
import type { ActorHost, AppDatabase } from "@do-computer/runtime";
import { fileBlobs, NodeActorNamespace, openNodeAppDatabase } from "@do-computer/runtime/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "./auth.ts";
import { forgetWorkspaceSignIns, modelAccessDirectory } from "./model-access-directory.ts";
import { readConfig } from "./platform.ts";
import { migrateAppDatabase } from "./schema.ts";

/** What stands in for the platform: a real database, and real actors keeping the sign-ins. */
const world = vi.hoisted(() => ({
  db: undefined as unknown,
  modelAccess: undefined as unknown,
  env: {} as Record<string, string>,
}));

vi.mock("#platform", () => ({
  getPlatform: () => ({
    target: "node",
    config: readConfig(world.env),
    db: world.db,
    modelAccess: world.modelAccess,
  }),
}));

const {
  answerModelLogin,
  getModelLogin,
  listModelProviders,
  removeModelSignInsOf,
  signOutOfModelProvider,
  startModelLogin,
} = await import("./model-access.ts");
const { defaultModelIn, listModels, workspaceModels } = await import("./models.ts");
const { defaultModelFor, updateSettings } = await import("./settings.ts");
const { createWorkspace } = await import("./teams.ts");

const HOUSEHOLD = HOUSEHOLD_WORKSPACE_ID;

const person = (id: string): SessionUser =>
  ({
    id,
    name: id[0]!.toUpperCase() + id.slice(1),
    email: `${id}@example.com`,
    emailVerified: true,
  }) as SessionUser;
const sawyer = person("sawyer");
const maya = person("maya");
const jon = person("jon");
/** Someone with an account here who is not in Household. */
const ola = person("ola");
const stranger = person("stranger");

const ids = (models: ModelOption[]) => models.map((option) => option.id);

let app: AppDatabase;
let directory: string;
let namespace: NodeActorNamespace;
let team: string;

/** Actors over the files the sign-ins are kept in, each made by `factory`. */
const actors = (factory: ConstructorParameters<typeof NodeActorNamespace>[0]["factory"]) =>
  new NodeActorNamespace({
    directory: join(directory, "model-access"),
    blobs: () => fileBlobs(join(directory, "blobs")),
    factory,
  });

/**
 * The keepers of sign-ins, over the providers pi really has, each with every way it has of
 * signing in: keeping a key for one needs no network.
 */
const keepers = () => actors((host) => createModelAccessActor(host, { loginMethods }));

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "dc-model-access-web-"));
  ({ app } = openNodeAppDatabase(join(directory, "app.sqlite")));
  await migrateAppDatabase(app);
  await app.run("CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT, email TEXT, image TEXT)");
  for (const who of [sawyer, maya, jon, ola]) {
    await app.run("INSERT INTO user (id, name, email) VALUES (?, ?, ?)", who.id, who.name, who.email);
  }
  namespace = keepers();
  world.db = app;
  world.modelAccess = namespace;
  world.env = {};
  // Household, of which Sawyer is the owner, Maya an admin and Jon a member, and Sawyer's team,
  // with the same two in it.
  await app.run(
    "INSERT INTO dc_workspaces (id, name, color, created_by, created_at) VALUES (?, 'Household', 'moss', ?, 0)",
    HOUSEHOLD,
    sawyer.id,
  );
  team = await createWorkspace(app, { ...sawyer, image: null } as never, { name: "Team" });
  for (const [workspaceId, who, role] of [
    [HOUSEHOLD, sawyer, "owner"],
    [HOUSEHOLD, maya, "admin"],
    [HOUSEHOLD, jon, "member"],
    [team, maya, "admin"],
    [team, jon, "member"],
  ] as const) {
    await app.run(
      "INSERT INTO dc_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, 0)",
      workspaceId,
      who.id,
      role,
    );
  }
});

afterEach(async () => {
  await namespace.close().catch(() => {});
});

const post = (body?: unknown) =>
  new Request("http://app/", {
    method: "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const withKey = () => post({ providerId: "anthropic", type: "api_key" });

/** Sign a workspace in to the provider with a key, as `who`. */
async function signIn(who: SessionUser, workspaceId: string) {
  const started = await startModelLogin(who, withKey(), workspaceId);
  expect(started.status).toBe(201);
  const { login } = (await started.json()) as { login: ModelLogin };
  const answered = await answerModelLogin(
    who,
    post({ promptId: login.prompt!.id, value: "sk-ant-test" }),
    workspaceId,
    login.id,
  );
  expect(((await answered.json()) as { login: ModelLogin }).login.status).toBe("done");
  return login;
}

const signedIn = async (who: SessionUser, workspaceId: string) =>
  ((await (await listModelProviders(who, workspaceId)).json()) as ModelProvidersState).providers.find(
    (provider) => provider.id === "anthropic",
  )!.signedIn;

describe("signing the household in to a model provider", () => {
  it("is for Household's admins, and refused for every other workspace", async () => {
    for (const response of [
      await listModelProviders(stranger, HOUSEHOLD),
      await startModelLogin(stranger, withKey(), HOUSEHOLD),
      await signOutOfModelProvider(stranger, HOUSEHOLD, "anthropic"),
      await listModelProviders(maya, personalWorkspaceId(sawyer.id)),
    ]) {
      expect(response.status).toBe(404);
    }
    // Someone in Household sees what it is signed in to, and cannot change it.
    expect(await signedIn(jon, HOUSEHOLD)).toBeNull();
    const member = await startModelLogin(jon, withKey(), HOUSEHOLD);
    expect(member.status).toBe(403);
    expect(((await member.json()) as { error: string }).error).toContain("Household admin");
    // Any other workspace has no sign-ins of its own, whoever asks.
    for (const [who, workspaceId] of [
      [sawyer, team],
      [maya, team],
      [sawyer, personalWorkspaceId(sawyer.id)],
      [ola, personalWorkspaceId(ola.id)],
    ] as const) {
      const refused = await startModelLogin(who, withKey(), workspaceId);
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { error: string }).error).toContain("Janet Prime's settings");
    }
    expect((await signOutOfModelProvider(sawyer, team, "anthropic")).status).toBe(403);
    // It is offered nothing to sign in to, and has nothing.
    const listed = (await (await listModelProviders(sawyer, team)).json()) as ModelProvidersState;
    expect(listed.providers).toEqual([]);
  });

  it("can be done by any admin, whose sign-in only they can finish", async () => {
    const started = await startModelLogin(sawyer, withKey(), HOUSEHOLD);
    const { login } = (await started.json()) as { login: ModelLogin };
    // Maya is an admin as well, and it is still not hers to read or to answer.
    const read = await getModelLogin(maya, new Request("http://app/"), HOUSEHOLD, login.id);
    expect(read.status).toBe(404);
    const answered = await answerModelLogin(
      maya,
      post({ promptId: login.prompt!.id, value: "sk-maya" }),
      HOUSEHOLD,
      login.id,
    );
    expect(answered.status).toBe(404);
    expect(await signedIn(jon, HOUSEHOLD)).toBeNull();

    await signIn(maya, HOUSEHOLD);
    expect(await signedIn(jon, HOUSEHOLD)).toMatchObject({ type: "api_key", by: "Maya" });
  });

  it("is undone by an admin, and by whoever signed in leaving", async () => {
    await signIn(maya, HOUSEHOLD);
    expect((await signOutOfModelProvider(jon, HOUSEHOLD, "anthropic")).status).toBe(403);
    expect(await signedIn(jon, HOUSEHOLD)).not.toBeNull();
    expect((await signOutOfModelProvider(sawyer, HOUSEHOLD, "anthropic")).status).toBe(200);
    expect(await signedIn(jon, HOUSEHOLD)).toBeNull();
    expect((await signOutOfModelProvider(sawyer, HOUSEHOLD, "anthropic")).status).toBe(404);

    await signIn(maya, HOUSEHOLD);
    await removeModelSignInsOf(jon.id, HOUSEHOLD);
    expect(await signedIn(sawyer, HOUSEHOLD)).not.toBeNull();
    await removeModelSignInsOf(maya.id, HOUSEHOLD);
    expect(await signedIn(sawyer, HOUSEHOLD)).toBeNull();
  });
});

describe("the models of a workspace", () => {
  const listed = async (who: SessionUser, query = "") => listModels(who, new Request(`http://app/api/models${query}`));

  it("are the deployment's, and the household's for Household and its members' own workspaces", async () => {
    expect(ids(await workspaceModels(HOUSEHOLD))).toEqual(["echo/echo-1"]);
    await signIn(sawyer, HOUSEHOLD);
    const inHousehold = ids(await workspaceModels(HOUSEHOLD));
    expect(inHousehold.slice(0, 3)).toEqual([
      "echo/echo-1",
      "anthropic/claude-sonnet-5-5",
      "anthropic/claude-opus-5-5",
    ]);
    // A member's own workspace runs on them too. Another team, and someone not in Household, do not.
    expect(ids(await workspaceModels(personalWorkspaceId(jon.id)))).toEqual(inHousehold);
    expect(ids(await workspaceModels(team))).toEqual(["echo/echo-1"]);
    expect(ids(await workspaceModels(personalWorkspaceId(ola.id)))).toEqual(["echo/echo-1"]);

    const inTeam = await listed(maya, `?workspaceId=${encodeURIComponent(team)}`);
    expect(ids(((await inTeam.json()) as { models: ModelOption[] }).models)).toEqual(["echo/echo-1"]);
    expect((await listed(stranger, `?workspaceId=${encodeURIComponent(HOUSEHOLD)}`)).status).toBe(404);
    // With no workspace named: every model a person could choose somewhere.
    const forJon = ((await (await listed(jon)).json()) as { models: ModelOption[] }).models;
    expect(ids(forJon)).toEqual(inHousehold);
    const forOla = ((await (await listed(ola)).json()) as { models: ModelOption[] }).models;
    expect(ids(forOla)).toEqual(["echo/echo-1"]);

    // Someone who leaves Household leaves its sign-ins behind.
    await app.run("DELETE FROM dc_members WHERE workspace_id = ? AND user_id = ?", HOUSEHOLD, jon.id);
    expect(ids(await workspaceModels(personalWorkspaceId(jon.id)))).toEqual(["echo/echo-1"]);
  });

  it("decide what a new agent there starts on", async () => {
    const own = personalWorkspaceId(jon.id);
    // A deployment with no key has only its echo, until the household signs in to something real.
    expect(await defaultModelIn(own)).toBe("echo/echo-1");
    await signIn(sawyer, HOUSEHOLD);
    expect(await defaultModelIn(own)).toBe("anthropic/claude-sonnet-5-5");
    expect(await defaultModelIn(team)).toBe("echo/echo-1");

    // A person's own choice holds where it can be had, and gives way where it cannot.
    const patch = (who: SessionUser, model: string) =>
      updateSettings(
        who,
        new Request("http://app/", {
          method: "PATCH",
          body: JSON.stringify({ defaultModel: model }),
        }),
      );
    expect((await patch(jon, "anthropic/claude-haiku-5-5")).status).toBe(200);
    expect(await defaultModelFor(jon.id, own)).toBe("anthropic/claude-haiku-5-5");
    expect(await defaultModelFor(jon.id, team)).toBe("echo/echo-1");
    expect((await patch(jon, "nobody/has-this")).status).toBe(400);
    // Someone who is in no workspace that offers a model cannot choose it.
    expect((await patch(ola, "anthropic/claude-haiku-5-5")).status).toBe(400);
  });

  it("leave the deployment's own default alone where it has a key", async () => {
    world.env = { OPENROUTER_API_KEY: "sk-or-test" };
    vi.resetModules();
    const fresh = await import("./models.ts");
    await signIn(sawyer, HOUSEHOLD);
    expect(await fresh.defaultModelIn(HOUSEHOLD)).toBe("openrouter/anthropic/claude-haiku-5.5");
    const models = await fresh.workspaceModels(HOUSEHOLD);
    expect(models[0]!.id).toBe("openrouter/anthropic/claude-haiku-5.5");
    expect(models.some((option) => option.id === "anthropic/claude-sonnet-5-5")).toBe(true);
  });
});

/** What an OpenAI-compatible server was asked: where, with which key, and for which model. */
type Asked = { path: string; authorization: string | undefined; model: string | undefined };

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
});

const bodyOf = async (request: IncomingMessage): Promise<string> => {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text;
};

/**
 * A server that answers as an OpenAI-compatible one does, such as CLIProxyAPI: its models, and a
 * streamed reply that names the model it was asked for. Only with `key`.
 */
async function fakeEndpoint(key: string): Promise<{ url: string; asked: Asked[] }> {
  const asked: Asked[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const text = await bodyOf(request);
      const model = text === "" ? undefined : (JSON.parse(text) as { model?: string }).model;
      asked.push({ path: request.url ?? "", authorization: request.headers.authorization, model });
      if (request.headers.authorization !== `Bearer ${key}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Invalid API key" } }));
      } else if (request.method === "GET" && request.url === "/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "house-small" }, { id: "house-large" }] }));
      } else if (request.method === "POST" && request.url === "/v1/chat/completions") {
        const chunk = (delta: object, finish: string | null) =>
          `data: ${JSON.stringify({
            id: "reply-1",
            object: "chat.completion.chunk",
            created: 0,
            model,
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          chunk({ role: "assistant", content: `${model} says hello` }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
        );
      } else {
        response.writeHead(404).end();
      }
    })();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, asked };
}

describe("a Janet of the household", () => {
  const prompt = { messages: [{ role: "user" as const, content: "hello", timestamp: 0 }] };

  it("runs on the household's endpoint from a member's own workspace, and nowhere else", async () => {
    const endpoint = await fakeEndpoint("sk-house");
    const started = await startModelLogin(sawyer, post({ providerId: "custom", type: "api_key" }), HOUSEHOLD);
    let { login } = (await started.json()) as { login: ModelLogin };
    for (const value of [endpoint.url, "sk-house"]) {
      const answered = await answerModelLogin(sawyer, post({ promptId: login.prompt!.id, value }), HOUSEHOLD, login.id);
      ({ login } = (await answered.json()) as { login: ModelLogin });
    }
    expect(login.status).toBe("done");

    for (const [id, owner, workspaceId] of [
      ["janet-jon", jon, personalWorkspaceId(jon.id)],
      ["janet-ola", ola, personalWorkspaceId(ola.id)],
      ["janet-team", jon, team],
    ] as const) {
      await app.run(
        "INSERT INTO dc_agents (id, owner_id, created_at, workspace_id) VALUES (?, ?, 0, ?)",
        id,
        owner.id,
        workspaceId,
      );
    }
    const signIns = modelAccessDirectory(app, namespace);
    const janet = (agentId: string) => {
      const { models } = createAgentModels({}, { workspace: workspaceCredentials(() => signIns(agentId)) });
      return models.completeSimple(models.getModel("custom", "house-small")!, prompt);
    };

    expect((await janet("janet-jon")).content).toEqual([{ type: "text", text: "house-small says hello" }]);
    expect(endpoint.asked.at(-1)).toEqual({
      path: "/v1/chat/completions",
      authorization: "Bearer sk-house",
      model: "house-small",
    });
    expect(ids(await workspaceModels(personalWorkspaceId(jon.id)))).toContain("custom/house-small");

    const calls = endpoint.asked.length;
    for (const agentId of ["janet-ola", "janet-team"]) {
      expect(await signIns(agentId)).toBeUndefined();
      expect((await janet(agentId)).stopReason).toBe("error");
    }
    expect(endpoint.asked).toHaveLength(calls);

    // Moved into Household, a Janet runs on its sign-ins as it is.
    await app.run("UPDATE dc_agents SET workspace_id = ? WHERE id = 'janet-team'", HOUSEHOLD);
    expect((await janet("janet-team")).content).toEqual([{ type: "text", text: "house-small says hello" }]);
    // So does one moved into the own workspace of someone in Household, whoever made it.
    await app.run("UPDATE dc_agents SET workspace_id = ? WHERE id = 'janet-ola'", personalWorkspaceId(jon.id));
    expect((await janet("janet-ola")).content).toEqual([{ type: "text", text: "house-small says hello" }]);
  });
});

describe("the sign-ins workspaces kept for themselves before", () => {
  /** An actor that keeps a sign-in and something else, as one did before, and counts what is left. */
  const kept = (host: ActorHost) => ({
    async fetch(request: Request) {
      await host.sql.exec(
        "CREATE TABLE IF NOT EXISTS dc_model_credentials (provider TEXT PRIMARY KEY, json TEXT NOT NULL, by_id TEXT, by_name TEXT, at INTEGER NOT NULL) STRICT",
      );
      await host.sql.exec("CREATE TABLE IF NOT EXISTS dc_other (value TEXT NOT NULL) STRICT");
      if (request.method === "POST") {
        await host.sql.run(
          "INSERT INTO dc_model_credentials (provider, json, by_id, by_name, at) VALUES ('anthropic', ?, NULL, NULL, 0)",
          JSON.stringify({ type: "api_key", key: "sk-old" }),
        );
        await host.sql.run("INSERT INTO dc_other (value) VALUES ('kept')");
      }
      const count = async (table: string) =>
        (await host.sql.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))?.n;
      return Response.json({ signIns: await count("dc_model_credentials"), other: await count("dc_other") });
    },
    async alarm() {},
  });

  it("are let go of by every workspace but Household when the server starts, and the rest stays", async () => {
    await namespace.close();
    const everyone = [personalWorkspaceId(sawyer.id), personalWorkspaceId(ola.id), team, HOUSEHOLD];
    const before = actors(kept);
    for (const name of everyone) await before.get(name).fetch(new Request("http://models/", { method: "POST" }));
    await before.close();

    namespace = keepers();
    await forgetWorkspaceSignIns(app, namespace);
    await namespace.close();

    const after = actors(kept);
    const left = [];
    for (const name of everyone) {
      left.push([name, await (await after.get(name).fetch(new Request("http://models/"))).json()]);
    }
    await after.close();
    expect(left).toEqual(everyone.map((name) => [name, { signIns: name === HOUSEHOLD ? 1 : 0, other: 1 }]));
    namespace = keepers();
  });
});

describe("what the deployment itself is signed in to", () => {
  const SERVER = "deployment";

  it("is for those its settings name to change, and nobody else", async () => {
    // Nobody is named: not even the owner of Household has a say in it.
    expect((await listModelProviders(sawyer, SERVER)).status).toBe(404);
    world.env = { DC_ADMIN_EMAILS: "Sawyer@Example.com, someone@else.example" };
    expect((await listModelProviders(sawyer, SERVER)).status).toBe(200);
    for (const response of [
      await listModelProviders(maya, SERVER),
      await startModelLogin(maya, withKey(), SERVER),
      await signOutOfModelProvider(maya, SERVER, "anthropic"),
    ]) {
      expect(response.status).toBe(404);
    }
    // Where anyone can make an account, the address has to be known to be theirs.
    world.env = { ...world.env, DC_SIGNUP: "open" };
    expect((await listModelProviders(sawyer, SERVER)).status).toBe(200);
    const unproven = { ...sawyer, emailVerified: false };
    expect((await listModelProviders(unproven, SERVER)).status).toBe(404);
  });

  it("is offered to every workspace as the deployment's own", async () => {
    world.env = { DC_ADMIN_EMAILS: sawyer.email };
    expect(await defaultModelIn(team)).toBe("echo/echo-1");
    await signIn(sawyer, SERVER);
    expect(await signedIn(sawyer, SERVER)).toMatchObject({ type: "api_key", by: "Sawyer" });

    // In a team and in one's own workspace alike, with no echo beside a real model.
    for (const workspace of [team, personalWorkspaceId(ola.id), HOUSEHOLD]) {
      const models = await workspaceModels(workspace);
      expect(ids(models).slice(0, 2)).toEqual(["anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5"]);
      expect(ids(models)).not.toContain("echo/echo-1");
      // Nobody's sign-in, as far as a workspace can tell: they are simply there.
      expect(models.every((option) => option.signIn === undefined)).toBe(true);
      expect(await defaultModelIn(workspace)).toBe("anthropic/claude-sonnet-5-5");
    }
    // The household, signed in to the same provider, runs those models on its own account.
    await signIn(maya, HOUSEHOLD);
    const inHousehold = await workspaceModels(personalWorkspaceId(jon.id));
    expect(inHousehold.find((option) => option.id === "anthropic/claude-sonnet-5-5")?.signIn).toEqual({
      subscription: false,
      by: "Maya",
    });

    expect((await signOutOfModelProvider(sawyer, SERVER, "anthropic")).status).toBe(200);
    expect(ids(await workspaceModels(personalWorkspaceId(ola.id)))).toEqual(["echo/echo-1"]);
  });

  it("offers only the models the deployment names, and the household's own in full", async () => {
    world.env = {
      DC_ADMIN_EMAILS: sawyer.email,
      DC_MODELS: "anthropic/claude-haiku-5-5, anthropic/claude-sonnet-5-5",
    };
    vi.resetModules();
    const fresh = await import("./models.ts");
    await signIn(sawyer, SERVER);
    const own = personalWorkspaceId(jon.id);
    // In the order the deployment names them, the first being what new agents start on.
    expect(ids(await fresh.workspaceModels(own))).toEqual([
      "anthropic/claude-haiku-5-5",
      "anthropic/claude-sonnet-5-5",
    ]);
    expect(await fresh.defaultModelIn(own)).toBe("anthropic/claude-haiku-5-5");
    // What the household signs in to itself is all there.
    await signIn(maya, HOUSEHOLD);
    expect(ids(await fresh.workspaceModels(own))).toContain("anthropic/claude-opus-5-5");
  });
});
