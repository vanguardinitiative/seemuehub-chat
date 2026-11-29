/**
 * `sentByMember`: the agency team member who wrote a message the agency's
 * selling account sent (services/agency-chat.ts). It is for the agency's own
 * view, so it leaves this service only on a read made AS the agency (the
 * X-Seemue-Acting-For header, or a socket that joined the agency's room).
 * Everything else - the buyer's REST reads, every socket room a participant
 * or a conversation page is in, the backend push - goes through these, which
 * take it off. Pure: no Mongo, no Redis.
 */

export const SENT_BY_MEMBER = "sentByMember" as const;

/** The message without sentByMember; anything that is not an object as it is. */
export const withoutSentByMember = <T>(message: T): T => {
  if (!message || typeof message !== "object" || Array.isArray(message)) return message;
  if (!Object.prototype.hasOwnProperty.call(message, SENT_BY_MEMBER)) return message;
  const { [SENT_BY_MEMBER]: _member, ...rest } = message as Record<string, unknown>;
  return rest as T;
};

/** Every message of a page without sentByMember. */
export const withoutSentByMembers = <T>(messages: readonly T[] | null | undefined): T[] =>
  Array.isArray(messages) ? messages.map((message) => withoutSentByMember(message)) : [];

const OBJECT_ID = /^[0-9a-f]{24}$/;

/**
 * The socket room an agency's acting members join (socket/agency.ts):
 * `agency:{sellerUserId}`, built only from a valid id (lowercased), so it
 * always matches `^agency:[0-9a-f]{24}$`. Null for anything else - never a
 * bare `agency:`.
 */
export const agencyRoomOf = (sellerUserId: unknown): string | null => {
  const id = typeof sellerUserId === "string" ? sellerUserId.trim().toLowerCase() : "";
  return OBJECT_ID.test(id) ? `agency:${id}` : null;
};

/**
 * Whether a socket acts for this selling account: it has a verified user
 * (`userId`, set only from a valid token by socketAuthMiddleware), its
 * handshake asked for this account (`auth.actingFor`), and it is not that
 * account itself. Only such a socket may see the account's sentByMember;
 * its sends were authorised by the backend as they came in (socket/handlers.ts).
 */
export const socketActsFor = (
  socketData: { userId?: unknown; actingFor?: unknown } | null | undefined,
  sellerUserId: unknown
): boolean => {
  const seller = typeof sellerUserId === "string" ? sellerUserId.trim().toLowerCase() : "";
  if (!OBJECT_ID.test(seller)) return false;
  const userId = typeof socketData?.userId === "string" ? socketData.userId.toLowerCase() : "";
  const actingFor = typeof socketData?.actingFor === "string" ? socketData.actingFor.toLowerCase() : "";
  return userId !== "" && actingFor === seller && userId !== seller;
};
