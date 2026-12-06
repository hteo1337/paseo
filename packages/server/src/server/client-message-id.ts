import { v4 as uuidv4 } from "uuid";

/** Only the keeper send may use this prefix; its echo is the keeper's delivery proof. */
export const KEEPER_CLIENT_MESSAGE_PREFIX = "keeper:";

export class ReservedClientMessageIdError extends Error {
  constructor() {
    super("reserved_client_message_id");
  }
}

export function assertClientMessageIdAllowed(clientMessageId: string | undefined): void {
  if (clientMessageId?.trim().startsWith(KEEPER_CLIENT_MESSAGE_PREFIX))
    throw new ReservedClientMessageIdError();
}

export function normalizeClientMessageId(clientMessageId: string | undefined): string | undefined {
  if (typeof clientMessageId !== "string") {
    return undefined;
  }
  assertClientMessageIdAllowed(clientMessageId);
  const trimmed = clientMessageId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveClientMessageId(
  clientMessageId: string | undefined,
  generateId: () => string = uuidv4,
): string {
  return normalizeClientMessageId(clientMessageId) ?? generateId();
}
