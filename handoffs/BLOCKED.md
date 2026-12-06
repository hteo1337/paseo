# TH1-3194 blockers

## 1. Fleet side wired at adapter level only

Fleet commit `8eff982` on M4, branch `fix/th1-3194-fleet-keeper-wiring`, worktree `~/.paseo/worktrees/th1-3194-fleet-keeper-wiring`, from `9862cf0`. The Fleet repository has no remote on M4, so the commit is local. Another writer owns `~/Work/fleet-same-session-dev112-Gzd1OmBD/worktree` (branch `fix/th1-3194-fleet-same-session-closed`, last commit `9862cf0`); it was not written.

The retained adapter now holds the asking session's boot and incarnation, sends with the guarded keeper send and calls `markAccepted` only on the exact `delivered` receipt. Still missing in Fleet, all outside this stage:

- Resolved in Fleet `32e20a8`: the journal persists the keeper identity (three columns in the draft SQL) and accepts `codex` owners.
- The journal SQL is a review-only draft; the table is installed in no database.
- No dispatch permit and no authority verifier exist, so nothing calls the adapter outside the fixture.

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
