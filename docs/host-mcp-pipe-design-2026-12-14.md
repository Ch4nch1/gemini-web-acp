# Host MCP pipe and permission alignment (2026-12-14)

> **`v0.3.0` (2026-12-15) Alignment Note**: Building on these initial design notes, `v0.3.0` shipped the following production refinements (see [`README.md`](../README.md) and [`host-orchestrator-handoff-2026-12-14.md`](host-orchestrator-handoff-2026-12-14.md)): (1) MCP `2025-06-18` `ToolAnnotations` (`readOnlyHint`, `destructiveHint`, `openWorldHint`) are preserved end-to-end so `readOnlyHint: true` tools skip unnecessary prompts while `openWorldHint: true` orchestration tools force HITL approval even under `--yolo`; (2) `remy-confirmation-card-v2` native cards now default to manual browser focus handoff (`FOCUS_TAB` + `focusManagedWindow`) unless `GEMINI_WEB_ACP_AUTO_CLICK_NATIVE_CARD=1` is set; (3) mid-stream DOM reflow tail truncation (`5c`) is resolved via parity-aware tail-anchor delta alignment and authoritative `TURN_DONE` reconciliation.

Design notes for `feat/t3-acp-mcp`. Scope: T3 Code and Orca supply MCP servers on
`session/new`, `session/load`, and `session/resume`. This file records the contract,
the code that implements it, and the parts that are not verified.

## 1. Contract

| Item | Rule |
|---|---|
| Input | `params.mcpServers` array from the ACP host |
| Accepted | `stdio` descriptors with an absolute `command`, string `args`, and `name`/`value` env entries |
| Rejected | `http`, `sse`, and `acp` descriptors. `acp` is the unstable MCP-over-ACP transport, which this branch does not support |
| Lifetime | One server process per session, created on first tool use, closed on `session/close`, `session/delete`, and daemon shutdown |
| Storage | Memory only. Descriptors can carry host credentials, so they never enter SQLite, prompts, or logs |
| Tool names | `<sanitized server name>__<tool name>` |
| Prompt exposure | Tool names and schemas in the loopback header, never env values |
| Execution | Host tools call the host MCP server. WebCodex tools keep the existing path |
| Permission | Every host tool call sends `session/request_permission` and waits for the host answer |
| Default on missing answer | Deny. Cancellation, timeout, and malformed answers never execute |

## 2. Why host tools do not depend on WebCodex

An earlier version collected host tools only inside the WebCodex `try` block. When the
session `cwd` had no WebCodex project, the whole tool header was skipped and the host
tools were never listed. A real T3 thread showed the failure. The fix collects WebCodex
tools and host tools independently, then joins them.

Evidence: a test copies the prompt the coordinator sends and asserts that
`host__project_list` appears while `resolveContext` throws. See
`test/acp-host-mcp.test.mjs`.

## 3. Permission semantics

The host decides. This bridge does not invent a policy table.

- Full Access: T3 answers `allow-once` (or `allow-always`). The call runs.
- Auto-Accept Edits: T3 decides by tool kind and path. The bridge forwards that answer unchanged.
- Approval Required: T3 returns a user decision. Denied calls return a failed tool result.
- No answer, cancel, or timeout: the bridge reports a failed tool result and never runs the tool.

Verified ACP shape: the response is `{ outcome: { outcome: "selected", optionId } }`.
The first implementation compared the outer object, so every answer looked like a denial.
A contract test now covers allow, reject, cancel, and the legacy flat shape.

Tool kind note: host MCP tools are sent as `kind: "other"`. That is intentional: a
`read` kind would let T3 auto-approve without a prompt. They are not marked `edit`
because the bridge does not know the host tool's real effect, and `edit` would let
Auto-Accept Edits approve them inside the workspace.

## 4. Files

| File | Role |
|---|---|
| `src/mcp-stdio.mjs` | Descriptor filter, stdio JSON-RPC client, per-session registry |
| `src/acp.mjs` | Forwards `mcpServers`, sends `session/request_permission`, forwards the answer |
| `src/daemon.mjs` | Registers servers, joins tool lists, gates host calls, cleans up |
| `src/harness.mjs` | Passes `callId` to the tool executor |
| `src/webcodex.mjs` | Lists host tools in the loopback header and reminder |

## 5. Battle area (open challenges)

1. **`kind: "other"` can never be auto-approved in Auto-Accept Edits.** A read-only host
   tool therefore prompts the user. A host-side allowlist keyed by tool name would fix
   this, but it must come from the host, not invented here.
2. **Tool output is clipped.** The registry clips output to 18,000 characters. A host
   tool that returns a large payload loses the tail. This matches WebCodex behavior but
   is not proven safe for host tools such as `t3_thread_read`.
3. **Session isolation is per ACP process.** Two ACP processes that share one session id
   share one server process. That is acceptable while a session belongs to one process.
4. **Env values are trusted.** The bridge passes host-provided env into the child. A
   malicious host can start any absolute binary. The trust boundary is the host, not the
   page. A page prompt cannot add a server.
5. **`http` and `sse` descriptors are dropped silently.** A host that expects them to
   work gets no tools and no error. A warning log would be better; the current code
   does not log it.

## 5b. Native approval cards reuse the same channel

`extension/auto-allow.js` is not loaded. Instead, `content.js` reports a visible
`remy-confirmation-card-v2` once per fingerprint as `APPROVAL_REQUEST`. The daemon asks
the ACP host through the same `session/request_permission` request with
`kind: "other"` and `_meta.kind: native_confirmation`. The daemon sends
`APPROVE_CARD` only when the host answers allow. The content script refuses to click a
button whose label matches a deny pattern.

Under Full Access, T3 answers allow and the card is clicked automatically. Under
Approval Required, the user decides in T3. Without an answer, the card is not clicked
and the turn waits until the card is handled or the turn times out.

## 5c. Observed, not fixed

A real thread streamed the final assistant text as two messages: the body and a
trailing `` ` `` character. This is a delta-reconciliation artifact and predates the
approval work. It does not change host tool behavior.

## 6. Verification status

- Offline suite: 63 tests pass, 0 fail, 0 skipped.
- Real T3 thread: `t3-code__t3_project_list` ran through the stdio pipe and returned
  real project names under Full Access, before and after the approval change.
- Native card path: unit-tested for report, deny guard, and click-after-allow. Not
  exercised on a real Gemini permission card in this round.
- Not verified: native card on a real page, denial path in a real T3 thread, Orca
  end-to-end, `http`/`sse` MCP servers, and large host tool output.
