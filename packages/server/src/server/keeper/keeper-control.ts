import { randomUUID } from "node:crypto";
import { KEEPER_CLIENT_MESSAGE_PREFIX } from "../client-message-id.js";
import type { Logger } from "pino";
import type {
  KeeperEvent,
  KeeperAnswerQuestionRequest,
  KeeperAnswerQuestionResponse,
  KeeperGetPendingRequestRequest,
  KeeperGetPendingRequestResponse,
  KeeperGetSendReceiptRequest,
  KeeperGetSendReceiptResponse,
  KeeperGetSnapshotResponse,
  KeeperReadEventsResponse,
  KeeperSendMessageRequest,
  KeeperSendMessageResponse,
  KeeperStateSummary,
} from "@getpaseo/protocol/messages";
import {
  AdmissionRefused,
  type AgentControlState,
  type AgentManager,
  type AgentManagerEvent,
  type SubmittedPromptEcho,
} from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import type { PermissionChange } from "../agent/tracked-permission-map.js";
import { withTimeout } from "../../utils/promise-timeout.js";
import type { KeeperEventInput, KeeperEventOutbox } from "./event-outbox.js";
import {
  type KeeperSendReceipts,
  type ReceiptOutcome,
  answerFingerprint,
  answerKey,
  sendFingerprint,
  sendKey,
} from "./send-receipts.js";

const DETAIL_INPUT_LIMIT = 8_000;
const DETAIL_TEXT_LIMIT = 2_000;
const DEFAULT_EVENT_LIMIT = 100;
const START_TIMEOUT_MS = 60_000;
const KEEPER_MESSAGE_PREFIX = KEEPER_CLIENT_MESSAGE_PREFIX;

type SendPayload = KeeperSendMessageResponse["payload"];
type AnswerPayload = KeeperAnswerQuestionResponse["payload"];
type AnswerReason = NonNullable<AnswerPayload["reason"]>;

export interface KeeperControlDeps {
  enabled: boolean;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  receipts: KeeperSendReceipts;
  answerReceipts: KeeperSendReceipts;
  outbox: KeeperEventOutbox;
  logger: Logger;
}

export class KeeperControl {
  private readonly seen = new Map<string, { incarnation: string | null; lifecycle: string }>();

  private stop: () => void = () => {};

  constructor(private readonly deps: KeeperControlDeps) {}

  /** Feeds the outbox from the manager; returns the unsubscribe. */
  start(): () => void {
    const manager = this.deps.agentManager;
    const offPermissions = manager.subscribePermissionChanges((change) =>
      this.onPermission(change),
    );
    const offEvents = manager.subscribe((event) => this.onManagerEvent(event), {
      replayState: false,
    });
    const offEchoes = manager.subscribeSubmittedPromptEchoes((echo) => this.onPromptEcho(echo));
    this.stop = () => {
      offPermissions();
      offEvents();
      offEchoes();
    };
    return this.stop;
  }

  /** Marks agents whose close outlived the shutdown timeout; their closure event may be missing. */
  noteUnclosed(agentIds: string[]): void {
    for (const agentId of agentIds) {
      this.emit({ category: "lifecycle", type: "lifecycle.close_timeout", agentId });
    }
  }

  async close(): Promise<void> {
    this.stop();
    await this.deps.outbox.flush();
    this.deps.outbox.close();
  }

  /** Set once the outbox latched a write error; the feed then stops advancing. */
  feedError(): string | null {
    const error = this.deps.outbox.lastWriteError();
    return error ? `event feed stalled: ${error.message}` : null;
  }

  get enabled(): boolean {
    return this.deps.enabled;
  }

  snapshot(agentId: string): KeeperGetSnapshotResponse["payload"]["snapshot"] {
    const state = this.deps.agentManager.getControlState(agentId);
    if (!state) return null;
    return {
      ...summarize(state),
      pending: state.pending.map((p) => ({ permissionRequestId: p.id, kind: p.kind })),
      eventCursor: this.deps.outbox.headCursor(),
    };
  }

  get bootId(): string {
    return this.deps.agentManager.bootId;
  }

  pendingDetail(req: KeeperGetPendingRequestRequest): KeeperGetPendingRequestResponse["payload"] {
    const base = { requestId: req.requestId, agentId: req.agentId, detail: null, error: null };
    const state = this.deps.agentManager.getControlState(req.agentId);
    if (!state) return { ...base, reason: "not_found" };
    if (state.sessionIncarnation !== req.expectedSessionIncarnation) {
      return { ...base, reason: "stale_incarnation" };
    }
    if (state.permissionGeneration !== req.expectedPermissionGeneration) {
      return { ...base, reason: "stale_generation" };
    }
    const found = state.pending.find((p) => p.id === req.permissionRequestId);
    if (!found) return { ...base, reason: "not_found" };
    const input = found.input === undefined ? null : JSON.stringify(found.input);
    const cut = (text: string | undefined, limit: number) => text?.slice(0, limit) ?? null;
    return {
      ...base,
      reason: null,
      detail: {
        permissionRequestId: found.id,
        kind: found.kind,
        name: found.name,
        title: cut(found.title, DETAIL_TEXT_LIMIT),
        description: cut(found.description, DETAIL_TEXT_LIMIT),
        input: cut(input ?? undefined, DETAIL_INPUT_LIMIT),
        truncated:
          (input?.length ?? 0) > DETAIL_INPUT_LIMIT ||
          (found.title?.length ?? 0) > DETAIL_TEXT_LIMIT ||
          (found.description?.length ?? 0) > DETAIL_TEXT_LIMIT,
      },
    };
  }

  async readEvents(
    cursor: string | null,
    limit: number | undefined,
    waitMs: number | undefined,
  ): Promise<Omit<KeeperReadEventsResponse["payload"], "requestId" | "error">> {
    return this.deps.outbox.read(cursor, limit ?? DEFAULT_EVENT_LIMIT, waitMs ?? 0);
  }

  async send(req: KeeperSendMessageRequest): Promise<SendPayload> {
    const reply = (result: string, reason: string | null, extra: Partial<SendPayload> = {}) => ({
      requestId: req.requestId,
      agentId: req.agentId,
      idempotencyKey: req.idempotencyKey,
      result,
      reason,
      delivery: null,
      current: null,
      error: null,
      ...extra,
    });
    const compared: { state: AgentControlState | null } = { state: null };
    const reject = (reason: string, state: AgentControlState | null = null) => {
      compared.state = state;
      return reply("rejected", reason, { current: state ? summarize(state) : null });
    };
    if (!this.deps.enabled) return reject("disabled");
    const { receipts } = this.deps;
    const fingerprint = sendFingerprint(req.text, req.onActiveTurn);
    const outcome = await receipts.serialize(req.agentId, req.idempotencyKey, async () => {
      const prior = await receipts.lookup(req.agentId, req.idempotencyKey, fingerprint);
      if (prior.kind === "duplicate") return reply("duplicate", null, { delivery: prior.delivery });
      if (prior.kind === "outcome_unknown") return reply("outcome_unknown", null);
      if (prior.kind === "idempotency_conflict") return reject("idempotency_conflict");
      const record = await this.deps.agentStorage.get(req.agentId);
      if (record?.archivedAt) return reject("agent_archived");
      return this.admitAndSend(req, fingerprint, reply, reject);
    });
    if (outcome.result === "rejected" && outcome.reason !== "disabled") {
      await this.recordRejected(req, outcome.reason, compared.state);
    }
    return outcome;
  }

  async answerQuestion(req: KeeperAnswerQuestionRequest): Promise<AnswerPayload> {
    const key = req.idempotencyKey;
    const receiptId = answerKey(req.agentId, key);
    const value = req.answer.kind === "option" ? req.answer.label : req.answer.text;
    const fingerprint = answerFingerprint(req.permissionRequestId, req.answer.kind, value);
    const reply = (
      result: AnswerPayload["result"],
      reason: AnswerReason | null,
      extra: Partial<AnswerPayload> = {},
    ): AnswerPayload => ({
      requestId: req.requestId,
      agentId: req.agentId,
      permissionRequestId: req.permissionRequestId,
      result,
      reason,
      receiptId: null,
      current: null,
      error: null,
      ...extra,
    });
    let compared: AgentControlState | null = null;
    const reject = (reason: AnswerReason, state: AgentControlState | null = null) => {
      compared = state;
      return reply("rejected", reason, { current: state ? summarize(state) : null });
    };
    if (!this.deps.enabled) return reject("disabled");
    const { agentManager, answerReceipts } = this.deps;
    const outcome = await answerReceipts.serialize(req.agentId, key, async () => {
      const prior = await answerReceipts.lookup(req.agentId, key, fingerprint);
      if (prior.kind === "duplicate") return reply("duplicate", null, { receiptId });
      if (prior.kind === "outcome_unknown") return reply("outcome_unknown", null, { receiptId });
      if (prior.kind === "idempotency_conflict") return reject("idempotency_conflict");
      const record = await this.deps.agentStorage.get(req.agentId);
      if (record?.archivedAt) return reject("agent_archived");

      let reserved: ReceiptOutcome | null = null;
      try {
        const admitted = await agentManager.admitGuarded(
          req.agentId,
          {
            expectedSessionIncarnation: req.expectedSessionIncarnation,
            expectedPermissionGeneration: req.expectedPermissionGeneration,
            allowPendingPermissions: true,
            reserve: async (seen) => {
              const validation = validateQuestion(seen, req);
              if (validation) return { ok: false, reason: validation };
              const found = await answerReceipts.reserve(req.agentId, key, fingerprint, {
                bootId: this.bootId,
                sessionIncarnation: seen.sessionIncarnation,
                permissionGeneration: seen.permissionGeneration,
              });
              if (found.kind !== "none") {
                reserved = found;
                return { ok: false, reason: `receipt_${found.kind}` };
              }
              const latest = await this.deps.agentStorage.get(req.agentId);
              if (!latest?.archivedAt) return { ok: true };
              await this.releaseAnswerReceipt(req.agentId, key);
              return { ok: false, reason: "agent_archived" };
            },
            release: () => this.releaseAnswerReceipt(req.agentId, key),
          },
          async (context) => {
            const validation = validateQuestion(context.state, req);
            if (validation) throw new AdmissionRefused(validation);
            await agentManager.respondToPermissionHeld(context, req.permissionRequestId, {
              behavior: "allow",
              updatedInput: {
                answers: { [questionText(context.state, req.permissionRequestId)]: value },
              },
            });
            await answerReceipts.complete(req.agentId, key, fingerprint, "answered", {
              bootId: this.bootId,
              sessionIncarnation: context.state.sessionIncarnation,
              permissionGeneration: context.state.permissionGeneration,
            });
            return agentManager.getControlState(req.agentId);
          },
        );
        if ("rejected" in admitted) {
          const reserveOutcome = reserved as ReceiptOutcome | null;
          if (reserveOutcome?.kind === "duplicate") return reply("duplicate", null, { receiptId });
          if (reserveOutcome?.kind === "outcome_unknown")
            return reply("outcome_unknown", null, { receiptId });
          if (reserveOutcome?.kind === "idempotency_conflict")
            return reject("idempotency_conflict");
          return reject(admitted.rejected as AnswerReason, admitted.state);
        }
        return reply("accepted", null, {
          receiptId,
          current: admitted.value ? summarize(admitted.value) : null,
        });
      } catch (error) {
        return reply("outcome_unknown", null, { receiptId, error: messageOf(error) });
      }
    });
    if (outcome.result === "rejected") {
      try {
        await this.recordAnswerRejected(req, outcome.reason, compared);
      } catch (error) {
        return reply("outcome_unknown", null, { error: messageOf(error) });
      }
    }
    return outcome;
  }

  private async releaseAnswerReceipt(agentId: string, key: string): Promise<void> {
    let last: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.deps.answerReceipts.release(agentId, key);
        return;
      } catch (error) {
        last = error;
      }
    }
    throw last;
  }

  private async recordAnswerRejected(
    req: KeeperAnswerQuestionRequest,
    reason: AnswerReason | null,
    state: AgentControlState | null,
  ): Promise<void> {
    this.deps.outbox.append({
      category: "answer",
      type: "answer.rejected",
      agentId: req.agentId,
      bootId: this.bootId,
      sessionIncarnation: state?.sessionIncarnation ?? null,
      permissionGeneration: state?.permissionGeneration ?? null,
      permissionRequestId: req.permissionRequestId,
      turnId: null,
      lifecycle: null,
      reason,
      answerKey: answerKey(req.agentId, req.idempotencyKey),
    });
    await this.deps.outbox.flush();
  }

  /** Daemon-side proof that a rejected send was attempted; durable before the reply goes out. */
  private async recordRejected(
    req: KeeperSendMessageRequest,
    reason: string | null,
    state: AgentControlState | null,
  ): Promise<void> {
    const { outbox, logger } = this.deps;
    outbox.append({
      category: "send",
      type: "send.rejected",
      agentId: req.agentId,
      bootId: this.bootId,
      sessionIncarnation: state?.sessionIncarnation ?? null,
      permissionGeneration: state?.permissionGeneration ?? null,
      permissionRequestId: null,
      turnId: null,
      lifecycle: null,
      reason,
      sendKey: sendKey(req.agentId, req.idempotencyKey),
    });
    try {
      await outbox.flush();
    } catch (error) {
      logger.error({ err: error, agentId: req.agentId }, "Keeper reject event flush failed");
    }
  }

  private async admitAndSend(
    req: KeeperSendMessageRequest,
    fingerprint: string,
    reply: (result: string, reason: string | null, extra?: Partial<SendPayload>) => SendPayload,
    reject: (reason: string, state?: AgentControlState | null) => SendPayload,
  ): Promise<SendPayload> {
    const { agentManager, receipts } = this.deps;
    let admitted;
    const matched: { state: AgentControlState | null } = { state: null };
    const held: { outcome: ReceiptOutcome | null } = { outcome: null };
    const nonce = randomUUID();
    try {
      admitted = await agentManager.admitGuarded(
        req.agentId,
        {
          expectedSessionIncarnation: req.expectedSessionIncarnation,
          expectedPermissionGeneration: req.expectedPermissionGeneration,
          allowPendingPermissions: req.allowPendingPermissions,
          // Identity recorded in the receipt is what the lane compared and matched, not the request.
          reserve: async (seen) => {
            const outcome = await receipts.reserve(req.agentId, req.idempotencyKey, fingerprint, {
              bootId: this.bootId,
              sessionIncarnation: seen.sessionIncarnation,
              permissionGeneration: seen.permissionGeneration,
              nonce,
            });
            if (outcome.kind !== "none") {
              held.outcome = outcome;
              return { ok: false, reason: `receipt_${outcome.kind}` };
            }
            const latest = await this.deps.agentStorage.get(req.agentId);
            if (!latest?.archivedAt) return { ok: true };
            await this.releaseReceipt(req);
            return { ok: false, reason: "agent_archived" };
          },
          release: () => this.releaseReceipt(req),
        },
        async (context) => {
          matched.state = context.state;
          const options = {
            clientMessageId: `${KEEPER_MESSAGE_PREFIX}${nonce}:${req.idempotencyKey}`,
          };
          if (context.state.hasActiveTurn) {
            if (req.onActiveTurn === "reject") throw new AdmissionRefused("turn_active");
            // Steering keeps the current turn: acknowledge the provider's accepted
            // steer result, without waiting for a new-turn event that may never arrive.
            await agentManager.steerHeld(context, req.text, options);
            return "steered";
          }
          const iterator = agentManager.startTurnHeld(context, req.text, options);
          // The first event means the provider accepted the turn, even if it then ends at once.
          // One continuation drains the rest, also when the result arrives after the timeout.
          const firstEvent = iterator.next();
          void firstEvent.then(
            (first) => drain(iterator, this.deps.logger, req.agentId, first.done === true),
            () => undefined,
          );
          await withTimeout({
            promise: firstEvent,
            timeoutMs: START_TIMEOUT_MS,
            label: "keeper turn start",
          });
          return "turn_started";
        },
      );
    } catch (error) {
      return reply("outcome_unknown", null, { error: messageOf(error) });
    }
    if ("rejected" in admitted) {
      const prior = held.outcome;
      if (prior?.kind === "duplicate")
        return reply("duplicate", null, { delivery: prior.delivery });
      if (prior?.kind === "outcome_unknown") return reply("outcome_unknown", null);
      if (prior?.kind === "idempotency_conflict") return reject("idempotency_conflict");
      return reject(admitted.rejected, admitted.state);
    }
    try {
      const matchedState = matched.state;
      if (!matchedState) throw new Error("admitted without a matched state");
      await receipts.complete(req.agentId, req.idempotencyKey, fingerprint, admitted.value, {
        bootId: this.bootId,
        sessionIncarnation: matchedState.sessionIncarnation,
        permissionGeneration: matchedState.permissionGeneration,
        nonce,
      });
    } catch (error) {
      // The provider may have the message; the pending receipt makes every retry report that.
      return reply("outcome_unknown", null, { error: messageOf(error) });
    }
    const current = agentManager.getControlState(req.agentId);
    return reply("accepted", null, {
      delivery: admitted.value,
      current: current ? summarize(current) : null,
    });
  }

  /** Queued behind the send it echoes, so the stream never waits on receipt I/O. */
  private onPromptEcho(echo: SubmittedPromptEcho): void {
    // An id the adapter attached from its own bookkeeping says nothing about the provider.
    if (!echo.native || echo.fromHistory) return;
    if (!echo.clientMessageId.startsWith(KEEPER_MESSAGE_PREFIX)) return;
    const rest = echo.clientMessageId.slice(KEEPER_MESSAGE_PREFIX.length);
    const split = rest.indexOf(":");
    if (split <= 0) return;
    const nonce = rest.slice(0, split);
    const key = rest.slice(split + 1);
    const { receipts, outbox, logger } = this.deps;
    const bootId = this.bootId;
    void receipts
      .serialize(echo.agentId, key, async () => {
        const outcome = await receipts.attachEcho(echo.agentId, key, { ...echo, bootId, nonce });
        if (outcome.kind !== "delivered" && outcome.kind !== "ambiguous") return;
        const delivered = outcome.kind === "delivered";
        outbox.append({
          category: "send",
          type: delivered ? "send.delivered" : "send.delivery_ambiguous",
          agentId: echo.agentId,
          bootId,
          sessionIncarnation: echo.sessionIncarnation,
          permissionGeneration: null,
          permissionRequestId: null,
          turnId: echo.turnId,
          lifecycle: null,
          reason: delivered ? null : outcome.reason,
          sendKey: sendKey(echo.agentId, key),
          providerMessageId: echo.providerMessageId,
          providerSessionId: echo.providerSessionId,
        });
        await outbox.flush();
      })
      .catch((error: unknown) => {
        logger.error({ err: error, agentId: echo.agentId }, "Keeper delivery proof failed");
      });
  }

  /** Waits for the key's lane, so the answer includes any send or echo already under way. */
  async sendReceipt(
    req: KeeperGetSendReceiptRequest,
  ): Promise<KeeperGetSendReceiptResponse["payload"]> {
    const { receipts } = this.deps;
    const { status, receipt } = await receipts.serialize(req.agentId, req.idempotencyKey, () =>
      receipts.inspect(req.agentId, req.idempotencyKey),
    );
    const admission = receipt?.admission;
    return {
      requestId: req.requestId,
      agentId: req.agentId,
      idempotencyKey: req.idempotencyKey,
      sendKey: sendKey(req.agentId, req.idempotencyKey),
      bootId: this.bootId,
      status,
      delivery: receipt?.delivery ?? null,
      admission: admission
        ? { bootId: admission.bootId, sessionIncarnation: admission.sessionIncarnation }
        : null,
      proof: status === "delivered" ? (receipt?.proof ?? null) : null,
      reason: receipt?.ambiguity ?? null,
      error: null,
    };
  }

  /** A rejection means nothing was sent, so the receipt must go; one retry, then the error surfaces. */
  private async releaseReceipt(req: KeeperSendMessageRequest): Promise<void> {
    const { receipts, logger } = this.deps;
    let last: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await receipts.release(req.agentId, req.idempotencyKey);
        return;
      } catch (error) {
        last = error;
        logger.error({ err: error, agentId: req.agentId }, "Keeper receipt release failed");
      }
    }
    throw last;
  }

  private emit(
    input: Partial<KeeperEventInput> & Pick<KeeperEventInput, "category" | "type" | "agentId">,
  ) {
    const state = this.deps.agentManager.getControlState(input.agentId);
    const event: KeeperEventInput = {
      bootId: this.bootId,
      sessionIncarnation: state?.sessionIncarnation ?? null,
      permissionGeneration: state?.permissionGeneration ?? null,
      permissionRequestId: null,
      turnId: null,
      lifecycle: state?.lifecycle ?? null,
      ...input,
    };
    this.deps.outbox.append(event);
  }

  private onPermission(change: PermissionChange): void {
    const category = change.kind === "question" ? "question" : "permission";
    this.deps.outbox.append({
      category,
      type: `${category}.${change.change}`,
      agentId: change.agentId,
      bootId: this.bootId,
      sessionIncarnation: change.sessionIncarnation,
      permissionGeneration: change.generation,
      permissionRequestId: change.requestId,
      turnId: null,
      lifecycle: null,
    });
  }

  private onManagerEvent(event: AgentManagerEvent): void {
    if (event.type === "agent_state") {
      const id = event.agent.id;
      const incarnation = event.agent.sessionIncarnation ?? null;
      const lifecycle = event.agent.lifecycle;
      const before = this.seen.get(id);
      this.seen.set(id, { incarnation, lifecycle });
      if (before && before.incarnation !== incarnation) {
        this.emit({ category: "lifecycle", type: "lifecycle.session_replaced", agentId: id });
      } else if (!before || before.lifecycle !== lifecycle) {
        this.emit({ category: "lifecycle", type: "lifecycle.changed", agentId: id, lifecycle });
      }
      return;
    }
    if (event.type !== "agent_stream") return;
    const kind = event.event.type;
    if (kind !== "turn_completed" && kind !== "turn_failed" && kind !== "turn_canceled") return;
    this.emit({
      category: "turn_complete",
      type: `turn.${kind.slice("turn_".length)}`,
      agentId: event.agentId,
      turnId: event.event.turnId ?? null,
    });
  }
}

function summarize(state: AgentControlState): KeeperStateSummary {
  return {
    sessionIncarnation: state.sessionIncarnation,
    permissionGeneration: state.permissionGeneration,
    pendingPermissionCount: state.pending.length,
    lifecycle: state.lifecycle,
    hasActiveTurn: state.hasActiveTurn,
  };
}

function questionText(state: AgentControlState, requestId: string): string {
  const request = state.pending.find((pending) => pending.id === requestId);
  const input = request?.input;
  const questions = input && Array.isArray(input.questions) ? input.questions : [];
  const first = questions[0];
  if (!first || typeof first !== "object" || typeof first.question !== "string") {
    throw new AdmissionRefused("unsupported_question");
  }
  return first.question;
}

function validateQuestion(
  state: AgentControlState,
  req: KeeperAnswerQuestionRequest,
): AnswerReason | null {
  const pending = state.pending.find((item) => item.id === req.permissionRequestId);
  if (!pending) return "question_not_found";
  if (pending.kind !== "question" || pending.name !== "AskUserQuestion") return "not_question";
  const input = pending.input;
  const questions = input && Array.isArray(input.questions) ? input.questions : [];
  if (questions.length !== 1) return "unsupported_question";
  const question = questions[0];
  if (
    !question ||
    typeof question !== "object" ||
    typeof question.question !== "string" ||
    !question.question.trim() ||
    question.multiSelect === true
  ) {
    return "unsupported_question";
  }
  const value = req.answer.kind === "option" ? req.answer.label : req.answer.text;
  if (
    !value.trim() ||
    value.trim() !== value ||
    [...value].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 32 || code === 127;
    })
  )
    return "invalid_answer";
  const options = Array.isArray(question.options) ? question.options : [];
  if (req.answer.kind === "option") {
    if (
      !options.some(
        (option: unknown) =>
          option && typeof option === "object" && "label" in option && option.label === value,
      )
    ) {
      return "invalid_answer";
    }
  } else if (question.allowOther !== true) {
    return "invalid_answer";
  }
  return null;
}

async function drain(
  iterator: AsyncGenerator<unknown>,
  logger: Logger,
  agentId: string,
  finished: boolean,
): Promise<void> {
  if (finished) return;
  try {
    for await (const _ of iterator) {
      // Events reach consumers through manager subscribers.
    }
  } catch (error) {
    logger.error({ err: error, agentId }, "Keeper send stream failed");
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type { KeeperEvent };
