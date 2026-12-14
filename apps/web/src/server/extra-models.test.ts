import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelAccessActor, DEPLOYMENT_MODEL_ACCESS, loginMethods } from "@do-computer/agent";
import {
  HOUSEHOLD_WORKSPACE_ID,
  type ModelLogin,
  type ModelProvidersState,
  personalWorkspaceId,
} from "@do-computer/protocol";
import type { AppDatabase } from "@do-computer/runtime";
import { fileBlobs, NodeActorNamespace, openNodeAppDatabase } from "@do-computer/runtime/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "./auth.ts";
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

const { answerModelLogin, listModelProviders, startModelLogin } = await import("./model-access.ts");
const { deploymentModels, offersModel, workspaceModels } = await import("./models.ts");
const { everyoneIsAdmin } = await import("./passwords-directory.ts");

const HOUSEHOLD = HOUSEHOLD_WORKSPACE_ID;

/** A model no provider's list has, as a deployment's settings would name it. */
const ADDED = "anthropic/claude-new-1";
const ENV = {
  DC_EXTRA_MODELS: `${ADDED}[1m]=claude-opus-5-5`,
  DC_ADMIN_EMAILS: "sawyer@example.com, maya@example.com",
};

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

let app: AppDatabase;
let namespace: NodeActorNamespace;

beforeEach(async () => {
  const directory = mkdtempSync(join(tmpdir(), "dc-extra-models-web-"));
  ({ app } = openNodeAppDatabase(join(directory, "app.sqlite")));
  await migrateAppDatabase(app);
  await app.run("CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT, email TEXT, image TEXT, emailVerified INTEGER)");
  for (const who of [sawyer, maya, jon]) {
    await app.run("INSERT INTO user (id, name, email, emailVerified) VALUES (?, ?, ?, 1)", who.id, who.name, who.email);
  }
  world.db = app;
  world.env = { ...ENV };
  const config = readConfig(world.env);
  namespace = new NodeActorNamespace({
    directory: join(directory, "model-access"),
    blobs: () => fileBlobs(join(directory, "blobs")),
    // As the platform makes them: the providers pi really has, and the models the settings add.
    // Every way of signing in to each is offered, since keeping a key needs no network.
    factory: (host) =>
      createModelAccessActor(host, {
        extraModels: config.extraModels,
        showsExtraModels: () => everyoneIsAdmin(app, config, host.name),
        loginMethods,
      }),
  });
  world.modelAccess = namespace;
  // Household, of the two who look after the deployment.
  await app.run(
    "INSERT INTO dc_workspaces (id, name, color, created_by, created_at) VALUES (?, 'Household', 'moss', ?, 0)",
    HOUSEHOLD,
    sawyer.id,
  );
  for (const [who, role] of [
    [sawyer, "owner"],
    [maya, "admin"],
  ] as const) {
    await app.run(
      "INSERT INTO dc_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, 0)",
      HOUSEHOLD,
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

/** Sign a workspace in to Anthropic with a key, as `who`. Keeping a key needs no network. */
async function signIn(who: SessionUser, workspaceId: string) {
  const started = await startModelLogin(who, post({ providerId: "anthropic", type: "api_key" }), workspaceId);
  expect(started.status).toBe(201);
  const { login } = (await started.json()) as { login: ModelLogin };
  const answered = await answerModelLogin(
    who,
    post({ promptId: login.prompt!.id, value: "sk-ant-test" }),
    workspaceId,
    login.id,
  );
  expect(((await answered.json()) as { login: ModelLogin }).login.status).toBe("done");
}

const counted = async (who: SessionUser, workspaceId: string) =>
  ((await (await listModelProviders(who, workspaceId)).json()) as ModelProvidersState).providers.find(
    (provider) => provider.id === "anthropic",
  )!.signedIn!.models;

const ids = async (workspaceId: string) => (await workspaceModels(workspaceId)).map((option) => option.id);

describe("a model the deployment's settings add", () => {
  it("is read from DC_EXTRA_MODELS", () => {
    expect(readConfig({}).extraModels).toEqual([]);
    expect(readConfig({ DC_EXTRA_MODELS: `${ADDED}[1m] , openrouter/acme/new-2,` }).extraModels).toEqual([
      `${ADDED}[1m]`,
      "openrouter/acme/new-2",
    ]);
  });

  it("is offered where everyone in Household looks after the deployment", async () => {
    // Not before Household is signed in to anything.
    expect(await offersModel(ADDED, HOUSEHOLD)).toBe(false);
    await signIn(sawyer, HOUSEHOLD);
    const offered = (await workspaceModels(HOUSEHOLD)).find((option) => option.id === ADDED);
    const opus = (await workspaceModels(HOUSEHOLD)).find((option) => option.id === "anthropic/claude-opus-5-5")!;
    // Named as it was written, holding a million tokens, and otherwise as the model it names.
    expect(offered).toEqual({
      ...opus,
      id: ADDED,
      name: "claude-new-1",
      contextWindow: 1_000_000,
      recommended: undefined,
    });
    // Their own workspaces run on Household's sign-ins, and are offered it too.
    expect(await offersModel(ADDED, personalWorkspaceId(sawyer.id))).toBe(true);
    expect(await offersModel(ADDED, personalWorkspaceId(maya.id))).toBe(true);
  });

  it("is not shown once someone else is in Household", async () => {
    await signIn(sawyer, HOUSEHOLD);
    const before = await ids(HOUSEHOLD);
    const all = await counted(sawyer, HOUSEHOLD);
    await app.run(
      "INSERT INTO dc_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'member', 0)",
      HOUSEHOLD,
      jon.id,
    );
    // What the household's Janets run on, that person sees.
    for (const workspaceId of [HOUSEHOLD, personalWorkspaceId(jon.id), personalWorkspaceId(sawyer.id)]) {
      expect(await offersModel(ADDED, workspaceId)).toBe(false);
    }
    expect(await counted(jon, HOUSEHOLD)).toBe(all - 1);
    // Everything else the provider has is offered to them as it is to an admin.
    expect(await ids(personalWorkspaceId(jon.id))).toEqual(before.filter((id) => id !== ADDED));

    // The moment the other person leaves, Household is one of admins alone.
    await app.run("DELETE FROM dc_members WHERE workspace_id = ? AND user_id = ?", HOUSEHOLD, jon.id);
    expect(await offersModel(ADDED, HOUSEHOLD)).toBe(true);
  });

  it("is not offered by the deployment's own sign-in, which is everyone's", async () => {
    await signIn(sawyer, DEPLOYMENT_MODEL_ACCESS);
    const offered = (await deploymentModels()).options.map((option) => option.id);
    expect(offered).toContain("anthropic/claude-opus-5-5");
    expect(offered).not.toContain(ADDED);
    // Not to an admin either, until Household is signed in.
    expect(await offersModel(ADDED, personalWorkspaceId(sawyer.id))).toBe(false);
  });
});
