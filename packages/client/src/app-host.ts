import {
  MCP_APP_PROTOCOL_VERSION,
  type McpAppDetails,
  mcpAppError,
  mcpAppNotice,
  mcpAppResult,
  type McpAppToolResult,
  readMcpAppMessage,
} from "@do-computer/protocol";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

class AppRefusal extends Schema.TaggedError<AppRefusal>()("AppRefusal", { message: Schema.String }) {}

const refusal = (cause: unknown) =>
  new AppRefusal({ message: cause instanceof Error ? cause.message : "It was not done." });

const attempt = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: refusal });
const nonempty = Schema.is(Schema.NonEmptyString);
const webAddress = Schema.is(Schema.String.check(Schema.isPattern(/^https?:\/\//i)));
const positiveHeight = Schema.is(Schema.Finite.check(Schema.isGreaterThan(0)));
const isArguments = Schema.is(Schema.JsonObject);

const decodeTool = Schema.decodeUnknownOption(
  Schema.Struct({ name: Schema.NonEmptyString, arguments: Schema.optionalKey(Schema.JsonObject) }),
);

const decodeWords = Schema.decodeUnknownOption(
  Schema.Array(Schema.Struct({ type: Schema.tag("text"), text: Schema.String })),
);

export type AppDisplayMode = "inline" | "fullscreen";

/** What a page is told of where it is shown. */
export type AppHostContext = {
  theme: "light" | "dark";
  styles: { variables: Record<string, string> };
  displayMode: AppDisplayMode;
  availableDisplayModes: AppDisplayMode[];
  containerDimensions: { maxHeight: number };
  platform: "web" | "mobile";
  locale: string;
  timeZone: string;
};

export type AppHostOptions = {
  /** Say something to the page. */
  post: (message: unknown) => void;
  /** Where the page is shown, as it is now. */
  context: () => AppHostContext;
  /** Whether the reader has just pressed something in the page: what a page does by itself is less. */
  pressed: () => Promise<boolean>;
  /** Use one of the page's own server's tools. Rejects with words for the page where it is not done. */
  callTool: (name: string, given: Record<string, unknown>) => Promise<McpAppToolResult>;
  /** Read something of the page's own server. */
  readResource: (uri: string) => Promise<unknown>;
  /** Open a web address in a new tab. */
  openLink: (url: string) => void;
  /** Put words in the chat's message box. False where there is none. */
  say: (text: string) => boolean;
  /** Show the page large, or put it back. */
  setMode: (mode: AppDisplayMode) => void;
  /** The page said how tall it is. */
  onHeight: (height: number) => void;
};

/** How many things a page may have asked for that are not yet answered. */
const MAX_WAITING = 8;

/** What a page is told when it asks for something only a press of the reader's own gets it. */
const UNPRESSED = "Only when the person has just pressed something.";

/** The longest thing a page can put in the message box. */
const MAX_SAID = 4_000;

/**
 * The app's side of the talk with a connector's page, as MCP Apps has it: JSON-RPC, passed
 * through the frame. The page says it is there (`ui/initialize`) and is told where it is; once
 * it says it is ready it is told what the tool was asked and what it answered. After that the
 * page may ask for things, and each is done or refused here.
 *
 * `receive` is given what the page posts. Whoever calls it has made sure the page it is from
 * is this one's.
 */
export function createAppHost(details: McpAppDetails, options: AppHostOptions) {
  let ready = false;
  let told = false;
  const slots = Semaphore.makeUnsafe(MAX_WAITING);
  let sent: AppHostContext | undefined;

  const tell = () => {
    if (!ready || told) return;
    told = true;
    const input = details.input;
    options.post(
      mcpAppNotice("ui/notifications/tool-input", {
        arguments: isArguments(input) ? input : {},
      }),
    );
    options.post(mcpAppNotice("ui/notifications/tool-result", details.result));
  };

  const respond = Effect.fn("AppHost.respond")(function* <A>(id: string | number, work: Effect.Effect<A, AppRefusal>) {
    const result = yield* work.pipe(
      Effect.match({
        onFailure: (error) => mcpAppError(id, error.message),
        onSuccess: (value) => mcpAppResult(id, value),
      }),
      slots.withPermitsIfAvailable(1),
    );

    options.post(Option.getOrElse(result, () => mcpAppError(id, "Too much is being asked for at once.")));
  });

  const answer = <A>(id: string | number, work: Effect.Effect<A, AppRefusal>) => {
    Effect.runCallback(respond(id, work));
  };

  const pressed = attempt(() => options.pressed());

  const requirePress = pressed.pipe(
    Effect.flatMap((allowed) => (allowed ? Effect.void : Effect.fail(new AppRefusal({ message: UNPRESSED })))),
  );

  const asked = (
    id: string | number,
    method: string,
    params: NonNullable<ReturnType<typeof readMcpAppMessage>>["params"],
  ) => {
    switch (method) {
      case "ui/initialize": {
        sent = options.context();

        return options.post(
          mcpAppResult(id, {
            protocolVersion: MCP_APP_PROTOCOL_VERSION,
            hostInfo: { name: "do-computer", version: "1" },
            hostCapabilities: {
              openLinks: {},
              serverTools: {},
              serverResources: {},
              logging: {},
              message: { text: {} },
              sandbox: details.app.csp === undefined ? {} : { csp: details.app.csp },
            },
            hostContext: sent,
          }),
        );
      }

      case "ping":
        return options.post(mcpAppResult(id, {}));
      case "tools/call": {
        const input = decodeTool(params);

        if (Option.isNone(input)) return options.post(mcpAppError(id, "tools/call needs a tool's name.", -32602));

        const { name, arguments: given = {} } = input.value;

        return answer(
          id,
          attempt(() => options.callTool(name, given)),
        );
      }

      case "resources/read": {
        const { uri } = params;

        if (!nonempty(uri)) return options.post(mcpAppError(id, "resources/read needs a uri.", -32602));

        return answer(
          id,
          attempt(() => options.readResource(uri)),
        );
      }

      case "ui/open-link": {
        const { url } = params;

        if (!webAddress(url)) return options.post(mcpAppError(id, "Only a web address can be opened.", -32602));

        return answer(
          id,
          requirePress.pipe(
            Effect.andThen(
              Effect.try({
                try: () => {
                  options.openLink(url);

                  return {};
                },
                catch: refusal,
              }),
            ),
          ),
        );
      }

      case "ui/message": {
        const content = decodeWords(Array.isArray(params.content) ? params.content : [params.content]);

        const text = Option.isSome(content)
          ? content.value
              .map((block) => block.text)
              .join("\n")
              .trim()
              .slice(0, MAX_SAID)
          : "";

        if (params.role !== "user" || text === "")
          return options.post(mcpAppError(id, "Only words from the person's side.", -32602));

        return answer(
          id,
          requirePress.pipe(
            Effect.andThen(
              Effect.try({
                try: () => options.say(text),
                catch: refusal,
              }),
            ),
            Effect.flatMap((accepted) =>
              accepted ? Effect.succeed({}) : Effect.fail(new AppRefusal({ message: "There is no message box here." })),
            ),
          ),
        );
      }

      case "ui/request-display-mode": {
        const { mode } = params;
        const now = options.context().displayMode;

        if (mode !== "inline" && mode !== "fullscreen") return options.post(mcpAppResult(id, { mode: now }));

        return answer(
          id,
          Effect.gen(function* () {
            if (mode === "fullscreen" && !(yield* pressed)) return { mode: now };

            yield* Effect.try({ try: () => options.setMode(mode), catch: refusal });

            return { mode };
          }),
        );
      }

      default:
        return options.post(mcpAppError(id, `${method} is not something this app does.`, -32601));
    }
  };

  return {
    /** What the page posted. */
    receive(data: unknown) {
      const message = readMcpAppMessage(data);

      if (message === undefined) return;

      if (message.id !== undefined) return asked(message.id, message.method, message.params);

      if (message.method === "ui/notifications/initialized") {
        ready = true;

        return tell();
      }

      if (message.method === "ui/notifications/size-changed") {
        const { height } = message.params;

        if (positiveHeight(height)) {
          options.onHeight(height);
        }
      }
    },
    /** Where the page is shown has changed: it is told what is different. */
    contextChanged() {
      if (sent === undefined) return;
      const now = options.context();
      const changed: Partial<AppHostContext> = {};

      if (now.theme !== sent.theme) changed.theme = now.theme;

      if (now.displayMode !== sent.displayMode) changed.displayMode = now.displayMode;

      if (JSON.stringify(now.styles) !== JSON.stringify(sent.styles)) changed.styles = now.styles;
      sent = now;

      if (Object.keys(changed).length > 0) {
        options.post(mcpAppNotice("ui/notifications/host-context-changed", changed));
      }
    },
  };
}
