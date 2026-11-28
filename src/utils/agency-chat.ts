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
