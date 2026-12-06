import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { writeJsonFileAtomic } from "../atomic-file.js";

export interface ReceiptAdmission {
  bootId: string;
  sessionIncarnation: string;
  permissionGeneration: number;
  /** Random per admission; only an echo carrying it can bind to this receipt. */
  nonce?: string;
}

const ReceiptSchema = z.object({
  fingerprint: z.string(),
  // Optional on read so receipts written before this field existed still parse.
  admission: z
    .object({
      bootId: z.string(),
      sessionIncarnation: z.string(),
      permissionGeneration: z.number().int().nonnegative(),
      nonce: z.string().optional(),
    })
    .optional(),
  state: z.enum(["pending", "completed"]),
  delivery: z.string().nullable(),
  proof: z
    .object({
      bootId: z.string(),
      sessionIncarnation: z.string(),
      providerSessionId: z.string().nullable(),
      providerMessageId: z.string(),
      providerTurnId: z.string().nullable(),
      turnId: z.string(),
      observedAt: z.string(),
    })
    .optional(),
  /** Set once an echo contradicted the admission or an earlier proof; never cleared. */
  ambiguity: z.enum(["session_mismatch", "conflicting_echo"]).optional(),
});

export type Receipt = z.infer<typeof ReceiptSchema>;
export type DeliveryProof = NonNullable<Receipt["proof"]>;

export interface EchoIdentity {
  bootId: string;
  nonce: string;
  sessionIncarnation: string | null;
  providerSessionId: string | null;
  providerMessageId: string | null;
  providerTurnId: string | null;
  turnId: string | null;
}

export type EchoOutcome =
  | { kind: "none" | "unchanged" }
  | { kind: "delivered"; proof: DeliveryProof }
  | { kind: "ambiguous"; reason: NonNullable<Receipt["ambiguity"]> };

export type ReceiptStatus = "none" | "pending" | "accepted" | "delivered" | "ambiguous" | "unknown";

export type ReceiptOutcome =
  | { kind: "none" }
  | { kind: "duplicate"; delivery: string | null }
  | { kind: "outcome_unknown" }
  | { kind: "idempotency_conflict" };

/**
 * Durable at-most-once record for keeper sends. A receipt exists only once a send was admitted:
 * "pending" survives a crash or timeout and blocks resending, "completed" answers retries.
 */
export class KeeperSendReceipts {
  private readonly tails = new Map<string, Promise<unknown>>();

  constructor(private readonly directory: string) {}

  /** Serializes everything for one key, so a retry waits for the attempt it repeats. */
  serialize<T>(agentId: string, key: string, operation: () => Promise<T>): Promise<T> {
    const id = digest(agentId, key);
    const run = (this.tails.get(id) ?? Promise.resolve()).catch(() => undefined).then(operation);
    const tail = run.catch(() => undefined);
    this.tails.set(id, tail);
    void tail.finally(() => {
      if (this.tails.get(id) === tail) this.tails.delete(id);
    });
    return run;
  }

  async lookup(agentId: string, key: string, fingerprint: string): Promise<ReceiptOutcome> {
    let receipt: Receipt | null;
    try {
      receipt = await this.read(agentId, key);
    } catch {
      return { kind: "outcome_unknown" };
    }
    if (!receipt) return { kind: "none" };
    if (receipt.fingerprint !== fingerprint) return { kind: "idempotency_conflict" };
    if (receipt.state === "completed") return { kind: "duplicate", delivery: receipt.delivery };
    return { kind: "outcome_unknown" };
  }

  async reserve(
    agentId: string,
    key: string,
    fingerprint: string,
    admission: ReceiptAdmission,
  ): Promise<ReceiptOutcome> {
    const existing = await this.lookup(agentId, key, fingerprint);
    if (existing.kind !== "none") return existing;
    await writeJsonFileAtomic(this.file(agentId, key), {
      fingerprint,
      admission,
      state: "pending",
      delivery: null,
    });
    return existing;
  }

  async release(agentId: string, key: string): Promise<void> {
    await rm(this.file(agentId, key), { force: true });
  }

  async complete(
    agentId: string,
    key: string,
    fingerprint: string,
    delivery: string,
    admission: ReceiptAdmission,
  ): Promise<void> {
    await writeJsonFileAtomic(this.file(agentId, key), {
      fingerprint,
      admission,
      state: "completed",
      delivery,
    });
  }

  /**
   * Binds a native echo to the receipt. Only an echo from the admitted boot and session with a
   * provider message id and a turn id is proof; a contradicting one makes the receipt ambiguous.
   */
  async attachEcho(agentId: string, key: string, echo: EchoIdentity): Promise<EchoOutcome> {
    const receipt = await this.read(agentId, key);
    if (!receipt) return { kind: "none" };
    // Another sender reusing the key cannot know the nonce; its echo neither proves nor taints.
    if (!receipt.admission?.nonce || receipt.admission.nonce !== echo.nonce)
      return { kind: "unchanged" };
    if (receipt.ambiguity) return { kind: "unchanged" };
    const admitted =
      receipt.admission?.bootId === echo.bootId &&
      receipt.admission.sessionIncarnation === echo.sessionIncarnation;
    const mark = async (reason: NonNullable<Receipt["ambiguity"]>): Promise<EchoOutcome> => {
      await writeJsonFileAtomic(this.file(agentId, key), { ...receipt, ambiguity: reason });
      return { kind: "ambiguous", reason };
    };
    if (receipt.proof) {
      if (!admitted) return { kind: "unchanged" };
      const sameMessage =
        (echo.providerMessageId ?? receipt.proof.providerMessageId) ===
        receipt.proof.providerMessageId;
      const sameTurn = (echo.turnId ?? receipt.proof.turnId) === receipt.proof.turnId;
      return sameMessage && sameTurn ? { kind: "unchanged" } : mark("conflicting_echo");
    }
    if (!admitted) return mark("session_mismatch");
    if (!echo.providerMessageId || !echo.turnId || !echo.sessionIncarnation) {
      return { kind: "unchanged" };
    }
    const proof: DeliveryProof = {
      bootId: echo.bootId,
      sessionIncarnation: echo.sessionIncarnation,
      providerSessionId: echo.providerSessionId,
      providerMessageId: echo.providerMessageId,
      providerTurnId: echo.providerTurnId,
      turnId: echo.turnId,
      observedAt: new Date().toISOString(),
    };
    await writeJsonFileAtomic(this.file(agentId, key), { ...receipt, proof });
    return { kind: "delivered", proof };
  }

  /** Read-only view for reconciling after a restart; it never reserves, so it cannot cause a send. */
  async inspect(
    agentId: string,
    key: string,
  ): Promise<{ status: ReceiptStatus; receipt: Receipt | null }> {
    let receipt: Receipt | null;
    try {
      receipt = await this.read(agentId, key);
    } catch {
      return { status: "unknown", receipt: null };
    }
    if (!receipt) return { status: "none", receipt };
    if (receipt.ambiguity) return { status: "ambiguous", receipt };
    if (receipt.proof) return { status: "delivered", receipt };
    return { status: receipt.state === "completed" ? "accepted" : "pending", receipt };
  }

  private file(agentId: string, key: string): string {
    return path.join(this.directory, `${digest(agentId, key)}.json`);
  }

  private async read(agentId: string, key: string): Promise<Receipt | null> {
    try {
      return ReceiptSchema.parse(JSON.parse(await readFile(this.file(agentId, key), "utf8")));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  }
}

/** Stable id of a send attempt: hex sha256 over length-prefixed ("sendkey", agentId, idempotencyKey). */
export function sendKey(agentId: string, key: string): string {
  return digest("sendkey", agentId, key);
}

export function sendFingerprint(text: string, onActiveTurn: string): string {
  return digest("send", text, onActiveTurn);
}

/** Public answer receipt identity uses a domain distinct from send receipt identity. */
export function answerKey(agentId: string, key: string): string {
  return digest("answerkey", agentId, key);
}

export function answerFingerprint(
  permissionRequestId: string,
  kind: string,
  value: string,
): string {
  return digest("answer", permissionRequestId, kind, value);
}

function digest(...parts: string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(`${part.length}:${part}`);
  return hash.digest("hex");
}
