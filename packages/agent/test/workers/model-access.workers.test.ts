import { env } from "cloudflare:test";
import type { ModelLogin, ModelProvidersState } from "@do-computer/protocol";
import { durableObjectNamespace } from "@do-computer/runtime/cloudflare";
import { describe, expect, it } from "vitest";
import { CALLER_HEADER, encodeCaller } from "../../src/index.ts";
import type { Env } from "./worker.ts";

const HOUSEHOLD = "household";
const namespace = durableObjectNamespace((env as unknown as Env).MODEL_ACCESS);

async function call<T>(workspace: string, path: string, method = "GET", payload?: unknown) {
  const response = await namespace.get(workspace).fetch(
    new Request(`http://models${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        [CALLER_HEADER]: encodeCaller({ id: "user-1", name: "Ada" }),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    }),
  );
  return { status: response.status, body: (await response.json()) as T };
}

const start = async (workspace: string, providerId: string, type: "oauth" | "api_key") =>
  (await call<{ login: ModelLogin }>(workspace, "/logins", "POST", { providerId, type })).body.login;

const answer = async (workspace: string, login: ModelLogin, value: string) =>
  call<{ login: ModelLogin }>(workspace, `/logins/${login.id}/answer`, "POST", {
    promptId: login.prompt?.id,
    value,
  });

/**
 * pi's own sign-ins, as far as they go without an account: the page each sends the person to,
 * and the question it then asks. That they start at all here is the point. They were written
 * for a terminal on the person's machine, and run in a Durable Object. Only Household's store
 * keeps sign-ins, so they are made there.
 */
describe("signing in to pi's providers in a Durable Object", () => {
  it("offers Household a custom endpoint, Claude and ChatGPT, and nothing else", async () => {
    const { providers } = (await call<ModelProvidersState>(HOUSEHOLD, "/providers")).body;
    expect(providers.map((provider) => provider.id)).toEqual(["custom", "anthropic", "openai-codex"]);
    const byId = new Map(providers.map((provider) => [provider.id, provider]));
    expect(byId.get("custom")!.methods).toEqual([expect.objectContaining({ type: "api_key", subscription: false })]);
    expect(byId.get("anthropic")!.methods).toEqual([expect.objectContaining({ type: "oauth", subscription: true })]);
    expect(byId.get("openai-codex")!.methods).toEqual([expect.objectContaining({ type: "oauth", subscription: true })]);
  });

  it("starts a Claude subscription sign-in: a page at Claude, then the code it shows", async () => {
    const login = await start(HOUSEHOLD, "anthropic", "oauth");
    expect(login.status).toBe("waiting");
    const url = new URL(login.authUrl!.url);
    expect(url.origin + url.pathname).toBe("https://claude.ai/oauth/authorize");
    // The way that ends on a page showing a code, not on an address of the server's own.
    expect(url.searchParams.get("redirect_uri")).toBe("https://platform.claude.com/oauth/code/callback");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(login.prompt).toMatchObject({ type: "manual_code" });

    // A code Anthropic never gave is refused by Anthropic, and the sign-in says so.
    const { body } = await answer(HOUSEHOLD, login, "not-a-code#not-a-state");
    expect(body.login.status).toBe("failed");
    expect(body.login.error).not.toBeNull();
    const { providers } = (await call<ModelProvidersState>(HOUSEHOLD, "/providers")).body;
    expect(providers.find((provider) => provider.id === "anthropic")!.signedIn).toBeNull();
  });

  it("starts a ChatGPT subscription sign-in for Codex, by a page or by a code", async () => {
    const login = await start(HOUSEHOLD, "openai-codex", "oauth");
    expect(login.prompt).toMatchObject({ type: "select" });
    expect(login.prompt!.options!.map((option) => option.id)).toEqual(["browser", "device_code"]);
    const { body } = await answer(HOUSEHOLD, login, "browser");
    expect(body.login.status).toBe("waiting");
    const url = new URL(body.login.authUrl!.url);
    expect(url.hostname).toBe("auth.openai.com");
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:1455/auth/callback");
    expect(body.login.prompt).toMatchObject({ type: "manual_code" });
    const cancelled = await call<{ login: ModelLogin }>(HOUSEHOLD, `/logins/${body.login.id}`, "DELETE");
    expect(cancelled.body.login.status).toBe("cancelled");
  });

  it("refuses a sign-in anywhere but Household", async () => {
    const refused = await call<{ code?: string }>("personal:user-1", "/logins", "POST", {
      providerId: "openai-codex",
      type: "oauth",
    });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("household_only");
  });

  it("refuses a way of signing in that is not offered", async () => {
    const refused = await call(HOUSEHOLD, "/logins", "POST", { providerId: "anthropic", type: "api_key" });
    expect(refused.status).toBeGreaterThanOrEqual(400);
  });
});
