import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint, type getEndpoints, sessionMiddleware } from "better-auth/api";
import { generateRandomString } from "better-auth/crypto";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SessionUser } from "./auth.ts";

/**
 * Tickets for the live connections, for a client that keeps its session out of the browser's
 * cookie jar: the Exact app while it is served from another origin (`DC_CLIENT_ORIGINS`), and
 * any app whose WebSocket can send no header.
 *
 * A browser's WebSocket carries no `Authorization` header, and a cookie only to the site that
 * set it, so such a client cannot open one as itself. It asks for tickets with its session
 * instead, and opens each socket with one as `?ticket=`. A ticket is good for one socket, for
 * a few minutes, and only while the session it was asked with lasts: what a URL may leave in a
 * log is spent already, and the session itself is never in one. A client asks for a few at a
 * time, since some (the Exact app's on the web) must open a socket at once, with no time to ask.
 */

/** The query parameter a socket's ticket is in. */
export const TICKET_PARAM = "ticket";
/** How long a ticket can wait to be used. */
export const SOCKET_TICKET_SECONDS = 5 * 60;
/** The most tickets one request is given. */
export const MOST_TICKETS = 8;
/** What a ticket looks like, `generateRandomString(32)`'s: anything else is turned away unread. */
export const TICKET_SHAPE = /^[A-Za-z0-9_-]{32}$/;

const PREFIX = "socket-ticket:";

type AuthContext = Awaited<Parameters<typeof getEndpoints>[0]>;

const ticketIdentifier = Effect.fn("SocketTickets.identifier")(function* (ticket: string) {
  const digest = yield* Digest.Digest;

  return PREFIX + (yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(ticket)));
});

const TicketCount = Schema.Struct({
  count: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MOST_TICKETS }))),
});

interface TicketCount extends Schema.Schema.Type<typeof TicketCount> {}

const TicketRequest = Schema.Struct({ ticket: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)) });

interface TicketRequest extends Schema.Schema.Type<typeof TicketRequest> {}

const countRefused = `A count is a whole number from 1 to ${MOST_TICKETS}.`;
const ticketRefused = "A ticket is needed.";

const countOrNoBody = Schema.toStandardSchemaV1(TicketCount.pipe(Schema.withDecodingDefault(Effect.succeed({}))), {
  leafHook: () => countRefused,
  checkHook: () => countRefused,
});

const ticketBody = Schema.toStandardSchemaV1(TicketRequest, {
  leafHook: () => ticketRefused,
  checkHook: () => ticketRefused,
});

const Kept = Schema.Struct({ value: Schema.String, expiresAt: Schema.Date });

interface Kept extends Schema.Schema.Type<typeof Kept> {}

const SessionRow = Schema.Struct({ id: Schema.String, userId: Schema.String, expiresAt: Schema.Date });

interface SessionRow extends Schema.Schema.Type<typeof SessionRow> {}

const unexpired = (expiresAt: Date, now: DateTime.Utc) =>
  DateTime.make(expiresAt).pipe(Option.exists((at) => !DateTime.isLessThan(at, now)));

const issue = Effect.fn("SocketTickets.issue")(function* (
  context: AuthContext,
  sessionId: string,
  request: TicketCount,
) {
  const now = yield* DateTime.now;

  const removeExpiredTickets = () =>
    context.adapter.deleteMany({
      model: "verification",
      where: [
        { field: "identifier", operator: "starts_with", value: PREFIX },
        { field: "expiresAt", operator: "lt", value: DateTime.toDateUtc(now) },
      ],
    });

  yield* Effect.promise(removeExpiredTickets);

  const expiresAt = DateTime.toDateUtc(DateTime.add(now, { seconds: SOCKET_TICKET_SECONDS }));
  const tickets = Array.from({ length: request.count ?? 1 }, () => generateRandomString(32));

  const keepForSession = (identifier: string) =>
    Effect.promise(() => context.internalAdapter.createVerificationValue({ identifier, value: sessionId, expiresAt }));

  yield* Effect.forEach(tickets, (ticket) => ticketIdentifier(ticket).pipe(Effect.flatMap(keepForSession)), {
    discard: true,
  });

  return { tickets, expiresIn: SOCKET_TICKET_SECONDS };
});

const redeem = Effect.fn("SocketTickets.redeem")(function* (context: AuthContext, request: TicketRequest) {
  const identifier = yield* ticketIdentifier(request.ticket);

  const consumeOnce = () =>
    context.adapter.consumeOne<Kept>({ model: "verification", where: [{ field: "identifier", value: identifier }] });

  const kept = yield* Effect.promise(consumeOnce);
  const now = yield* DateTime.now;

  if (kept === null || !unexpired(kept.expiresAt, now)) return Option.none<SessionUser>();

  const session = yield* Effect.promise(() =>
    context.adapter.findOne<SessionRow>({ model: "session", where: [{ field: "id", value: kept.value }] }),
  );

  if (session === null || !unexpired(session.expiresAt, now)) return Option.none<SessionUser>();

  const user = yield* Effect.promise(() => context.internalAdapter.findUserById(session.userId));

  return Option.fromNullOr(user);
});

const run = <A>(work: Effect.Effect<A, never, Digest.Digest>) =>
  work.pipe(Effect.provide(Digest.layerWebCrypto), Effect.runPromise);

export const socketTickets = () =>
  ({
    id: "socket-tickets",
    endpoints: {
      /** POST `/socket/tickets`: tickets for whoever is signed in, one socket each. */
      socketTickets: createAuthEndpoint(
        "/socket/tickets",
        { method: "POST", body: countOrNoBody, use: [sessionMiddleware] },
        async (ctx) => ctx.json(await run(issue(ctx.context, ctx.context.session.session.id, ctx.body))),
      ),
      /** Who a ticket is for, using it up. Called by the server only: it has no address. */
      redeemSocketTicket: createAuthEndpoint(
        "/socket/redeem",
        { method: "POST", body: ticketBody, metadata: { SERVER_ONLY: true } },
        async (ctx) => ctx.json({ user: Option.getOrNull(await run(redeem(ctx.context, ctx.body))) }),
      ),
    },
  }) satisfies BetterAuthPlugin;
