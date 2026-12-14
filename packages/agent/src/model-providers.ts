import type { ModelLoginMethod, ModelLoginType, ModelOption } from "@do-computer/protocol";
import type { Api, Model } from "@earendil-works/pi-ai";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { getSupportedThinkingLevels, type Provider } from "@earendil-works/pi-ai/models";
import { antLingProvider } from "@earendil-works/pi-ai/providers/ant-ling";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { azureProvider } from "@earendil-works/pi-ai/providers/azure";
import { basetenProvider } from "@earendil-works/pi-ai/providers/baseten";
import { cerebrasProvider } from "@earendil-works/pi-ai/providers/cerebras";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import { cloudflareWorkersAIProvider } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { fireworksProvider } from "@earendil-works/pi-ai/providers/fireworks";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { groqProvider } from "@earendil-works/pi-ai/providers/groq";
import { huggingfaceProvider } from "@earendil-works/pi-ai/providers/huggingface";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";
import { metaProvider } from "@earendil-works/pi-ai/providers/meta";
import { minimaxProvider } from "@earendil-works/pi-ai/providers/minimax";
import { minimaxCnProvider } from "@earendil-works/pi-ai/providers/minimax-cn";
import { mistralProvider } from "@earendil-works/pi-ai/providers/mistral";
import { moonshotaiProvider } from "@earendil-works/pi-ai/providers/moonshotai";
import { moonshotaiCnProvider } from "@earendil-works/pi-ai/providers/moonshotai-cn";
import { nvidiaProvider } from "@earendil-works/pi-ai/providers/nvidia";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { opencodeProvider } from "@earendil-works/pi-ai/providers/opencode";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { qwenTokenPlanProvider } from "@earendil-works/pi-ai/providers/qwen-token-plan";
import { qwenTokenPlanCnProvider } from "@earendil-works/pi-ai/providers/qwen-token-plan-cn";
import { qwenTokenPlanIndividualProvider } from "@earendil-works/pi-ai/providers/qwen-token-plan-individual";
import { togetherProvider } from "@earendil-works/pi-ai/providers/together";
import { typesafeProvider } from "@earendil-works/pi-ai/providers/typesafe";
import { vercelAIGatewayProvider } from "@earendil-works/pi-ai/providers/vercel-ai-gateway";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { xiaomiProvider } from "@earendil-works/pi-ai/providers/xiaomi";
import { xiaomiTokenPlanAmsProvider } from "@earendil-works/pi-ai/providers/xiaomi-token-plan-ams";
import { xiaomiTokenPlanCnProvider } from "@earendil-works/pi-ai/providers/xiaomi-token-plan-cn";
import { xiaomiTokenPlanSgpProvider } from "@earendil-works/pi-ai/providers/xiaomi-token-plan-sgp";
import { zaiProvider } from "@earendil-works/pi-ai/providers/zai";
import { zaiCodingCnProvider } from "@earendil-works/pi-ai/providers/zai-coding-cn";
import { CUSTOM_ENDPOINT, customEndpointProvider } from "./adapters/custom-endpoint.ts";
import { parseExtraModels, withExtraModels } from "./extra-models.ts";

// pi loads a provider's sign-in by a path it works out when it is needed, which a bundle cannot
// follow. Told of them here, it finds them in a bundle too.
registerBunOAuthFlows();

/**
 * The model providers pi knows that can be signed in to from a page, and the household's own
 * endpoint: the ones offered for signing in first, then the ones most asked for, and the rest by
 * name. Every one of them can be called with what is kept for it; only those `SIGN_INS` names
 * are offered for signing in.
 *
 * Three of pi's are left out. Amazon Bedrock and Google Vertex are signed in to with files and
 * roles of the machine the server runs on, which belong to no workspace. Radius signs in by a
 * page that must reach the server on its own address, which a browser elsewhere cannot.
 *
 * `extraModels` are models the deployment's settings add to a provider's own list
 * (`extra-models.ts`).
 */
export function modelProviders(extraModels: readonly string[] = []): Provider[] {
  const first = [
    customEndpointProvider(),
    anthropicProvider(),
    openaiCodexProvider(),
    openaiProvider(),
    githubCopilotProvider(),
    openrouterProvider(),
    googleProvider(),
    xaiProvider(),
  ];
  const rest = [
    antLingProvider(),
    azureProvider(),
    basetenProvider(),
    cerebrasProvider(),
    cloudflareAIGatewayProvider(),
    cloudflareWorkersAIProvider(),
    deepseekProvider(),
    fireworksProvider(),
    groqProvider(),
    huggingfaceProvider(),
    kimiCodingProvider(),
    metaProvider(),
    minimaxProvider(),
    minimaxCnProvider(),
    mistralProvider(),
    moonshotaiProvider(),
    moonshotaiCnProvider(),
    nvidiaProvider(),
    opencodeProvider(),
    opencodeGoProvider(),
    qwenTokenPlanProvider(),
    qwenTokenPlanCnProvider(),
    qwenTokenPlanIndividualProvider(),
    togetherProvider(),
    typesafeProvider(),
    vercelAIGatewayProvider(),
    xiaomiProvider(),
    xiaomiTokenPlanAmsProvider(),
    xiaomiTokenPlanCnProvider(),
    xiaomiTokenPlanSgpProvider(),
    zaiProvider(),
    zaiCodingCnProvider(),
  ].sort((a, b) => a.name.localeCompare(b.name));
  const extra = parseExtraModels(extraModels);
  if (extra.length === 0) return [...first, ...rest];
  return [...first, ...rest].map((provider) => withExtraModels(provider, extra, SUGGESTED[provider.id]));
}

/**
 * The providers the household is offered to sign in to, and the ways it is: its own endpoint
 * with a key, and Claude and ChatGPT with a subscription. Something kept for another provider
 * from before is still used, and can be signed out of.
 */
const SIGN_INS: ReadonlyMap<string, readonly ModelLoginType[]> = new Map([
  [CUSTOM_ENDPOINT, ["api_key"]],
  ["anthropic", ["oauth"]],
  ["openai-codex", ["oauth"]],
]);

/** What pi calls a company, the app calls by what the household signs in to there. */
const NAMES: ReadonlyMap<string, string> = new Map([
  ["anthropic", "Claude"],
  ["openai-codex", "ChatGPT"],
]);

/** A provider as it is named to people. pi marks one as older, which is not part of its name. */
export const providerName = (provider: Pick<Provider, "id" | "name">): string =>
  NAMES.get(provider.id) ?? provider.name.replace(/\s*\(legacy\)$/i, "");

/** The providers offered for signing in, which the app shows ahead of the rest. */
export const isFeatured = (provider: Pick<Provider, "id">) => SIGN_INS.has(provider.id);

/** The ways of signing in to a provider that the household is offered. */
export function offeredLoginMethods(provider: Provider): ModelLoginMethod[] {
  const ways = SIGN_INS.get(provider.id) ?? [];

  return loginMethods(provider).filter((method) => ways.includes(method.type));
}

/** The ways there are of signing in to a provider from the app. */
export function loginMethods(provider: Provider): ModelLoginMethod[] {
  const methods: ModelLoginMethod[] = [];
  const { oauth, apiKey } = provider.auth;
  if (oauth !== undefined) {
    methods.push({ type: "oauth", label: oauth.name, subscription: oauth.isSubscription === true });
  }
  // A provider with nowhere to type a key is one that reads it from the server's own files.
  if (apiKey?.login !== undefined) {
    methods.push({ type: "api_key", label: apiKey.name, subscription: false });
  }
  return methods;
}

/**
 * Models suggested first for a provider a workspace signed in to. Ones its catalog lacks are
 * dropped, so a provider not listed here, or one whose models have moved on, suggests none.
 */
const SUGGESTED: Record<string, readonly string[]> = {
  anthropic: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-1"],
  openai: ["gpt-6.1-sol", "gpt-6-astra", "gpt-6-luna"],
  "openai-codex": ["gpt-6.1-sol", "gpt-6-astra", "gpt-6-luna"],
  "github-copilot": ["claude-sonnet-5.5", "gpt-6.1-sol"],
};

export function isSuggested(model: Model<Api>): boolean {
  return SUGGESTED[model.provider]?.includes(model.id) === true;
}

/** A provider's models in the order to offer them: the suggested ones, then the rest by name. */
export function inOfferedOrder(models: readonly Model<Api>[]): Model<Api>[] {
  const rank = (model: Model<Api>) => SUGGESTED[model.provider]?.indexOf(model.id) ?? -1;
  return [
    ...models.filter(isSuggested).sort((a, b) => rank(a) - rank(b)),
    ...models.filter((model) => !isSuggested(model)).sort((a, b) => a.name.localeCompare(b.name)),
  ];
}

/** A model as the app offers it: what it is called, what it costs, what it can do. */
export function modelOption(model: Model<Api>, provider: Pick<Provider, "name">, recommended: boolean): ModelOption {
  return {
    id: `${model.provider}/${model.id}`,
    name: model.name,
    provider: provider.name,
    reasoning: model.reasoning,
    ...(model.reasoning ? { thinking: getSupportedThinkingLevels(model) } : {}),
    inputCost: model.cost.input,
    outputCost: model.cost.output,
    contextWindow: model.contextWindow,
    images: model.input.includes("image"),
    ...(recommended ? { recommended: true } : {}),
  };
}

/**
 * Two lists of models as one, the first list's first. A model both have is kept once: a
 * workspace signed in to a provider the deployment has a key for is offered its models once.
 */
export function mergeModelOptions(first: readonly ModelOption[], second: readonly ModelOption[]): ModelOption[] {
  const seen = new Set(first.map((option) => option.id));
  return [...first, ...second.filter((option) => !seen.has(option.id))];
}

/**
 * The models an agent in a workspace can be set to: the deployment's, then those of the
 * providers its workspace is signed in to. A model both have is the workspace's, since its own
 * sign-in is what the model is then called with, and what pays for it.
 */
export function offeredModels(deployment: readonly ModelOption[], workspace: readonly ModelOption[]): ModelOption[] {
  const theirs = new Set(workspace.map((option) => option.id));
  return [...deployment.filter((option) => !theirs.has(option.id)), ...workspace];
}
