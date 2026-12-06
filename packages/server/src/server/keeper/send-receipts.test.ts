import { mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { KeeperSendReceipts, type EchoIdentity } from "./send-receipts.js";

const ADMISSION = {
  bootId: "boot-1",
  sessionIncarnation: "inc-1",
  permissionGeneration: 3,
  nonce: "n-1",
};
const ECHO: EchoIdentity = {
  bootId: "boot-1",
  nonce: "n-1",
  sessionIncarnation: "inc-1",
  providerSessionId: "provider-session",
  providerMessageId: "msg-1",
  providerTurnId: "native-turn-1",
  turnId: "turn-1",
};

function store() {
  const directory = mkdtempSync(path.join(tmpdir(), "keeper-receipts-"));
  return { directory, receipts: new KeeperSendReceipts(directory) };
}

describe("keeper send receipt delivery proof", () => {
  test("an echo for a send that was never admitted creates nothing", async () => {
    const { directory, receipts } = store();
    expect(await receipts.attachEcho("a", "k", ECHO)).toEqual({ kind: "none" });
    expect(readdirSync(directory)).toEqual([]);
    expect(await receipts.inspect("a", "k")).toEqual({ status: "none", receipt: null });
  });

  test("an exact echo proves a send whose acknowledgement was lost, without unblocking a resend", async () => {
    const { directory, receipts } = store();
    await receipts.reserve("a", "k", "fp", ADMISSION);
    expect((await receipts.inspect("a", "k")).status).toBe("pending");
    expect(await receipts.attachEcho("a", "k", ECHO)).toMatchObject({ kind: "delivered" });
    // A new store is what a restarted daemon sees.
    const restarted = new KeeperSendReceipts(directory);
    expect(await restarted.inspect("a", "k")).toMatchObject({
      status: "delivered",
      receipt: { state: "pending", proof: { providerMessageId: "msg-1", turnId: "turn-1" } },
    });
    expect(await restarted.lookup("a", "k", "fp")).toEqual({ kind: "outcome_unknown" });
    expect(await restarted.reserve("a", "k", "fp", ADMISSION)).toEqual({ kind: "outcome_unknown" });
  });

  test("an incomplete echo leaves the receipt unproven and a repeat changes nothing", async () => {
    const { receipts } = store();
    await receipts.reserve("a", "k", "fp", ADMISSION);
    await receipts.complete("a", "k", "fp", "turn_started", ADMISSION);
    for (const missing of [{ providerMessageId: null }, { turnId: null }]) {
      expect(await receipts.attachEcho("a", "k", { ...ECHO, ...missing })).toEqual({
        kind: "unchanged",
      });
    }
    expect((await receipts.inspect("a", "k")).status).toBe("accepted");
    expect(await receipts.attachEcho("a", "k", ECHO)).toMatchObject({ kind: "delivered" });
    expect(await receipts.attachEcho("a", "k", ECHO)).toEqual({ kind: "unchanged" });
    expect(await receipts.lookup("a", "k", "fp")).toEqual({
      kind: "duplicate",
      delivery: "turn_started",
    });
  });

  test("an echo after a restart or from another session is ambiguous, not delivery", async () => {
    for (const other of [{ bootId: "boot-2" }, { sessionIncarnation: "inc-2" }]) {
      const { receipts } = store();
      await receipts.reserve("a", "k", "fp", ADMISSION);
      await receipts.complete("a", "k", "fp", "turn_started", ADMISSION);
      expect(await receipts.attachEcho("a", "k", { ...ECHO, ...other })).toEqual({
        kind: "ambiguous",
        reason: "session_mismatch",
      });
      // Ambiguity is final: a later exact echo cannot turn it into proof.
      expect(await receipts.attachEcho("a", "k", ECHO)).toEqual({ kind: "unchanged" });
      expect((await receipts.inspect("a", "k")).status).toBe("ambiguous");
    }
  });

  test("a second provider message or turn for one reply is ambiguous", async () => {
    for (const other of [{ providerMessageId: "msg-2" }, { turnId: "turn-2" }]) {
      const { receipts } = store();
      await receipts.reserve("a", "k", "fp", ADMISSION);
      await receipts.attachEcho("a", "k", ECHO);
      expect(await receipts.attachEcho("a", "k", { ...ECHO, ...other })).toEqual({
        kind: "ambiguous",
        reason: "conflicting_echo",
      });
      expect((await receipts.inspect("a", "k")).status).toBe("ambiguous");
    }
  });

  test("a proven receipt ignores an echo replayed by a later boot", async () => {
    const { receipts } = store();
    await receipts.reserve("a", "k", "fp", ADMISSION);
    await receipts.attachEcho("a", "k", ECHO);
    const replay = { ...ECHO, bootId: "boot-2", providerMessageId: "msg-9" };
    expect(await receipts.attachEcho("a", "k", replay)).toEqual({ kind: "unchanged" });
    expect((await receipts.inspect("a", "k")).status).toBe("delivered");
  });

  test("an echo without this admission's nonce neither proves nor taints the receipt", async () => {
    const { receipts } = store();
    await receipts.reserve("a", "k", "fp", ADMISSION);
    await receipts.complete("a", "k", "fp", "turn_started", ADMISSION);
    const forged = { ...ECHO, nonce: "guess" };
    expect(await receipts.attachEcho("a", "k", forged)).toEqual({ kind: "unchanged" });
    expect((await receipts.inspect("a", "k")).status).toBe("accepted");
    expect(await receipts.attachEcho("a", "k", ECHO)).toMatchObject({ kind: "delivered" });
    const conflicting = { ...forged, providerMessageId: "msg-2" };
    expect(await receipts.attachEcho("a", "k", conflicting)).toEqual({ kind: "unchanged" });
    expect((await receipts.inspect("a", "k")).status).toBe("delivered");
  });

  test("a receipt without an admitted identity or one that cannot be read is unknown", async () => {
    const { directory, receipts } = store();
    await receipts.reserve("a", "k", "fp", ADMISSION);
    const [file] = readdirSync(directory);
    writeFileSync(
      path.join(directory, file),
      JSON.stringify({ fingerprint: "fp", state: "completed", delivery: "turn_started" }),
    );
    // Without a nonce no echo can be attributed to this send, so none proves or taints it.
    expect(await receipts.attachEcho("a", "k", ECHO)).toEqual({ kind: "unchanged" });
    expect((await receipts.inspect("a", "k")).status).toBe("accepted");
    writeFileSync(path.join(directory, file), "{ torn");
    expect(await receipts.inspect("a", "k")).toEqual({ status: "unknown", receipt: null });
    await expect(receipts.attachEcho("a", "k", ECHO)).rejects.toThrow();
  });
});
