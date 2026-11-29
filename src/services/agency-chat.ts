import axios from "axios";
import { internalRequestOptions, type InternalRequestOptions } from "@/utils/internal-request";
import { Types } from "mongoose";
import { env } from "@/config/env";
import { cache as redisCache } from "@/config/redis";
import { conversationModel } from "@/models/conversation";
import { orderModel } from "@/models/order";
import { idString, isObjectIdString } from "@/utils/ids";

/**
 * Agency teams in their order chats (PR 10; seemuehub-backend #110).
 *
 * An agency sells on .com through ONE user account, its "selling account"
 * (Organization.sellerUserId). An order conversation's participants stay the
 * buyer and that account. A member of the agency whose role holds
 * `orders:fulfil` lists, reads and answers the agency's ORDER conversations
 * AS the selling account:
 *
 * - REST: the request sends `X-Seemue-Acting-For: <selling account id>`, the
 *   same header the backend's seller-side routes take.
 * - Socket: the handshake sends `auth: { token, actingFor }`.
 *
 * Every such read and send is authorised by the backend, `POST
 * {BACKEND_URL}/api/v1/internal/provider-access/authorize` with the shared
 * CHAT_INTERNAL_KEY, `permission: "orders:fulfil"`. The answer is kept in
 * Redis for AUTH_CACHE_SECONDS (5 s), refusals included, so a member who is
 * removed, demoted or whose agency is suspended loses access within seconds.
 * The backend unreachable, slow, unconfigured or answering anything else is
 * AgencyChatUnavailableError: callers fail closed (503).
 *
 * Acting reaches only the order conversations the agency SELLS: the
 * conversation has the selling account as a participant, an orderId, and the
 * backend's order names that account as its seller (models/order.ts). Never
 * its purchases, never its private or support chats.
 *
 * What the buyer sees does not change: a member's message is stored with
 * `sender` = the selling account. The member is kept as `sentByMember`, for
 * the agency's own view only (utils/agency-chat.ts strips it everywhere else).
 *
 * Without the header or the field, nothing here runs. AGENCY_CHAT_ENABLED=false
 * ignores both.
 */

export const ACTING_FOR_HEADER = "x-seemue-acting-for";
export const PROVIDER_ACCESS_PATH = "/api/v1/internal/provider-access/authorize";
export const AUTH_TIMEOUT_MS = 2_000;
export const AUTH_CACHE_SECONDS = 5;
/** The permission the chat asks for: fulfilling orders includes their chat (backend organization.policy.ts). */
export const ORDER_CHAT_PERMISSION = "orders:fulfil";

export type AgencyRefusalCode = "AGENCY_MEMBERSHIP_REQUIRED" | "AGENCY_PERMISSION_DENIED" | "AGENCY_NOT_APPROVED";
const REFUSAL_CODES: readonly string[] = ["AGENCY_MEMBERSHIP_REQUIRED", "AGENCY_PERMISSION_DENIED", "AGENCY_NOT_APPROVED"];

export const AGENCY_REFUSAL_MESSAGES: Record<AgencyRefusalCode | "ACTING_FOR_INVALID" | "AGENCY_CHAT_UNAVAILABLE", string> = {
  AGENCY_MEMBERSHIP_REQUIRED: "You are not on this agency's team, so you cannot act for it",
  AGENCY_PERMISSION_DENIED: "Your role in this agency does not allow this",
  AGENCY_NOT_APPROVED: "This agency is not approved or is suspended, so no one can act for it right now",
  ACTING_FOR_INVALID: "X-Seemue-Acting-For must be the agency's selling account id",
  AGENCY_CHAT_UNAVAILABLE: "The agency's access could not be checked right now; try again shortly",
};

/** The backend refused the member (403). */
export class AgencyChatRefusal extends Error {
  constructor(readonly code: AgencyRefusalCode | "ACTING_FOR_INVALID", readonly status: 400 | 403 = 403) {
    super(AGENCY_REFUSAL_MESSAGES[code]);
    this.name = "AgencyChatRefusal";
  }
}

/** The backend could not be asked, or did not answer with a decision: fail closed (503). */
export class AgencyChatUnavailableError extends Error {
  readonly code = "AGENCY_CHAT_UNAVAILABLE";
  constructor(reason: string) {
    super(reason);
    this.name = "AgencyChatUnavailableError";
  }
}

/** Who a request acts as: the selling account, and the user doing it. */
export interface AgencyActing {
  /** The agency's selling account: the participant the request reads and sends as. */
  sellerUserId: string;
  /** The signed-in user. */
  actorUserId: string;
  /** True for a team member; false when the selling account itself asked for the agency view. */
  delegated: boolean;
  organizationId: string | null;
  role: string | null;
}

export interface AgencyAuthDecision {
  allow: boolean;
  code?: string;
  delegated?: boolean;
  organizationId?: string | null;
  role?: string | null;
}

export interface AgencyChatDeps {
  /** Read per call: the configuration as it is now. */
  config: () => { backendUrl?: string; internalKey?: string; enabled: boolean };
  post: (url: string, body: unknown, options: InternalRequestOptions) => Promise<{ data?: unknown }>;
  cache: { get: (key: string) => Promise<string | null>; set: (key: string, value: string, ttlSeconds: number) => Promise<void> };
}

const defaultDeps: AgencyChatDeps = {
  config: () => ({ backendUrl: env.BACKEND_URL, internalKey: env.CHAT_INTERNAL_KEY, enabled: env.AGENCY_CHAT_ENABLED !== "false" }),
  // maxRedirects: 0 whatever the caller passed: the key never follows a redirect.
  post: (url, body, options) => axios.post(url, body, { ...options, maxRedirects: 0 }),
  // Looked up per call, so a test's stand-in for config/redis is the one used.
  cache: {
    get: async (key) => redisCache.get(key),
    set: async (key, value, ttlSeconds) => redisCache.set(key, value, ttlSeconds),
  },
};

/**
 * One answer per selling account and member, for AUTH_CACHE_SECONDS. Both
 * must be 24-hex ids (authorizeAgencyActing checks them first), so the key
 * is always `agencychat:auth:{24 hex}:{24 hex}`.
 */
export const agencyAuthCacheKey = (sellerUserId: string, actorUserId: string) =>
  `agencychat:auth:${sellerUserId.toLowerCase()}:${actorUserId.toLowerCase()}`;

/** A 24-hex id, lowercased; "" for anything else. */
const hexId = (value: unknown): string => {
  const id = typeof value === "string" ? value.trim().toLowerCase() : "";
  return isObjectIdString(id) ? id : "";
};

const asDecision = (data: unknown): AgencyAuthDecision | null =>
  data && typeof data === "object" && typeof (data as { allow?: unknown }).allow === "boolean" ? (data as AgencyAuthDecision) : null;

/**
 * The backend's decision on `actorUserId` acting as `sellerUserId` in order
 * chats. The selling account itself is allowed without asking. Both have to
 * be 24-hex ids: anything else is refused (MEMBERSHIP_REQUIRED) before the
 * cache or the backend is asked. resolveAgencyActing answers a malformed
 * header with ACTING_FOR_INVALID before it gets here.
 */
export const authorizeAgencyActing = async (
  actorUserIdRaw: string,
  sellerUserIdRaw: string,
  deps: AgencyChatDeps = defaultDeps
): Promise<AgencyAuthDecision> => {
  const sellerUserId = hexId(sellerUserIdRaw);
  const actorUserId = hexId(actorUserIdRaw);
  if (!sellerUserId || !actorUserId) return { allow: false, code: "AGENCY_MEMBERSHIP_REQUIRED" };
  if (actorUserId === sellerUserId) return { allow: true, delegated: false, organizationId: null, role: null };
  const key = agencyAuthCacheKey(sellerUserId, actorUserId);
  const hit = await deps.cache.get(key).catch(() => null);
  if (hit) {
    try {
      const cached = asDecision(JSON.parse(hit));
      if (cached) return cached;
    } catch {
      // Not a value this wrote: ask the backend.
    }
  }

  const { backendUrl, internalKey } = deps.config();
  if (!backendUrl || !internalKey) throw new AgencyChatUnavailableError("BACKEND_URL or CHAT_INTERNAL_KEY is not set");
  let decision: AgencyAuthDecision | null;
  try {
    const response = await deps.post(
      `${backendUrl.replace(/\/+$/, "")}${PROVIDER_ACCESS_PATH}`,
      { actorUserId, sellerUserId, permission: ORDER_CHAT_PERMISSION },
      internalRequestOptions(internalKey, AUTH_TIMEOUT_MS)
    );
    decision = asDecision((response?.data as { data?: unknown } | undefined)?.data);
  } catch (error) {
    // Ids and the status only.
    const status = (error as { response?: { status?: number } })?.response?.status ?? null;
    const code = (error as { code?: string })?.code ?? null;
    console.warn(JSON.stringify({ msg: "agency_chat_backend_failed", status, code }));
    throw new AgencyChatUnavailableError("backend provider-access authorize failed");
  }
  if (!decision) throw new AgencyChatUnavailableError("backend answered without a decision");
  await deps.cache.set(key, JSON.stringify(decision), AUTH_CACHE_SECONDS).catch(() => {});
  return decision;
};

/**
 * What a request with an acting value acts as, or null when it has none (or
 * the feature is off): the caller themselves, as always. Throws
 * AgencyChatRefusal (400 malformed, 403 refused) or AgencyChatUnavailableError.
 */
export const resolveAgencyActing = async (
  actorUserId: string,
  actingFor: unknown,
  deps: AgencyChatDeps = defaultDeps
): Promise<AgencyActing | null> => {
  if (actingFor === undefined || actingFor === null || (typeof actingFor === "string" && actingFor.trim() === "")) return null;
  if (!deps.config().enabled) return null;
  const sellerUserId = typeof actingFor === "string" ? actingFor.trim().toLowerCase() : "";
  if (!isObjectIdString(sellerUserId)) throw new AgencyChatRefusal("ACTING_FOR_INVALID", 400);
  const decision = await authorizeAgencyActing(actorUserId, sellerUserId, deps);
  if (!decision.allow) {
    throw new AgencyChatRefusal(
      REFUSAL_CODES.includes(String(decision.code)) ? (decision.code as AgencyRefusalCode) : "AGENCY_MEMBERSHIP_REQUIRED"
    );
  }
  return {
    sellerUserId,
    actorUserId,
    delegated: actorUserId !== sellerUserId,
    organizationId: decision.organizationId ?? null,
    role: decision.role ?? null,
  };
};

/** The header's value on an Express request, trimmed; undefined when absent or blank. */
export const actingForOfRequest = (req: { headers: Record<string, unknown> }): string | undefined => {
  const raw = req.headers?.[ACTING_FOR_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
};

// ---- who sells an order (immutable, so kept) ----

const SELLER_CACHE_LIMIT = 5_000;
const sellers = new Map<string, string | null>();

/** Forget the order sellers this instance remembers (tests). */
export const forgetOrderSellers = () => sellers.clear();

/**
 * The account that sells `orderId`, or null for an order that does not
 * exist. An order's seller never changes, so the answer is kept (a bounded
 * map; the oldest goes first). A missing order is not kept: it may be the
 * backend's write that has not landed yet.
 */
export const orderSellerOf = async (orderId: unknown): Promise<string | null> => {
  const id = idString(orderId);
  if (!id || !isObjectIdString(id)) return null;
  if (sellers.has(id)) return sellers.get(id) ?? null;
  const order = await orderModel.findById(id).select("seller").lean<{ seller?: unknown } | null>();
  const seller = idString(order?.seller);
  if (!seller) return null;
  if (sellers.size >= SELLER_CACHE_LIMIT) sellers.delete(sellers.keys().next().value as string);
  sellers.set(id, seller);
  return seller;
};

/** Of these order ids, the ones `sellerUserId` sells. One query for the ones not yet known. */
export const ordersSoldBy = async (orderIds: readonly unknown[], sellerUserId: string): Promise<Set<string>> => {
  const ids = [...new Set(orderIds.map((id) => idString(id)).filter((id): id is string => Boolean(id) && isObjectIdString(id)))];
  const sold = new Set<string>();
  const unknown: string[] = [];
  for (const id of ids) {
    if (sellers.has(id)) {
      if (sellers.get(id) === sellerUserId) sold.add(id);
    } else unknown.push(id);
  }
  if (unknown.length > 0) {
    const orders = await orderModel
      .find({ _id: { $in: unknown.map((id) => new Types.ObjectId(id)) } })
      .select("seller")
      .lean<Array<{ _id: unknown; seller?: unknown }>>();
    for (const order of orders) {
      const id = idString(order._id);
      const seller = idString(order.seller);
      if (!id || !seller) continue;
      if (sellers.size >= SELLER_CACHE_LIMIT) sellers.delete(sellers.keys().next().value as string);
      sellers.set(id, seller);
      if (seller === sellerUserId) sold.add(id);
    }
  }
  return sold;
};

/** Order conversations `sellerUserId` takes part in (the list's filter; the orders it sold are kept after). */
export const agencyListFilter = (sellerUserId: string) => ({
  "participants.user": new Types.ObjectId(sellerUserId),
  orderId: { $exists: true, $ne: null },
});

/**
 * The conversation, when it is an order conversation the selling account
 * SELLS: it is a participant, and the order's seller. Null otherwise - not
 * there, not theirs, not an order's, or an order it bought.
 */
export const findAgencyConversation = async <T = any>(
  conversationId: string,
  sellerUserId: string,
  select = "_id orderId"
): Promise<T | null> => {
  if (!isObjectIdString(conversationId)) return null;
  const conversation = await conversationModel
    .findOne({ _id: conversationId, ...agencyListFilter(sellerUserId) })
    .select(`${select} orderId`)
    .lean<T & { orderId?: unknown }>();
  if (!conversation) return null;
  return (await orderSellerOf(conversation.orderId)) === sellerUserId ? conversation : null;
};

/** The same by orderId (GET /messages/histories). */
export const findAgencyConversationByOrder = async <T = any>(orderId: string, sellerUserId: string, select = "_id"): Promise<T | null> => {
  if (!isObjectIdString(orderId)) return null;
  if ((await orderSellerOf(orderId)) !== sellerUserId) return null;
  return conversationModel
    .findOne({ ...agencyListFilter(sellerUserId), orderId })
    .select(select)
    .lean<T>();
};
