import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";
import { ControllableAgentClient } from "../test-utils/controllable-agent-client.js";
import { KeeperSendReceipts, sendKey } from "./send-receipts.js";

interface Harness {
  ctx: DaemonTestContext;
  provider: ControllableAgentClient;
  agentId: string;
  receiptDir: string;
}

let harness: Harness | null = null;

async function setup(): Promise<Harness> {
  const provider = new ControllableAgentClient("codex");
  const ctx = await createDaemonTestContext({
    agentClients: { codex: provider },
    keeperControlEnabled: true,
  });
  const cwd = mkdtempSync(path.join(tmpdir(), "keeper-proof-"));
  const agent = await ctx.client.createAgent({ provider: "codex", cwd, title: "keeper" });
  const receiptDir = path.join(ctx.daemon.paseoHome, "keeper-send-receipts");
  harness = { ctx, provider, agentId: agent.id, receiptDir };
  return harness;
}

afterEach(async () => {
  await harness?.ctx.cleanup();
  harness = null;
}, 60_000);

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function observe(h: Harness) {
  const { snapshot, bootId } = await h.ctx.client.keeperGetSnapshot(h.agentId);
  if (!snapshot?.sessionIncarnation) throw new Error("no live snapshot");
  return { ...snapshot, bootId, incarnation: snapshot.sessionIncarnation };
}

const SECRET = "REPLY-TEXT-MUST-NOT-LEAK";

function sendParams(h: Harness, seen: Awaited<ReturnType<typeof observe>>, key: string) {
  return {
    agentId: h.agentId,
    text: `${SECRET} ${key}`,
    idempotencyKey: key,
    expectedSessionIncarnation: seen.incarnation,
    expectedPermissionGeneration: seen.permissionGeneration,
    onActiveTurn: "reject" as const,
  };
}

// The id the daemon sent: only the admission's own nonce binds an echo to the receipt.
async function sentId(h: Harness, key: string): Promise<string> {
  const { receipt: stored } = await new KeeperSendReceipts(h.receiptDir).inspect(h.agentId, key);
  return `keeper:${stored?.admission?.nonce}:${key}`;
}

const receipt = (h: Harness, key: string) =>
  h.ctx.client.keeperGetSendReceipt({ agentId: h.agentId, idempotencyKey: key });

async function settled(h: Harness, key: string, status: string) {
  await until(async () => (await receipt(h, key)).status === status, `${key} ${status}`);
  return receipt(h, key);
}

describe("keeper reply delivery proof", () => {
  test("the acknowledgement is not delivery; the native echo in the admitted session is", async () => {
    const h = await setup();
    const seen = await observe(h);
    expect(await receipt(h, "r1")).toMatchObject({ status: "none", proof: null });

    const reply = await h.ctx.client.keeperSendMessage(sendParams(h, seen, "r1"));
    expect(reply).toMatchObject({ result: "accepted", delivery: "turn_started" });
    expect(await receipt(h, "r1")).toMatchObject({
      status: "accepted",
      proof: null,
      admission: { bootId: seen.bootId, sessionIncarnation: seen.incarnation },
    });

    h.provider.session.echoUserMessage({
      clientMessageId: await sentId(h, "r1"),
      messageId: "provider-msg-1",
      turnId: "ctl-turn-0",
      text: `${SECRET} r1`,
    });
    const proven = await settled(h, "r1", "delivered");
    expect(proven.proof).toMatchObject({
      bootId: seen.bootId,
      sessionIncarnation: seen.incarnation,
      providerSessionId: h.provider.session.id,
      providerMessageId: "provider-msg-1",
      providerTurnId: "native-ctl-turn-0",
      turnId: "ctl-turn-0",
    });

    const page = await h.ctx.client.keeperReadEvents({ cursor: null, limit: 100, waitMs: 2_000 });
    const delivered = page.events.filter((event) => event.type === "send.delivered");
    expect(delivered).toEqual([
      expect.objectContaining({
        category: "send",
        sendKey: sendKey(h.agentId, "r1"),
        sessionIncarnation: seen.incarnation,
        turnId: "ctl-turn-0",
        providerMessageId: "provider-msg-1",
        providerSessionId: h.provider.session.id,
      }),
    ]);

    // A restarted worker reads the same answer from disk and a retry never sends again.
    const afterRestart = await new KeeperSendReceipts(h.receiptDir).inspect(h.agentId, "r1");
    expect(afterRestart).toMatchObject({ status: "delivered" });
    const retry = await h.ctx.client.keeperSendMessage(sendParams(h, await observe(h), "r1"));
    expect(retry).toMatchObject({ result: "duplicate", delivery: "turn_started" });
    expect(h.provider.callsOf("startTurn")).toHaveLength(1);
    expect(h.provider.sessions).toHaveLength(1);

    const disk = readdirSync(h.receiptDir).map((f) => readFileSync(path.join(h.receiptDir, f)));
    expect(JSON.stringify([page, proven]) + disk.join("")).not.toContain(SECRET);
  });

  test("an echo that arrives before the start is acknowledged is bound to the accepted turn", async () => {
    const h = await setup();
    const seen = await observe(h);
    const release = h.provider.holdStartTurn();
    const sending = h.ctx.client.keeperSendMessage(sendParams(h, seen, "r2"));
    await until(() => h.provider.heldStarts === 1, "held start");
    h.provider.session.echoUserMessage({
      clientMessageId: await sentId(h, "r2"),
      messageId: "early-msg",
    });
    release();
    expect(await sending).toMatchObject({ result: "accepted", delivery: "turn_started" });
    const proven = await settled(h, "r2", "delivered");
    expect(proven.proof).toMatchObject({
      sessionIncarnation: seen.incarnation,
      providerMessageId: "early-msg",
      turnId: "ctl-turn-0",
    });
  });

  test("a steered reply is proven in the turn that was already running", async () => {
    const h = await setup();
    await h.ctx.client.keeperSendMessage(sendParams(h, await observe(h), "r3a"));
    const busy = await observe(h);
    const steer = { ...sendParams(h, busy, "r3b"), onActiveTurn: "steer" as const };
    expect(await h.ctx.client.keeperSendMessage(steer)).toMatchObject({ delivery: "steered" });
    expect(await receipt(h, "r3b")).toMatchObject({ status: "accepted", proof: null });
    h.provider.session.echoUserMessage({
      clientMessageId: await sentId(h, "r3b"),
      messageId: "steer-msg",
      turnId: "ctl-turn-0",
    });
    const proven = await settled(h, "r3b", "delivered");
    expect(proven.proof).toMatchObject({ providerMessageId: "steer-msg", turnId: "ctl-turn-0" });
    expect(await receipt(h, "r3a")).toMatchObject({ status: "accepted", proof: null });
    expect(h.provider.callsOf("startTurn")).toHaveLength(1);
  });

  test("an echo without provider ids proves nothing; a conflicting one is ambiguous for good", async () => {
    const h = await setup();
    const seen = await observe(h);
    await h.ctx.client.keeperSendMessage(sendParams(h, seen, "r4"));
    h.provider.session.echoUserMessage({
      clientMessageId: await sentId(h, "r4"),
      turnId: "ctl-turn-0",
    });
    // The adapter's own guess carries every id and still counts for nothing.
    h.provider.session.echoUserMessage({
      clientMessageId: await sentId(h, "r4"),
      messageId: "guessed-msg",
      turnId: "ctl-turn-0",
      native: false,
    });
    h.provider.session.echoUserMessage({
      clientMessageId: await sentId(h, "r4"),
      messageId: "msg-a",
      turnId: "ctl-turn-0",
    });
    expect((await settled(h, "r4", "delivered")).proof?.providerMessageId).toBe("msg-a");
    h.provider.session.echoUserMessage({
      clientMessageId: await sentId(h, "r4"),
      messageId: "msg-b",
      turnId: "ctl-turn-0",
    });
    expect(await settled(h, "r4", "ambiguous")).toMatchObject({
      proof: null,
      reason: "conflicting_echo",
    });
    const page = await h.ctx.client.keeperReadEvents({ cursor: null, limit: 100 });
    expect(page.events.map((event) => event.type)).toContain("send.delivery_ambiguous");
    expect(h.provider.callsOf("startTurn")).toHaveLength(1);
  });

  test("an echo that reuses the key without the admission's nonce is ignored", async () => {
    const h = await setup();
    await h.ctx.client.keeperSendMessage(sendParams(h, await observe(h), "r6"));
    for (const clientMessageId of ["keeper:r6", "keeper:guess:r6"]) {
      h.provider.session.echoUserMessage({
        clientMessageId,
        messageId: "forged",
        turnId: "ctl-turn-0",
      });
    }
    h.provider.session.echoUserMessage({
      clientMessageId: await sentId(h, "r6"),
      messageId: "real-msg",
      turnId: "ctl-turn-0",
    });
    expect((await settled(h, "r6", "delivered")).proof?.providerMessageId).toBe("real-msg");
    h.provider.session.echoUserMessage({
      clientMessageId: "keeper:guess:r6",
      messageId: "forged-2",
      turnId: "ctl-turn-0",
    });
    const page = await h.ctx.client.keeperReadEvents({ cursor: null, limit: 100, waitMs: 500 });
    expect(page.events.map((event) => event.type)).not.toContain("send.delivery_ambiguous");
    expect(await receipt(h, "r6")).toMatchObject({ status: "delivered" });
  });

  test("an ordinary send cannot reuse the keeper id it read from the timeline", async () => {
    const h = await setup();
    await h.ctx.client.keeperSendMessage(sendParams(h, await observe(h), "r7"));
    const timeline = await h.ctx.client.fetchAgentTimeline(h.agentId, { limit: 50 });
    const keeperId = JSON.stringify(timeline).match(/keeper:[0-9a-f-]{36}:r7/)?.[0];
    expect(keeperId).toBe(await sentId(h, "r7"));
    const forged = await h.ctx.client
      .sendAgentMessage(h.agentId, "forged", { messageId: keeperId })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(String(forged)).toContain("reserved_client_message_id");
    expect(await receipt(h, "r7")).toMatchObject({ status: "accepted" });
    expect(h.provider.callsOf("startTurn")).toHaveLength(1);
    expect(h.provider.callsOf("steerActiveTurn") ?? []).toHaveLength(0);
  });

  test("an echo from a replaced session is never delivery in the original one", async () => {
    const h = await setup();
    const seen = await observe(h);
    h.provider.finishOnStart = true;
    await h.ctx.client.keeperSendMessage(sendParams(h, seen, "r5"));
    await until(async () => !(await observe(h)).hasActiveTurn, "turn end");
    await h.ctx.daemon.daemon.agentManager.reloadAgentSession(h.agentId);
    expect(h.provider.sessions).toHaveLength(2);
    h.provider.session.echoUserMessage({
      clientMessageId: await sentId(h, "r5"),
      messageId: "other-session-msg",
      turnId: "ctl-turn-0",
    });
    expect(await settled(h, "r5", "ambiguous")).toMatchObject({
      proof: null,
      reason: "session_mismatch",
      admission: { sessionIncarnation: seen.incarnation },
    });
    expect(h.provider.callsOf("startTurn")).toHaveLength(1);
  });
});
