import type { ApiKeyCredential, Credential, Model, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createProvider, type Models, type Provider } from "@earendil-works/pi-ai/models";

export const CUSTOM_ENDPOINT = "custom";

const BASE_URL = "CUSTOM_BASE_URL";
const MODEL_IDS = "CUSTOM_MODEL_IDS";
const CONTEXT_WINDOW = 128_000;
const MAX_TOKENS = 16_384;
const LIST_TIMEOUT_MS = 15_000;
const EXAMPLE_BASE_URL = "http://100.64.0.1:8317/v1";

function customEndpointModel(id: string, baseUrl = ""): Model<"openai-completions"> {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: CUSTOM_ENDPOINT,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: CONTEXT_WINDOW,
    maxTokens: MAX_TOKENS,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsStrictMode: false,
      supportsOpenAIGrammarTools: false,
      maxTokensField: "max_tokens",
    },
  };
}

function listedInCredential(credential: Credential | undefined): Model<"openai-completions">[] {
  if (credential?.type !== "api_key") return [];

  const baseUrl = credential.env?.[BASE_URL] ?? "";
  const ids: unknown = JSON.parse(credential.env?.[MODEL_IDS] ?? "[]");

  if (!Array.isArray(ids)) return [];

  return ids.flatMap((id) => (typeof id === "string" ? [customEndpointModel(id, baseUrl)] : []));
}

function baseUrlOf(typed: string): string {
  let url: URL;

  try {
    url = new URL(typed.trim());
  } catch (error) {
    throw new Error(`That is not a web address. It looks like ${EXAMPLE_BASE_URL}.`, { cause: error });
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`The address starts with http:// or https://, like ${EXAMPLE_BASE_URL}.`);
  }

  url.search = "";
  url.hash = "";

  return url.href.replace(/\/+$/, "");
}

async function listedModelIds(baseUrl: string, key: string, signal: AbortSignal): Promise<string[]> {
  let response: Response;

  try {
    response = await fetch(`${baseUrl}/models`, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]),
    });
  } catch (error) {
    signal.throwIfAborted();

    throw new Error(`${baseUrl} could not be reached from the server.`, { cause: error });
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error("The endpoint did not accept that key.");
  }

  if (!response.ok) throw new Error(`The endpoint answered ${response.status} when asked for its models.`);

  // SAFETY: the body is only read through the checks below, whatever shape it has.
  const body = (await response.json().catch(() => undefined)) as { data?: unknown } | undefined;
  const entries: unknown[] = Array.isArray(body?.data) ? body.data : [];

  const ids = entries.flatMap((entry) => {
    // SAFETY: an entry that is not an object with a string id is passed over.
    const id = (entry as { id?: unknown } | null)?.id;

    return typeof id === "string" && id !== "" ? [id] : [];
  });

  if (ids.length === 0) throw new Error(`The endpoint lists no models at ${baseUrl}/models.`);

  return [...new Set(ids)].sort();
}

async function signIn(interaction: ProviderAuthInteraction): Promise<ApiKeyCredential> {
  const baseUrl = baseUrlOf(
    await interaction.prompt({ type: "text", message: "Endpoint address", placeholder: EXAMPLE_BASE_URL }),
  );

  const key = (await interaction.prompt({ type: "secret", message: "API key" })).trim();

  interaction.notify({ type: "progress", message: "Asking the endpoint for its models…" });
  const ids = await listedModelIds(baseUrl, key, interaction.signal);

  return { type: "api_key", key, env: { [BASE_URL]: baseUrl, [MODEL_IDS]: JSON.stringify(ids) } };
}

export function customEndpointProvider(): Provider<"openai-completions"> {
  return createProvider<"openai-completions">({
    id: CUSTOM_ENDPOINT,
    name: "Custom endpoint",
    auth: {
      apiKey: {
        name: "Custom endpoint (OpenAI-compatible)",
        login: signIn,
        resolve: async ({ credential }) => {
          const baseUrl = credential?.env?.[BASE_URL];

          if (credential?.key === undefined || credential.key === "" || baseUrl === undefined) return undefined;

          return { auth: { apiKey: credential.key, baseUrl }, source: "stored credential" };
        },
      },
    },
    models: [],
    filterModels: (_models, credential) => listedInCredential(credential),
    api: openAICompletionsApi(),
  });
}

export function knowingEndpointModels<T extends Models>(models: T): T {
  const made = new Map<string, Model<"openai-completions">>();

  const endpointModel = (id: string) => {
    const known = made.get(id) ?? customEndpointModel(id);

    made.set(id, known);

    return known;
  };

  return new Proxy(models, {
    get(target, property) {
      if (property === "getModel") {
        return (provider: string, id: string) =>
          target.getModel(provider, id) ?? (provider === CUSTOM_ENDPOINT ? endpointModel(id) : undefined);
      }

      // SAFETY: every other property is the target's own, read from it and bound to it.
      const value = Reflect.get(target, property, target) as unknown;

      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
}
