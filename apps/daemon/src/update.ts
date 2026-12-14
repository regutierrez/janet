import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { promisify } from "node:util";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schema from "effect/Schema";

export const RESTART_EXIT_CODE = 75;

const Offered = Schema.Struct({
  version: Schema.NonEmptyString,
  sha256: Schema.String,
});

interface Offered extends Schema.Schema.Type<typeof Offered> {}

class UpdateError extends Schema.TaggedError<UpdateError>()("UpdateError", {
  message: Schema.String,
}) {}

export type UpdateOptions = {
  readonly server: string;
  readonly current: string;
  readonly script: string;
  readonly node: string;
  readonly env: Option.Option<NodeJS.ProcessEnv>;
  readonly bad: Option.Option<string>;
  readonly fetch: typeof globalThis.fetch;
};

export type UpdateOutcome =
  | { readonly outcome: "current" }
  | { readonly outcome: "skipped"; readonly version: string }
  | { readonly outcome: "installed"; readonly from: string; readonly version: string };

export const incomingPath = (script: string) => `${script}.new`;
export const previousPath = (script: string) => `${script}.previous`;

const run = promisify(execFile);

const decodeVersion = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    version: Offered.fields.version,
    sha256: Schema.optionalKey(Schema.Unknown),
  }),
);

const decodeOffer = Schema.decodeUnknownEffect(Offered);

const download = Effect.fn("Updates.download")(function* (server: string, offered: Offered) {
  const response = yield* HttpClient.get(`${server}/daemon.js`);

  if (response.status < 200 || response.status >= 300) {
    return yield* new UpdateError({ message: `The server answered ${response.status} for the daemon.` });
  }

  const bundle = new Uint8Array(yield* response.arrayBuffer);

  if (createHash("sha256").update(bundle).digest("hex") !== offered.sha256) {
    return yield* new UpdateError({ message: "What was downloaded is not what the server said it would send." });
  }

  return bundle;
});

const install = Effect.fn("Updates.install")(function* (options: UpdateOptions, offered: Offered, bundle: Uint8Array) {
  const incoming = incomingPath(options.script);
  yield* Effect.tryPromise(() => fs.writeFile(incoming, bundle, { mode: 0o755 }));

  const { stdout } = yield* Effect.tryPromise(() =>
    run(options.node, [incoming, "--version"], {
      env: Option.getOrUndefined(options.env),
      timeout: 20_000,
      windowsHide: true,
    }),
  );

  if (stdout.trim() !== offered.version) {
    return yield* new UpdateError({ message: `The new daemon says it is "${stdout.trim()}", not ${offered.version}.` });
  }

  yield* Effect.tryPromise(() => fs.copyFile(options.script, previousPath(options.script)));

  return yield* Effect.tryPromise(() => fs.rename(incoming, options.script));
});

const checkForUpdate = Effect.fn("Updates.check")(function* (options: UpdateOptions) {
  const response = yield* HttpClient.get(`${options.server}/api/daemon-version`);

  if (response.status < 200 || response.status >= 300) {
    return yield* new UpdateError({ message: `The server answered ${response.status} for its version.` });
  }

  const version = yield* decodeVersion(response).pipe(
    Effect.mapError(() => new UpdateError({ message: "The server did not say which version it serves." })),
  );

  if (version.version === options.current) return { outcome: "current" } as const;

  if (Option.contains(options.bad, version.version)) return { outcome: "skipped", version: version.version } as const;

  const offered = yield* decodeOffer(version).pipe(
    Effect.mapError(() => new UpdateError({ message: "The server does not say what its daemon should add up to." })),
  );

  const bundle = yield* download(options.server, offered);
  yield* install(options, offered, bundle).pipe(
    Effect.onError(() => Effect.promise(() => fs.rm(incomingPath(options.script), { force: true }))),
  );

  return { outcome: "installed", from: options.current, version: offered.version } as const;
});

export function update(options: UpdateOptions): Promise<UpdateOutcome> {
  return checkForUpdate(options).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, options.fetch),
    Effect.runPromise,
  );
}

export async function restorePrevious(script: string): Promise<boolean> {
  try {
    await fs.rename(previousPath(script), script);

    return true;
  } catch {
    return false;
  }
}
