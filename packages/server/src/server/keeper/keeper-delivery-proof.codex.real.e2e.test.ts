import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { expect, test } from "vitest";
import { CodexAppServerAgentClient } from "../agent/providers/codex-app-server-agent.js";
import { createDaemonTestContext } from "../test-utils/index.js";

// TH1-3194: a real Codex app-server must return the keeper's client message ID on
// its own thread item, or a guarded reply can never be proven delivered.
test("a guarded keeper reply to a real Codex session ends as delivered with native proof", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "keeper-proof-codex-"));
  const logger = pino({ level: "silent" });
  const ctx = await createDaemonTestContext({
    agentClients: { codex: new CodexAppServerAgentClient(logger) },
    keeperControlEnabled: true,
    logger,
  });
  try {
    const agent = await ctx.client.createAgent({
      cwd,
      provider: "codex",
      modeId: "full-access",
      thinkingOptionId: "low",
    });
    const { snapshot, bootId } = await ctx.client.keeperGetSnapshot(agent.id);
    expect(snapshot?.sessionIncarnation).toBeTruthy();
    const key = "live-reply-1";
    const sent = await ctx.client.keeperSendMessage({
      agentId: agent.id,
      text: "Reply exactly: PONG",
      idempotencyKey: key,
      expectedSessionIncarnation: snapshot!.sessionIncarnation!,
      expectedPermissionGeneration: snapshot!.permissionGeneration,
      onActiveTurn: "reject",
    });
    expect(sent).toMatchObject({
      result: "accepted",
      delivery: "turn_started",
    });

    await ctx.client.waitForFinish(agent.id, 180_000);
    const receipt = await ctx.client.keeperGetSendReceipt({
      agentId: agent.id,
      idempotencyKey: key,
    });
    expect(receipt).toMatchObject({
      status: "delivered",
      admission: { bootId, sessionIncarnation: snapshot!.sessionIncarnation },
      proof: { bootId, sessionIncarnation: snapshot!.sessionIncarnation },
    });
    for (const field of ["providerSessionId", "providerMessageId", "providerTurnId", "turnId"])
      expect(receipt.proof, field).toHaveProperty(field, expect.stringMatching(/\S/));

    const retry = await ctx.client.keeperSendMessage({
      agentId: agent.id,
      text: "Reply exactly: PONG",
      idempotencyKey: key,
      expectedSessionIncarnation: snapshot!.sessionIncarnation!,
      expectedPermissionGeneration: snapshot!.permissionGeneration,
      onActiveTurn: "reject",
    });
    expect(retry).toMatchObject({ result: "duplicate" });
    const timeline = await ctx.client.fetchAgentTimeline(agent.id, {
      limit: 100,
    });
    const users = timeline.entries.filter((entry) => entry.item.type === "user_message");
    expect(users).toHaveLength(1);
  } finally {
    await ctx.cleanup();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 300_000);
