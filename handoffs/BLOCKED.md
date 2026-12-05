# TH1-3194 blockers

## 1. Fleet side not wired (another writer owns that worktree)

Candidate `e215b09a0e3585f1294519590b6cce33f3758a21` is on M4 only, in `~/Work/fleet-same-session-dev112-Gzd1OmBD/worktree`, branch `fix/th1-3194-fleet-same-session-closed`, clean and on no remote. This session did not write there.

Gap: Fleet sends the reply with `sdk.sendAgentMessage(agentId, answer, { messageId })` (`packages/worker/src/retained-clarification.ts:524`), the ordinary send. The daemon proof attaches only to a guarded keeper send, so that path never gets a receipt.

Wiring for the Fleet writer:

- Send with `keeper.agent.send_message.request`, `idempotencyKey` = the attempt's stable `messageId`.
- Call `markAccepted` (`retained-clarification.ts:114`, `retained-reply-journal.ts:524`) only when `keeper.agent.get_send_receipt.request` answers `delivered` and `proof.sessionIncarnation` equals the incarnation of the session that asked.
- Every other status keeps the journal's `unknown`. After restart call the receipt lookup, never the send.
- The candidate's supports gate is exact 0.18.1; this daemon patch is on 0.19.1.

## 2. Native signal missing, per provider

Proof needs the provider's own payload to return the client message ID. These adapters attach it from their own pending submission, so their sends stay `accepted` forever:

| Provider       | Where the ID is attached by the adapter                                                           | Missing signal                                        |
| -------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Claude         | `providers/claude/agent.ts:2950`, `:5440` (synthetic echo of the outgoing SDK message)            | SDK user-message replay carrying a caller-supplied ID |
| ACP            | `providers/acp-agent.ts:2341-2348`                                                                | `user_message_chunk` with a client message ID         |
| OpenCode v1    | `providers/opencode-agent.ts:2811`                                                                | message metadata round trip                           |
| OMP            | `providers/omp/agent.ts:1617`, `:2411`                                                            | same                                                  |
| Pi             | `providers/pi/agent.ts:1947`, `:2159`                                                             | same                                                  |
| Codex fallback | `providers/codex-app-server-agent.ts`, `?? this.activeClientMessageId` in `handleUserMessageItem` | thread item without `clientUserMessageId`             |

Paths are under `packages/server/src/server/agent/`.

## 3. Unverified

- That a real Codex app-server returns `clientUserMessageId` on the `userMessage` item is shown only with the fake app-server. It needs one live Codex turn on Studio.
- OpenCode v2 returns `paseoClientMessageId` in message metadata but delivers it as items, not timeline events, so it is not marked native yet.
