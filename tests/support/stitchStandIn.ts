/**
 * An in-process Stitch Express stand-in with live-mode semantics: payment links are deduplicated by
 * idempotency key, a refund needs a paid payment and never exceeds what is left of it, and a reused
 * refund key answers the first refund. Faults let a test lose a reply after the effect commits.
 */
import { randomUUID } from "node:crypto";

export type Fault = "lose_reply_after_commit" | "server_error" | "unauthorised";

type Link = {
  id: string;
  key: string;
  amount: number;
  merchantReference: string;
  status: "PENDING" | "PAID" | "CANCELLED";
  paymentId: string | null;
};

type Refund = { id: string; paymentId: string; amount: number; key: string };

export type StandIn = Readonly<{
  url: string;
  secret: string;
  links: () => readonly Link[];
  refunds: () => readonly Refund[];
  /** Marks a link paid as the payer would, returning the payment ID; nothing is notified. */
  pay: (linkId: string) => string;
  /** The next request to `route` meets `fault`. */
  failNext: (route: "create" | "refund" | "cancel", fault: Fault) => void;
  requests: () => number;
  stop: () => Promise<void>;
}>;

const CLIENT_SECRET = "stand-in-client-secret";

const ok = (body: unknown): Response => Response.json({ success: true, data: body });
const error = (status: number, code: string): Response =>
  Response.json({ success: false, code, generalErrors: [code], fieldErrors: {} }, { status });

const linkBody = (link: Link) => ({
  payment: {
    id: link.id,
    link: `https://express.stitch.money/pay/${link.id}`,
    status: link.status,
    amount: link.amount,
    merchantReference: link.merchantReference,
    paymentId: link.paymentId,
  },
});

export function startStitchStandIn(): StandIn {
  const links = new Map<string, Link>();
  const refunds: Refund[] = [];
  const faults = new Map<string, Fault>();
  let requestCount = 0;

  const takeFault = (route: string): Fault | undefined => {
    const fault = faults.get(route);
    faults.delete(route);
    return fault;
  };

  /** Applies the armed fault; a lost reply still commits the effect, as a gateway timeout would. */
  const reply = (route: string, response: () => Response): Response => {
    const fault = takeFault(route);
    if (fault === "lose_reply_after_commit") {
      response();
      return new Response(null, { status: 502 });
    }
    if (fault === "server_error") return error(500, "internal");
    if (fault === "unauthorised") return new Response("Unauthorised", { status: 401 });
    return response();
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      requestCount += 1;
      const path = new URL(request.url).pathname;
      const body =
        request.method === "POST"
          ? ((await request.json().catch(() => ({}))) as Record<string, unknown>)
          : {};
      if (path === "/api/v1/token") {
        return body["clientSecret"] === CLIENT_SECRET
          ? ok({ accessToken: "stand-in-token" })
          : error(400, "invalid_credentials");
      }
      if (request.headers.get("authorization") !== "Bearer stand-in-token")
        return new Response("Unauthorised", { status: 401 });
      const key = request.headers.get("idempotency-key") ?? randomUUID();
      if (path === "/api/v1/payment-links" && request.method === "POST") {
        return reply("create", () => {
          const amount = Number(body["amount"]);
          if (!Number.isInteger(amount) || amount < 100) return error(400, "amount_below_minimum");
          const existing = [...links.values()].find((link) => link.key === key);
          if (existing !== undefined) return ok(linkBody(existing));
          const link: Link = {
            id: `link_${randomUUID().slice(0, 8)}`,
            key,
            amount,
            merchantReference: String(body["merchantReference"]),
            status: "PENDING",
            paymentId: null,
          };
          links.set(link.id, link);
          return ok(linkBody(link));
        });
      }
      const cancel = /^\/api\/v1\/payment-links\/([^/]+)\/cancel$/.exec(path);
      if (cancel !== null) {
        return reply("cancel", () => {
          const link = links.get(cancel[1] ?? "");
          if (link === undefined) return error(404, "payment_link_not_found");
          if (link.status === "PAID") return error(409, "payment_link_already_paid");
          link.status = "CANCELLED";
          return ok(linkBody(link));
        });
      }
      const read = /^\/api\/v1\/payment-links\/([^/]+)$/.exec(path);
      if (read !== null && request.method === "GET") {
        const link = links.get(read[1] ?? "");
        return link === undefined ? new Response("Not found", { status: 404 }) : ok(linkBody(link));
      }
      const refund = /^\/api\/v1\/payment\/([^/]+)\/refund$/.exec(path);
      if (refund !== null && request.method === "POST") {
        return reply("refund", () => {
          const paymentId = refund[1] ?? "";
          const prior = refunds.find((existing) => existing.key === key);
          const respond = (made: Refund) =>
            ok({
              refund: { id: made.id, amount: String(made.amount), paymentId, status: "PROCESSED" },
            });
          if (prior !== undefined) return respond(prior);
          const paid = [...links.values()].find((link) => link.paymentId === paymentId);
          if (paid === undefined) return error(404, "payment_not_found");
          const amount = Number(body["amount"]);
          if (!Number.isInteger(amount) || amount < 100) return error(400, "amount_below_minimum");
          const already = refunds
            .filter((made) => made.paymentId === paymentId)
            .reduce((sum, made) => sum + made.amount, 0);
          if (amount + already > paid.amount) return error(400, "refund_amount_exceeds_payment");
          const made = { id: randomUUID(), paymentId, amount, key };
          refunds.push(made);
          return respond(made);
        });
      }
      return new Response("Not found", { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    secret: CLIENT_SECRET,
    links: () => [...links.values()],
    refunds: () => [...refunds],
    pay: (linkId) => {
      const link = links.get(linkId);
      if (link === undefined) throw new Error(`no link ${linkId}`);
      link.status = "PAID";
      link.paymentId ??= `pay_${randomUUID().slice(0, 8)}`;
      return link.paymentId;
    },
    failNext: (route, fault) => faults.set(route, fault),
    requests: () => requestCount,
    stop: () => server.stop(true),
  };
}
