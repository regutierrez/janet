import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint, type getEndpoints, sessionMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Signing in to the desktop app through the owner's own browser.
 *
 * The app's window has a cookie jar of its own, and the browser is where its owner is signed in
 * already. So the browser, signed in, asks for a token, and passes it to the app on this
 * computer; the app's window gives it back and is signed in as the same person. What it gets is
 * a session of its own: signing out of either leaves the other as it was.
 */

/** How long a token can be used for. It is passed from the browser to the app at once. */
export const DESKTOP_TOKEN_SECONDS = 60;

/** What is said of a token that is unknown, used already, or too old: they look the same. */
export const DESKTOP_TOKEN_REFUSED = "That sign-in has run out or was used already. Start again from the Janet app.";

type AuthContext = Awaited<Parameters<typeof getEndpoints>[0]>;

const identifier = Effect.fn("DesktopHandoff.identifier")(function* (token: string) {
  const digest = yield* Digest.Digest;

  return `desktop-sign-in:${yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(token))}`;
});

/**
 * What a token is kept under. The token itself is never kept: whoever can read the table
 * cannot sign in with what is there.
 */
export function handoffIdentifier(token: string): Promise<string> {
  return identifier(token).pipe(Effect.provide(Digest.layerWebCrypto), Effect.runPromise);
}

const TokenRequest = Schema.Struct({ token: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)) });

interface TokenRequest extends Schema.Schema.Type<typeof TokenRequest> {}

const tokenRefused = "A token is needed.";

const tokenBody = Schema.toStandardSchemaV1(TokenRequest, {
  leafHook: () => tokenRefused,
  checkHook: () => tokenRefused,
});

const Kept = Schema.Struct({ value: Schema.String, expiresAt: Schema.Date });

interface Kept extends Schema.Schema.Type<typeof Kept> {}

const unexpired = (expiresAt: Date, now: DateTime.Utc) =>
  DateTime.make(expiresAt).pipe(Option.exists((at) => !DateTime.isLessThan(at, now)));

const issue = Effect.fn("DesktopHandoff.issue")(function* (context: AuthContext, userId: string) {
  const token = generateRandomString(32);
  const now = yield* DateTime.now;
  const kept = yield* identifier(token);

  yield* Effect.promise(() =>
    context.internalAdapter.createVerificationValue({
      identifier: kept,
      value: userId,
      expiresAt: DateTime.toDateUtc(DateTime.add(now, { seconds: DESKTOP_TOKEN_SECONDS })),
    }),
  );

  return { token };
});

const redeem = Effect.fn("DesktopHandoff.redeem")(function* (context: AuthContext, request: TokenRequest) {
  const kept = yield* identifier(request.token);

  const consumeOnce = () =>
    context.adapter.consumeOne<Kept>({ model: "verification", where: [{ field: "identifier", value: kept }] });

  const row = yield* Effect.promise(consumeOnce);
  const now = yield* DateTime.now;

  if (row === null || !unexpired(row.expiresAt, now)) return Option.none();

  return Option.fromNullOr(yield* Effect.promise(() => context.internalAdapter.findUserById(row.value)));
});

const run = <A>(work: Effect.Effect<A, never, Digest.Digest>) =>
  work.pipe(Effect.provide(Digest.layerWebCrypto), Effect.runPromise);

export const desktopHandoff = () =>
  ({
    id: "desktop-handoff",
    endpoints: {
      /** POST `/desktop/token`: a token for whoever is signed in, to pass to the desktop app. */
      desktopToken: createAuthEndpoint("/desktop/token", { method: "POST", use: [sessionMiddleware] }, async (ctx) =>
        ctx.json(await run(issue(ctx.context, ctx.context.session.user.id))),
      ),
      /** POST `/desktop/session`: a new session for the person a token was made for. */
      desktopSession: createAuthEndpoint("/desktop/session", { method: "POST", body: tokenBody }, async (ctx) => {
        const user = await run(redeem(ctx.context, ctx.body));

        if (Option.isNone(user)) throw ctx.error("BAD_REQUEST", { message: DESKTOP_TOKEN_REFUSED });

        const session = await ctx.context.internalAdapter.createSession(user.value.id);
        await setSessionCookie(ctx, { session, user: user.value });
        return ctx.json({ ok: true });
      }),
    },
  }) satisfies BetterAuthPlugin;
