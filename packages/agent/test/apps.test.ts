import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AddConnectorRequest,
  type ApprovalsState,
  type AppsAccess,
  type ChatState,
  type ChatSummary,
  type ConnectorResult,
  type ConnectorSummary,
  JANET_PRIME_ID,
  type ToolPart,
} from "@do-computer/protocol";
import { fileBlobs, NodeActorNamespace } from "@do-computer/runtime/node";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import {
  APPS_NOT_SHARED,
  CONNECTOR_REDIRECT_HEADER,
  createAgentActor,
  type ExecutorDirectory,
  PRIME_NOT_CONNECTED,
} from "../src/index.ts";
import { quietOnReminder } from "./quiet.ts";

const REDIRECT = "https://app.example/api/connectors/callback";
/** On a private network, as a household's Executor on its tailnet is. */
const ISSUER = "https://100.94.124.248:8443";
const SERVER = `${ISSUER}/mcp`;
const AUTH = `${ISSUER}/api/auth`;
const CODE = "good-code";
const LOOKUPS = ["skills", "search", "describe"];
const ACTS = ["call", "execute", "resume"];
const TOOLS = [...LOOKUPS, ...ACTS].map((name) => ({
  name,
  description: `What ${name} does`,
  inputSchema: { type: "object" },
}));

/**
 * The household's Executor and the sign-in in front of it, as a `fetch` stand-in: an app registers
 * itself, a person signs in, and the server then offers the Executor's six tools. Each refresh
 * hands out a new refresh token and ends the old one, and the access token before it, as a
 * server that rotates them does.
 */
function fakeExecutor() {
  const calls: string[] = [];
  let issued = 0;
  let access: string | undefined;
  let refresh: string | undefined;
  const state = { refreshes: 0 };
  let paused: { started: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
  const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  const issue = () => {
    issued++;
    access = `access-${issued}`;
    refresh = `refresh-${issued}`;
    return json({ access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 });
  };
  const fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.origin !== ISSUER) return json({ error: "unknown host" }, 404);
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return json({ resource: SERVER, authorization_servers: [AUTH], scopes_supported: ["mcp", "offline_access"] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server/api/auth") {
      return json({
        issuer: AUTH,
        authorization_endpoint: `${AUTH}/authorize`,
        token_endpoint: `${AUTH}/token`,
        registration_endpoint: `${AUTH}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["mcp", "offline_access"],
      });
    }
    if (url.pathname === "/api/auth/register" && method === "POST") {
      return json({ ...JSON.parse(String(init?.body)), client_id: "client-1" }, 201);
    }
    if (url.pathname === "/api/auth/token" && method === "POST") {
      const form = new URLSearchParams(String(init?.body));
      if (form.get("grant_type") === "authorization_code") {
        return form.get("code") === CODE ? issue() : json({ error: "invalid_grant" }, 400);
      }
      if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") === refresh) {
        if (paused !== undefined) {
          paused.started.resolve();
          await paused.release.promise;
        }
        state.refreshes++;
        return issue();
      }
      return json({ error: "invalid_grant" }, 400);
    }
    if (url.pathname !== "/mcp") return json({ error: "not_found" }, 404);
    if (access === undefined || new Headers(init?.headers).get("authorization") !== `Bearer ${access}`) {
      return json({ error: "unauthorized" }, 401, {
        "www-authenticate": `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`,
      });
    }
    if (method === "DELETE") return new Response(null, { status: 200 });
    const message = JSON.parse(String(init?.body));
    const result = (value: unknown) => json({ jsonrpc: "2.0", id: message.id, result: value });
    switch (message.method) {
      case "initialize":
        return result({
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fake-executor", version: "2.0.0" },
        });
      case "notifications/initialized":
        return new Response(null, { status: 202 });
      case "tools/list":
        return result({ tools: TOOLS });
      case "tools/call":
        calls.push(message.params.name);
        return result({ content: [{ type: "text", text: `ran ${message.params.name}` }] });
    }
    return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "No" } });
  };
  return {
    fetch,
    calls,
    state,
    /** The access token in use stops working, as one that ran out does. Its refresh token still works. */
    expire: () => {
      access = undefined;
    },
    /** The sign-in is taken back: neither token works any more. */
    revoke: () => {
      access = undefined;
      refresh = undefined;
    },
    /** The access token the server takes now. */
    current: () => access,
    /** Refreshes from now on wait, once they have reached the server, until `release`. */
    pauseRefresh: () => {
      const pause = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
      paused = pause;
      return { started: pause.started.promise, release: () => pause.release.resolve() };
    },
  };
}

const model = () =>
  quietOnReminder(fauxProvider({ provider: "test", models: [{ id: "model" }], tokensPerSecond: 5_000 }));

type World = {
  directory: string;
  namespace: NodeActorNamespace;
  faux: ReturnType<typeof model>;
  executor: ReturnType<typeof fakeExecutor>;
  /** Each time a Janet asked Janet Prime for a token, which Janet. */
  borrowed: string[];
  /** The Janets that are the household's now. */
  household: Set<string>;
};
const worlds: World[] = [];

/**
 * What the app's directory does, over the same actors: Janet Prime's sign-in, reached through its
 * own route, for a Janet that is the household's, and for no other.
 */
function household(world: () => World): ExecutorDirectory {
  const prime = (path: string, body?: unknown) =>
    world()
      .namespace.get(JANET_PRIME_ID)
      .fetch(
        new Request(`http://agent/executor${path}`, {
          method: body === undefined ? "GET" : "POST",
          ...(body === undefined
            ? {}
            : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        }),
      );
  return {
    url: SERVER,
    async status(agentId) {
      if (!world().household.has(agentId)) return undefined;
      const response = await prime("");
      const { connected } = (await response.json()) as { connected?: boolean };
      return { connected: response.ok && connected === true };
    },
    async token(agentId, stale) {
      if (!world().household.has(agentId)) throw new Error(APPS_NOT_SHARED);
      world().borrowed.push(agentId);
      const response = await prime("/token", stale === undefined ? {} : { stale });
      const said = (await response.json()) as { token?: string; error?: string };
      if (!response.ok || said.token === undefined) throw new Error(said.error);
      return said.token;
    },
  };
}

/** `executor` false leaves the deployment without one. `directory` opens the Janets kept there again. */
function open({ executor = true, directory }: { executor?: boolean; directory?: string } = {}): World {
  const kept = directory ?? mkdtempSync(join(tmpdir(), "dc-apps-"));
  const faux = model();
  const models = createModels();
  models.setProvider(faux.provider);
  const fake = fakeExecutor();
  const world: World = {
    directory: kept,
    faux,
    executor: fake,
    borrowed: [],
    // Janet Prime, and one of a member's own.
    household: new Set([JANET_PRIME_ID, "agent-1"]),
    namespace: new NodeActorNamespace({
      directory: join(kept, "actors"),
      blobs: (name) => fileBlobs(join(kept, "blobs", encodeURIComponent(name))),
      factory: (host) =>
        createAgentActor(host, {
          models,
          defaultModel: "test/model",
          modelOptions: [{ id: "test/model", name: "Test", reasoning: false, inputCost: 0, outputCost: 0 }],
          keepAliveMs: 100,
          connectorFetch: fake.fetch,
          appUrl: "https://app.example",
          ...(executor ? { executor: household(() => world) } : {}),
        }),
    }),
  };
  worlds.push(world);
  return world;
}

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.namespace.close().catch(() => {});
});

async function call<T>(
  world: World,
  agent: string,
  path: string,
  method = "GET",
  payload?: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  const response = await world.namespace.get(agent).fetch(
    new Request(`http://actor${path}`, {
      method,
      body: payload === undefined ? undefined : JSON.stringify(payload),
      headers: {
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
    }),
  );
  const result = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(`${response.status}: ${result.error}`);
  return result;
}

const fromApp = { [CONNECTOR_REDIRECT_HEADER]: REDIRECT };
const add = (world: World, agent: string, input: AddConnectorRequest) =>
  call<ConnectorResult & { state?: string }>(world, agent, "/connectors", "POST", input, fromApp);
const connectors = async (world: World, agent: string) =>
  (await call<{ connectors: ConnectorSummary[] }>(world, agent, "/connectors")).connectors;
const access = async (world: World, agent: string) =>
  (await call<{ apps: AppsAccess | null }>(world, agent, "/connectors/apps")).apps;
const rules = async (world: World, agent: string) => (await call<ApprovalsState>(world, agent, "/approvals")).rules;
/** Come back from the sign-in, as the gateway does with the code the service sent. */
const signIn = (world: World, agent: string, id: string) =>
  call<ConnectorResult>(world, agent, `/connectors/${id}/authorize`, "POST", { code: CODE });

async function settled(world: World, agent: string, chatId: string): Promise<ChatState> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const state = await call<ChatState>(world, agent, `/chats/${chatId}`);
    if (!state.busy && state.queued.length === 0 && state.messages.at(-1)?.role === "assistant") return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The chat did not settle");
}

async function say(world: World, agent: string, chatId: string, text: string): Promise<ChatState> {
  await call(world, agent, `/chats/${chatId}/messages`, "POST", { text, requestId: crypto.randomUUID() });
  return settled(world, agent, chatId);
}

async function setup(world: World, agent: string): Promise<ChatSummary> {
  await call(world, agent, "/init", "POST", { ownerId: "user-1" });
  return call<ChatSummary>(world, agent, "/chats/main", "POST", {});
}

/** Janet Prime, set up and signed in to the Executor, and its main chat. */
async function primeSignedIn(world: World): Promise<ChatSummary> {
  const chat = await setup(world, JANET_PRIME_ID);
  const added = await add(world, JANET_PRIME_ID, { apps: true });
  await signIn(world, JANET_PRIME_ID, added.connector.id);
  return chat;
}

const useTool = (name: string, args: Record<string, string | string[]> = {}) => [
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" }),
  fauxAssistantMessage("Done."),
];
const lastTool = (state: ChatState) =>
  state.messages.flatMap((m) => m.parts).findLast((part): part is ToolPart => part.type === "tool")!;

describe("Apps, the household's Executor", () => {
  it("is there only where the deployment names an Executor", async () => {
    const world = open({ executor: false });
    await setup(world, "agent-1");
    expect(await access(world, "agent-1")).toBeNull();
    await expect(add(world, "agent-1", { apps: true })).rejects.toThrow(/no Executor/);
    // Without it, an address on a private network is refused, as for any connector.
    await expect(add(world, "agent-1", { name: "Executor", url: SERVER })).rejects.toThrow(/private network/);
  });

  it("is signed in to by Janet Prime, and used by the household's other Janets without a sign-in", async () => {
    const world = open();
    await setup(world, "agent-1");
    // Until Janet Prime is signed in, there is nothing to use.
    expect(await access(world, "agent-1")).toEqual({ via: "prime", primeConnected: false });
    await expect(add(world, "agent-1", { apps: true })).rejects.toThrow(PRIME_NOT_CONNECTED);
    expect(await connectors(world, "agent-1")).toEqual([]);

    await setup(world, JANET_PRIME_ID);
    expect(await access(world, JANET_PRIME_ID)).toEqual({ via: "own", primeConnected: false });
    const added = await add(world, JANET_PRIME_ID, { apps: true });
    expect(added.connector).toMatchObject({ name: "Apps", kind: "apps", url: SERVER, status: "needs_auth" });
    expect(added.authorizationUrl?.startsWith(`${AUTH}/authorize?`)).toBe(true);
    // It asks before it acts from the moment it is there, signed in to or not.
    expect((await rules(world, JANET_PRIME_ID))[`connector:${added.connector.id}`]).toBe("ask");
    const { connector } = await signIn(world, JANET_PRIME_ID, added.connector.id);
    expect(connector.status).toBe("connected");
    expect(connector.tools.map((tool) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
    expect(await access(world, JANET_PRIME_ID)).toMatchObject({ via: "own", primeConnected: true });

    expect(await access(world, "agent-1")).toEqual({ via: "prime", primeConnected: true });
    const borrowed = await add(world, "agent-1", { apps: true });
    expect(borrowed.authorizationUrl).toBeUndefined();
    expect(borrowed.connector).toMatchObject({ name: "Apps", kind: "apps", url: SERVER, status: "connected" });
    expect(borrowed.connector.tools.map((tool) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
    expect((await rules(world, "agent-1"))[`connector:${borrowed.connector.id}`]).toBe("ask");
    // Asked for again, it is the same one tried again and not a second.
    expect((await add(world, "agent-1", { apps: true })).connector.id).toBe(borrowed.connector.id);
    expect(await connectors(world, "agent-1")).toHaveLength(1);
    // Only the Executor's origin is let through: another address on its network is not.
    await expect(add(world, "agent-1", { name: "Next door", url: "https://100.94.124.249/mcp" })).rejects.toThrow(
      /private network/,
    );
  });

  it("looks things up without asking, and asks before it calls, executes or carries a call on", async () => {
    const world = open();
    await primeSignedIn(world);
    const chat = await setup(world, "agent-1");
    await add(world, "agent-1", { apps: true });

    for (const tool of LOOKUPS) {
      const asked = world.borrowed.length;
      world.faux.setResponses(useTool(`apps__${tool}`));
      const looked = await say(world, "agent-1", chat.id, `${tool} for my mail`);
      expect(lastTool(looked)).toMatchObject({ status: "done", output: `ran ${tool}` });
      // Janet Prime is asked for its token each time, so that what it no longer lends stops at once.
      expect(world.borrowed.length).toBeGreaterThan(asked);
    }
    for (const tool of ACTS) {
      world.faux.setResponses(useTool(`apps__${tool}`));
      const held = await say(world, "agent-1", chat.id, "go on");
      expect(lastTool(held).status).toBe("error");
      expect(lastTool(held).output).toContain("needs the user's approval first (Use Apps)");
    }
    expect(world.executor.calls).toEqual(LOOKUPS);
  });

  it("stops at once for a Janet that leaves the household, and when Janet Prime is no longer signed in", async () => {
    const world = open();
    await primeSignedIn(world);
    const chat = await setup(world, "agent-1");
    await add(world, "agent-1", { apps: true });
    const search = async () => {
      world.faux.setResponses(useTool("apps__search"));
      return lastTool(await say(world, "agent-1", chat.id, "search my mail"));
    };
    expect(await search()).toMatchObject({ status: "done", output: "ran search" });

    world.household.delete("agent-1");
    const left = await search();
    expect(left.status).toBe("error");
    expect(left.output).toContain(APPS_NOT_SHARED);

    world.household.add("agent-1");
    const [lender] = await connectors(world, JANET_PRIME_ID);
    await call(world, JANET_PRIME_ID, `/connectors/${lender!.id}`, "DELETE");
    const signedOut = await search();
    expect(signedOut.status).toBe("error");
    expect(signedOut.output).toContain(PRIME_NOT_CONNECTED);
    // The token it had still works at the Executor, which was never asked with it.
    expect(world.executor.current()).toBe("access-1");
    expect(world.executor.calls).toEqual(["search"]);
  });

  it("swaps a refused token for a fresh one from Janet Prime, which alone refreshes it", async () => {
    const world = open();
    const primeChat = await primeSignedIn(world);
    const chat = await setup(world, "agent-1");
    await add(world, "agent-1", { apps: true });
    expect(world.executor.current()).toBe("access-1");

    world.executor.expire();
    world.faux.setResponses(useTool("apps__search"));
    expect(lastTool(await say(world, "agent-1", chat.id, "search my mail"))).toMatchObject({
      status: "done",
      output: "ran search",
    });
    expect(world.executor.state.refreshes).toBe(1);
    expect(world.executor.current()).toBe("access-2");

    // Janet Prime's own calls take the token it refreshed, and do not refresh it again.
    world.faux.setResponses(useTool("apps__search"));
    expect(lastTool(await say(world, JANET_PRIME_ID, primeChat.id, "search"))).toMatchObject({ status: "done" });
    expect(world.executor.state.refreshes).toBe(1);
  });

  it("forgets a sign-in that was taken back, and says a Household admin must connect apps again", async () => {
    const world = open();
    await primeSignedIn(world);
    const chat = await setup(world, "agent-1");
    await add(world, "agent-1", { apps: true });
    world.executor.revoke();
    world.faux.setResponses(useTool("apps__search"));
    const failed = lastTool(await say(world, "agent-1", chat.id, "search my mail"));
    expect(failed.status).toBe("error");
    expect(failed.output).toContain(PRIME_NOT_CONNECTED);
    expect(await access(world, "agent-1")).toMatchObject({ via: "prime", primeConnected: false });
    expect(await access(world, JANET_PRIME_ID)).toMatchObject({ via: "own", primeConnected: false });
  });

  it("refreshes once when two Janets hand back the same refused token at once", async () => {
    const world = open();
    await primeSignedIn(world);
    const ask = (stale?: string) =>
      call<{ token: string }>(world, JANET_PRIME_ID, "/executor/token", "POST", stale === undefined ? {} : { stale });
    const [one, two] = await Promise.all([ask("access-1"), ask("access-1")]);
    expect(one.token).toBe("access-2");
    expect(two.token).toBe("access-2");
    expect(world.executor.state.refreshes).toBe(1);
    // A token that is still good is handed out as it is.
    expect((await ask()).token).toBe("access-2");
    expect(world.executor.state.refreshes).toBe(1);
  });

  it("is refused to a Janet outside the household", async () => {
    const world = open();
    await primeSignedIn(world);
    await setup(world, "outsider");
    expect(await access(world, "outsider")).toBeNull();
    await expect(add(world, "outsider", { apps: true })).rejects.toThrow(APPS_NOT_SHARED);
    // Its address typed in by hand is an ordinary connector, with a sign-in of its own.
    const { connector } = await add(world, "outsider", { name: "Executor", url: SERVER });
    expect(connector.kind).toBeUndefined();
    expect(connector.status).toBe("needs_auth");
    expect(world.borrowed).toEqual([]);
  });

  it("lends nothing to a connector typed in at the Executor's address, in Janet Prime or in another Janet", async () => {
    const world = open();
    await primeSignedIn(world);
    await setup(world, "agent-1");
    for (const agent of [JANET_PRIME_ID, "agent-1"]) {
      const { connector, authorizationUrl } = await add(world, agent, { name: "By hand", url: `${SERVER}#x` });
      expect(connector.kind).toBeUndefined();
      expect(connector.status).toBe("needs_auth");
      expect(authorizationUrl?.startsWith(`${AUTH}/authorize?`)).toBe(true);
    }
    expect(world.borrowed).toEqual([]);
  });

  it("hands out no token, and keeps no sign-in, for Apps removed while its sign-in was refreshed", async () => {
    const world = open();
    await primeSignedIn(world);
    const [apps] = await connectors(world, JANET_PRIME_ID);
    const paused = world.executor.pauseRefresh();
    const lent = call<{ token: string }>(world, JANET_PRIME_ID, "/executor/token", "POST", { stale: "access-1" });
    await paused.started;
    const removed = call(world, JANET_PRIME_ID, `/connectors/${apps!.id}`, "DELETE");
    for (let attempt = 0; (await connectors(world, JANET_PRIME_ID)).length > 0; attempt++) {
      if (attempt === 500) throw new Error("Apps was not removed");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    paused.release();
    await expect(lent).rejects.toThrow(PRIME_NOT_CONNECTED);
    await removed;
    expect(world.executor.state.refreshes).toBe(1);

    await world.namespace.close();
    const kept = new NodeActorNamespace({
      directory: join(world.directory, "actors"),
      blobs: (name) => fileBlobs(join(world.directory, "blobs", encodeURIComponent(name))),
      factory: (host) => ({
        fetch: async () => Response.json(await host.sql.all("SELECT id FROM dc_connector_secrets")),
        async alarm() {},
      }),
    });
    try {
      expect(await (await kept.get(JANET_PRIME_ID).fetch(new Request("http://agent/"))).json()).toEqual([]);
    } finally {
      await kept.close();
    }
  });

  it("can be added by a household Janet's agent, which is told plainly while Janet Prime is not signed in", async () => {
    const world = open();
    const chat = await setup(world, "agent-1");
    await call(world, "agent-1", "/approvals/rules", "PATCH", { "tool:connectors_change": "allow" });
    world.faux.setResponses(useTool("connectors", { action: "add_apps" }));
    const refused = await say(world, "agent-1", chat.id, "check my mail");
    expect(lastTool(refused)).toMatchObject({ status: "error", output: PRIME_NOT_CONNECTED });
    expect(await connectors(world, "agent-1")).toEqual([]);

    await primeSignedIn(world);
    world.faux.setResponses(useTool("connectors", { action: "add_apps" }));
    const added = await say(world, "agent-1", chat.id, "now check my mail");
    expect(lastTool(added).status).toBe("done");
    expect(lastTool(added).output).toContain('Added the connector "Apps". It is connected and offers 6 tools');
    // From then on it is told how to work through the Executor.
    world.faux.setResponses([fauxAssistantMessage("Looking.")]);
    await say(world, "agent-1", chat.id, "go on");
    const prompt = JSON.stringify(world.faux.requests.at(-1));
    expect(prompt).toContain("`apps__search` finds the tools a task needs");
    expect(prompt).toContain("carry the call on with `apps__resume`");
  });

  it("takes away a connector to where Apps was before, each time the Janet opens", async () => {
    const first = open();
    await setup(first, "agent-1");
    await add(first, "agent-1", { name: "Old apps", url: "https://connect.composio.dev/mcp", token: "kept" });
    await add(first, "agent-1", { name: "Other", url: "https://other.example/mcp" });
    expect((await connectors(first, "agent-1")).map((connector) => connector.name)).toEqual(["Old apps", "Other"]);
    await first.namespace.close();

    for (let opened = 0; opened < 2; opened++) {
      const again = open({ directory: first.directory });
      expect((await connectors(again, "agent-1")).map((connector) => connector.name)).toEqual(["Other"]);
      await again.namespace.close();
    }
  });
});
