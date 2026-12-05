# TH1-3194 blockers

## 1. Fleet candidate `e215b09` not found

The retained-journal commit could not be resolved, so the Fleet side is not wired. Searched: every git checkout under the M5 home, the Studio checkouts, `git fetch --all` in fleet-orchestrator, and the GitHub API for the hteo1337 repos. M4 was not checked. Needed: the repository and branch that hold `e215b09`.

Fleet contract once found: mark a reply `delivered` only when `keeper.agent.get_send_receipt.request` answers `delivered` and `proof.sessionIncarnation` equals the incarnation of the session that asked. Every other status is `unknown`.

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
