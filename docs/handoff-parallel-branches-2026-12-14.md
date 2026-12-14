# Handoff: two parallel host-pipe branches (2026-12-14)

Two worktrees implement the same host MCP pipe from base `38e1988`:

| Branch | Worktree | Head |
|---|---|---|
| `feat/t3-acp-mcp` (this one) | `~/Desktop/gemini-web-acp` | `0a03b44` |
| `feat/thin-host-pipes` | `~/Desktop/gemini-web-acp-wt-pipes` | `f566a05` |

Both add `src/mcp-stdio.mjs`, host tool forwarding, `session/request_permission`, and
permission tests. They are not independent designs; they diverged from the same start.

## What this branch verified

- Offline suite: 63 tests pass, 0 fail, 0 skipped (hoster terminal, not sandbox).
- Real T3 thread ran `t3-code__t3_project_list` through the stdio pipe and returned real
  project names under Full Access, before and after the approval change.
- ACP permission shape is the nested `{ outcome: { outcome: "selected", optionId } }`.
  A flat-shape bug that denied every answer was found and fixed with a contract test.

## Differences that matter

1. **Native Gemini confirmation cards.** This branch routes the visible
   `remy-confirmation-card-v2` card to the host over the same permission request and
   clicks only after an allow answer. The parallel branch has not shown this.
   Keep the routing and drop the old `auto-allow.js` autonomous clicking.
2. **Image prompts.** The parallel branch adds ACP image prompt support and a screenshot
   loop. This branch does not. Keep that work when merging.
3. **Dead alias in the parallel branch.** `src/acp.mjs` defines both `answerToolPermission`
   and `answerHostToolPermission` with identical bodies. One must be deleted.
4. **Permission option ids.** This branch offers `allow-once` / `reject-once` with
   `allow_once` / `reject_once` kinds so T3 selects by kind. A merge must keep the kind
   mapping; T3 picks `allow_once` first.

## Recommended merge

1. Merge `feat/thin-host-pipes` into `feat/t3-acp-mcp` first, resolving `src/acp.mjs`,
   `src/daemon.mjs`, and `test/acp-host-mcp.test.mjs` by hand.
2. Keep image prompt code from `thin-host-pipes`.
3. Keep native card routing from this branch.
4. Delete the duplicate `answerToolPermission` alias.
5. Run `npm test` on the host machine and confirm 0 fail, 0 skipped.
6. Run one real T3 thread for host tools and one for image input.

## Merge Resolution Status (Completed on `main`)

`feat/t3-acp-mcp` (`c5f343f`) and `feat/thin-host-pipes` (`f275ef8`) have been merged cleanly onto `main`:

- Preserved **native Gemini confirmation card routing** (`APPROVAL_REQUEST` -> `requestToolPermission` with `source: 'native_card'` -> `APPROVE_CARD` -> `GWA_APPROVE_CARD` with `DENY_LABEL_RE` guard, never session-cached across distinct card fingerprints).
- Preserved **stable streaming `messageId` across late thoughts, trailing inline backtick preservation, and `computeThoughtUpdate` whole-segment replacement on rewritten thoughts** (`39348b9` + `c5f343f`).
- Preserved **ACP multimodal image prompts & automatic MCP screenshot visual loop** (`promptCapabilities.image: true`, `extractPromptPayload`, `attachImages` via `DataTransfer` paste + `<input type="file">` fallback + spinner wait).
- Removed duplicate `answerHostToolPermission` / `requestHostToolPermission` aliases so `answerToolPermission` and `requestToolPermission` are the single canonical methods.
- Preserved 3-option `ACP_PERMISSION_OPTIONS` (`allow_once`, `allow_always`, `reject_once`), strict nested `RequestPermissionResponse` validation (rejecting flat non-spec payloads), `readOnlyHint` auto-approval, WebCodex `kind` + uncollapsed symlink `locations`, and `session/load` immediate `updateSession(sessionId, { mcpServers })`.

## Remaining Live Smoke Checks on Host

- Run `npm test` in an unsandboxed host terminal (`72` tests, `0` fail, `0` skipped) and `launchctl kickstart -k gui/$UID/com.local.gemini-web-acp.daemon` + reload unpacked `extension/` in the managed Chrome 158 profile.
- Native card click on a real Gemini page, denial path in a real T3 thread, image attachment prompt in T3, and Orca end-to-end.
