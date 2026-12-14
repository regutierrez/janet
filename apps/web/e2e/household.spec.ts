import assert from "node:assert/strict";
import type { Page } from "@playwright/test";
import { AgentList, CreatedAgent, WorkspacesState } from "@do-computer/protocol/requests";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, test } from "./fixtures.ts";
import { composer, observeChat, owner, signUp } from "./helpers.ts";

test.use({ settings: { DC_SECRETS: "on", DC_SECRET_KINDS: "passwords,cards" } });

const household = "/api/workspaces/household";
const prime = "/api/agents/janet-prime";
const setup = { data: { workspaceId: "household", prime: true } };
const maya = { ...owner, name: "Maya", email: "maya@example.com" };

const readWorkspaces = Schema.decodeUnknownPromise(WorkspacesState);
const readAgent = Schema.decodeUnknownPromise(CreatedAgent);

const readChat = Schema.decodeUnknownPromise(
  Schema.Struct({
    messages: Schema.Array(
      Schema.Struct({
        role: Schema.Literals(["notice", "user", "assistant"]),
        author: Schema.optionalKey(Schema.Struct({ name: Schema.String })),
      }),
    ),
  }),
);

const readInvitation = Schema.decodeUnknownPromise(
  Schema.Struct({ invitations: Schema.Array(Schema.Struct({ link: Schema.String })) }),
);

const readComputers = Schema.decodeUnknownPromise(
  Schema.Struct({ computers: Schema.Array(Schema.Struct({ id: Schema.String, workspaceId: Schema.String })) }),
);

const readAccount = Schema.decodeUnknownPromise(Schema.Struct({ user: Schema.Struct({ id: Schema.String }) }));

async function workspaces(page: Page) {
  const response = await page.request.get("/api/workspaces");
  expect(response.status()).toBe(200);
  const state = await readWorkspaces(await response.json());

  return state.workspaces;
}

async function say(page: Page, text: string) {
  await composer(page).fill(text);
  await composer(page).press("Enter");
}

test("Household is invitation-only, and a member can use but not configure Prime", async ({
  page,
  browser,
  baseURL,
}) => {
  await page.addInitScript(() => localStorage.setItem("dc-chat-list", "open"));
  await signUp(page);
  await page.waitForURL(/\/a\/[^/]+\/c\/\d+/);
  const privatePath = new URL(page.url()).pathname;
  const privateId = privatePath.split("/")[2];
  expect(await workspaces(page)).toMatchObject([
    { kind: "personal" },
    { id: "household", name: "Household", role: "owner" },
  ]);

  const rejected = await page.request.post("/api/workspaces", {
    data: { name: "Not created", agentIds: [privateId], invite: { who: [maya.email], role: "owner" } },
  });

  expect(rejected.status()).toBe(400);
  const remaining = await workspaces(page);
  const listed = await Schema.decodeUnknownPromise(AgentList)(await (await page.request.get("/api/agents")).json());

  expect(remaining).toHaveLength(2);
  expect(listed.agents.find((agent) => agent.id === privateId)?.workspaceId).toBe(remaining[0]?.id);
  const mine = "/api/agents/" + privateId;
  expect((await page.request.patch(mine, { data: { name: "Janet Prime" } })).status()).toBe(200);
  expect((await page.request.post(mine + "/move", { data: { workspaceId: "household" } })).status()).toBe(409);
  expect((await page.request.patch(mine, { data: { name: "Pip" } })).status()).toBe(200);
  await page.goto("/w/household");
  await page.getByRole("main").getByRole("button", { name: "Set up Janet Prime", exact: true }).click();
  await page.waitForURL(/\/a\/janet-prime\/c\/\d+$/);
  const path = new URL(page.url()).pathname;
  const chat = prime + "/chats/" + path.split("/").at(-1);

  const messages = async () => {
    const state = await readChat(await (await page.request.get(chat)).json());

    return state.messages.filter((entry) => entry.role !== "notice");
  };

  const state = await readAgent(await (await page.request.get(prime)).json());
  expect(state.agent).toMatchObject({ name: "Janet Prime", hatched: true, id: "janet-prime" });
  expect((await page.request.post("/api/agents", setup)).status()).toBe(409);
  expect((await page.request.patch(prime, { data: { name: "Other" } })).status()).toBe(409);
  expect((await page.request.delete(prime)).status()).toBe(403);
  expect(
    (
      await page.request.post(prime + "/move", {
        data: { workspaceId: (await workspaces(page))[0]?.id },
      })
    ).status(),
  ).toBe(403);
  const context = await browser.newContext({ baseURL });
  const partner = await context.newPage();

  const invite = await page.request.post(household + "/invitations", {
    data: { who: [maya.email] },
  });

  expect(invite.status()).toBe(201);
  const sent = await readInvitation(await invite.json());
  const token = sent.invitations.at(0)?.link.split("/").at(-1);
  expect(token).toBeTruthy();
  expect((await partner.request.post("/api/auth/sign-up/email", { data: maya })).status()).toBe(200);
  expect(await workspaces(partner)).toMatchObject([{ kind: "personal" }]);
  expect((await partner.request.get(prime)).status()).toBe(404);
  expect((await partner.request.post("/api/invitations/" + token + "/accept")).status()).toBe(200);
  expect(await workspaces(partner)).toMatchObject([{ kind: "personal" }, { id: "household", role: "member" }]);
  expect((await partner.request.get("/api/agents/" + privateId)).status()).toBe(404);
  expect((await partner.request.post("/api/agents", setup)).status()).toBe(403);
  expect((await partner.request.patch(prime, { data: { soul: "Changed" } })).status()).toBe(403);
  expect((await partner.request.put(prime + "/slack", { data: {} })).status()).toBe(403);
  expect((await partner.request.delete(prime + "/slack")).status()).toBe(403);

  for (const endpoint of ["/connectors", "/skills/install", "/secrets/1"]) {
    expect((await partner.request.post(prime + endpoint, { data: {} })).status(), endpoint).toBe(403);
  }

  expect((await partner.request.post(household + "/model-logins", { data: {} })).status()).toBe(403);

  for (const endpoint of ["/passwords", "/cards"]) {
    expect((await page.request.get(household + endpoint)).status()).toBe(200);
    expect((await partner.request.get(household + endpoint)).status()).toBe(404);
    expect((await partner.request.post(household + endpoint, { data: {} })).status()).toBe(404);
  }

  const computers = await readComputers(await (await partner.request.get("/api/computers")).json());
  const computer = computers.computers.find((entry) => entry.workspaceId === "household");
  assert.ok(computer, "Household should have a computer");
  const grant = "/api/computers/" + computer.id + "/agents/janet-prime";
  expect((await partner.request.put(grant)).status()).toBe(403);
  expect((await partner.request.delete(grant)).status()).toBe(403);
  await partner.goto(path);
  await expect(composer(partner)).toHaveAttribute("placeholder", "Talk to people or @Janet");
  await expect(page.getByRole("button", { name: "Janet Prime: pages and settings", exact: true })).toBeVisible();
  const memberMenu = partner.getByRole("button", { name: "Janet Prime: pages", exact: true });
  await memberMenu.click();
  await expect(partner.getByRole("menuitem", { name: "Janet Prime's settings" })).toHaveCount(0);
  await partner.keyboard.press("Escape");
  await expect(partner.getByRole("button", { name: "Set up Janet Prime" })).toHaveCount(0);
  const first = "Can you pick up milk?";
  const second = "Yes, after work.";
  await say(page, first);
  await expect(partner.getByRole("log").getByText(first, { exact: true })).toBeVisible();
  await say(partner, second);
  await expect(page.getByRole("log").getByText(second, { exact: true })).toBeVisible();
  expect(await messages()).toMatchObject([
    { role: "user", author: { name: owner.name } },
    { role: "user", author: { name: maya.name } },
  ]);
  await say(partner, "@Janet what do we need?");
  await expect(page.getByRole("log").getByText(/You said:.*what do we need/)).toBeVisible();
  await expect
    .poll(async () => (await messages()).map((entry) => entry.role))
    .toEqual(["user", "user", "user", "assistant"]);
  await partner.reload();
  await expect(partner.getByRole("log").getByText(first, { exact: true })).toBeVisible();
  const shared = await partner.request.post("/api/agents", { data: { workspaceId: "household" } });
  expect(shared.status()).toBe(201);
  const { agent } = await readAgent(await shared.json());
  expect((await page.request.get("/api/agents/" + agent.id)).status()).toBe(200);
  expect((await partner.request.patch("/api/agents/" + agent.id, { data: { name: "JanetPrime" } })).status()).toBe(409);
  const sharedAgent = "/api/agents/" + agent.id;
  expect((await partner.request.patch(sharedAgent, { data: { name: "Fern", hatched: true } })).status()).toBe(200);
  await partner.goto("/a/" + agent.id);
  await expect(composer(partner)).toHaveAttribute("placeholder", "Talk to people or @Fern");
  await say(partner, "@Fern remind us what you heard.");
  await expect(partner.getByRole("log").getByText(/You said:.*remind us/)).toBeVisible();
  await partner.goto(path);
  await expect(composer(partner)).toHaveAttribute("placeholder", "Talk to people or @Janet");
  const { user } = await readAccount(await (await partner.request.get("/api/me")).json());
  const member = household + "/members/" + user.id;
  expect((await partner.request.patch(member, { data: { role: "superuser" } })).status()).toBe(403);
  expect((await page.request.patch(member, { data: { role: "superuser" } })).status()).toBe(400);
  expect((await page.request.patch(member, { data: { role: "admin" } })).status()).toBe(200);
  expect((await partner.request.patch(prime, { data: { tagline: "Family assistant" } })).status()).toBe(200);
  expect((await partner.request.get(household + "/passwords")).status()).toBe(200);
  const ready = await Effect.runPromise(Deferred.make<void>());
  await partner.routeWebSocket("**/api/presence/household", async (socket) => {
    await Effect.runPromise(Deferred.await(ready));
    socket.connectToServer();
  });
  await partner.reload();
  await expect(partner.getByRole("button", { name: "Janet Prime: pages and settings", exact: true })).toBeVisible();
  expect((await page.request.patch(member, { data: { role: "member" } })).status()).toBe(200);
  expect((await partner.request.patch(prime, { data: { tagline: "Changed" } })).status()).toBe(403);
  await Effect.runPromise(Deferred.succeed(ready, undefined));
  await expect(memberMenu).toBeVisible();
  const expectDisconnected = await observeChat(partner, path, true);
  expect((await page.request.delete(member)).status()).toBe(200);
  await expectDisconnected();
  expect((await partner.request.get(chat)).status()).toBe(404);
  await context.close();
});
