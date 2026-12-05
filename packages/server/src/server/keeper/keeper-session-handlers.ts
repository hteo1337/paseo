import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { KeeperControl } from "./keeper-control.js";

type Emit = (message: SessionOutboundMessage) => void;

export function dispatchKeeperMessage(
  control: KeeperControl | null,
  msg: SessionInboundMessage,
  emit: Emit,
): Promise<void> | undefined {
  switch (msg.type) {
    case "keeper.agent.get_snapshot.request":
      return (async () => {
        const enabled = control?.enabled === true;
        emit({
          type: "keeper.agent.get_snapshot.response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            bootId: enabled ? control.bootId : "",
            snapshot: enabled ? control.snapshot(msg.agentId) : null,
            error: enabled ? control.feedError() : "disabled",
          },
        });
      })();
    case "keeper.agent.send_message.request":
      return (async () => {
        const payload = control?.enabled
          ? await control.send(msg).catch((error: unknown) => ({
              requestId: msg.requestId,
              agentId: msg.agentId,
              idempotencyKey: msg.idempotencyKey,
              result: "rejected",
              reason: "send_failed",
              delivery: null,
              current: null,
              error: error instanceof Error ? error.message : String(error),
            }))
          : {
              requestId: msg.requestId,
              agentId: msg.agentId,
              idempotencyKey: msg.idempotencyKey,
              result: "rejected",
              reason: "disabled",
              delivery: null,
              current: null,
              error: null,
            };
        emit({ type: "keeper.agent.send_message.response", payload });
      })();
    case "keeper.agent.answer_question.request":
      return (async () => {
        const payload = control?.enabled
          ? await control.answerQuestion(msg).catch((error: unknown) => ({
              requestId: msg.requestId,
              agentId: msg.agentId,
              permissionRequestId: msg.permissionRequestId,
              result: "outcome_unknown" as const,
              reason: null,
              receiptId: null,
              current: null,
              error: error instanceof Error ? error.message : String(error),
            }))
          : {
              requestId: msg.requestId,
              agentId: msg.agentId,
              permissionRequestId: msg.permissionRequestId,
              result: "rejected" as const,
              reason: "disabled" as const,
              receiptId: null,
              current: null,
              error: null,
            };
        emit({ type: "keeper.agent.answer_question.response", payload });
      })();
    case "keeper.agent.get_pending_request.request":
      return (async () => {
        const payload = control?.enabled
          ? control.pendingDetail(msg)
          : {
              requestId: msg.requestId,
              agentId: msg.agentId,
              reason: "disabled",
              detail: null,
              error: null,
            };
        emit({ type: "keeper.agent.get_pending_request.response", payload });
      })();
    case "keeper.agent.get_send_receipt.request":
      return (async () => {
        const off = (reason: string | null, error: string | null) => ({
          requestId: msg.requestId,
          agentId: msg.agentId,
          idempotencyKey: msg.idempotencyKey,
          sendKey: "",
          bootId: "",
          status: "unknown",
          delivery: null,
          admission: null,
          proof: null,
          reason,
          error,
        });
        const payload = control?.enabled
          ? await control
              .sendReceipt(msg)
              .catch((error: unknown) =>
                off(null, error instanceof Error ? error.message : String(error)),
              )
          : off("disabled", null);
        emit({ type: "keeper.agent.get_send_receipt.response", payload });
      })();
    case "keeper.events.read.request":
      return (async () => {
        const page = control?.enabled
          ? await control.readEvents(msg.cursor, msg.limit, msg.waitMs)
          : { events: [], nextCursor: "", headCursor: "", resyncRequired: false };
        emit({
          type: "keeper.events.read.response",
          payload: {
            requestId: msg.requestId,
            ...page,
            error: control?.enabled ? control.feedError() : "disabled",
          },
        });
      })();
    default:
      return undefined;
  }
}
