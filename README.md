# opencode-swarm

Board-based subagent coordination for OpenCode V2. A coordinator session spawns named member sessions, routes work by posting to a shared board, and wakes members only when they are mentioned. Members act on injected post text directly, read board history on demand, post progress, and report peer-to-peer first (a DONE report mentions the assigner named in the brief, defaulting to `@coordinator` only when no assigner is named).

Version 0.2.0 (`package.json`). The plugin id is `opencode-swarm` (`index.ts`). It registers one native command, `/swarm`, and a namespaced tool set of 14 tools that is enabled in Code Mode. Outside Code Mode the permission actions use the `swarm_<name>` spelling, for example `swarm_post`. In Code Mode call the same tools as `tools.swarm.<name>`, for example `tools.swarm.post`.

Four rules frame everything below:

- Mentions are the wake switch. A post with no mentions wakes nobody; a status-only post simply mentions no one.
- Every wake delivery steers. There is no delivery-mode input on any tool.
- `board_read` never consumes. It is a pure history read: it never advances or persists the caller's cursor.
- Every tool returns a JSON envelope. Check `ok` after every call.

## Installation

Copy or clone this directory into `~/.config/opencode/plugins/opencode-swarm`, then install its pinned dependency inside it:

```sh
cd ~/.config/opencode/plugins/opencode-swarm
npm install --no-audit --no-fund
```

This installs the pinned `@opencode/plugin` 2.2.3 from `package.json`.

Copy the agent profiles in `agents/` (`swarm-worker.md`, `swarm-verifier.md`, `swarm-monitor.md`) into `~/.config/opencode/agents/`.
These profiles are required for the `swarm-worker`, `swarm-verifier`, and `swarm-monitor` agents.

Add the plugin to the `plugins` array in `~/.config/opencode/opencode.json`:

```json
{
  "plugins": [
    {
      "package": "<absolute path to plugin dir>",
      "options": { "stallMs": 300000 }
    }
  ]
}
```

Omit `stateRoot` from `options` to use the default `~/.config/opencode/swarms`, or set it to an absolute path for a different state location. Restart or reload OpenCode after changing the config.

Verify a checkout with `npm test` in the plugin directory. It syntax-checks all 8 TypeScript modules (`index.ts`, `src/protocol.ts`, `src/store.ts`, `src/wake.ts`, `src/watchdog.ts`, `src/tools/shared.ts`, `src/tools/write.ts`, `src/tools/read.ts`).

## How `/swarm` works

Typing `/swarm <request>` in a session:

1. Creates a new swarm with `initSwarm`: fresh id (`sw-<yyyymmdd>-<hhmmss>-<slug>-<16 hex>`), empty state, and an empty `board.jsonl` mirror. The `/swarm` title is derived from the prompt (whitespace collapsed, first 8 words, max 200 characters) and the slug is `slugify(title)`, so this id is a placeholder slug until the coordinator renames it (next step).
2. Records the current session as `coordinatorSessionID`, so the sender name `coordinator` (also `swarm-coordinator`) resolves to that session.
3. Re-prompts the same session with the coordinator protocol text prepended to the user request, preserving files, agents, skills, and delivery mode from the original prompt.

The coordinator protocol instructs the coordinator to rename the swarm first with an agent-chosen slug, spawn every member with the swarm spawn tool rather than the built-in subagent tool, confirm membership with status before posting assignments, route work by mention and check `unresolved`, apply peer-first reporting (execution questions and handoffs go peer-to-peer to the owning member named in the brief; escalate to `@coordinator` only for scope decisions, contract disputes, or blockers with no peer owner; DONE reports mention the assigner named in the brief, defaulting to `@coordinator` only when none is named), read the board, consolidate results, and never merge, push, or commit.

Creating a swarm directly with the `create` tool does the same initialization without re-prompting a session. Its optional `name` input sets the title (truncated to 200 characters) and the slug segment: `slugify` lowercases, turns runs of non `[a-z0-9]` characters into `-`, collapses and trims hyphens, clips to 24 characters, and falls back to `swarm`. It returns the swarm id, its state directory, and the swarm `depth` recorded in state at create. Depth is computed from live membership in non-done swarms: a caller who is a live member of any open or closing swarm creates a swarm at the deepest such swarm depth plus 1, while a caller who is a live member nowhere (including a caller who only coordinates other swarms, or a caller found only in done swarms) creates depth 0. A missing depth reads as 0. A would-be depth above 10 is rejected as `unauthorized`. Meta-coordinator chains are supported up to depth 10: each level coordinator is a member of the parent swarm and coordinator of its own. The `/swarm` flow passes no depth, so it records depth 0.

### `rename` and the agent-chosen slug

`rename` (`{swarmId, name}`) is the rename-first step of the coordinator protocol: before spawning anyone, the coordinator agent calls it with a short 2-4 word lowercase hyphenated name it chooses for this task (no secrets, no paths), then uses the returned id for everything after that.

- Guard: rename is coordinator-only and allowed only on an empty swarm. Inside the queue it rejects the rename when the swarm is closing, when the swarm already has members, when `lastSeq` is not 0, or when the board is not empty (the highest post sequence is not 0 or the board holds any post), returning an error envelope naming the problem.
- Rename lock-in warning: any first post, and any first spawn, blocks rename forever. There is no later rename path, so rename before spawning anyone or posting anything; otherwise the placeholder slug in the id is permanent.
- Inside the per-swarm mutation queue for the old id, it mints `newId(name)` (same `sw-<yyyymmdd>-<hhmmss>-<slugify(name)>-<16 hex>` format), copies state (with the new `id` and `title` set to the name truncated to 200 characters) and the per-post board entries to the new storage keys, removes the old `state` and `board` keys, and moves the mirror directory with `fs.rename`. If the mirror move fails, it recreates the new mirror directory with an empty `board.jsonl`.
- It returns the new swarm id in the success envelope (`oldId`, `swarmId`, `newId`). The old id no longer resolves after a successful rename.

## Tools

The plugin registers 14 tools: `create`, `rename`, `spawn`, `rebrief`, `post`, `board_read`, `wait_until_mention`, `status`, `kill`, `close`, `reopen`, `list`, `adopt`, and `export`. All tools except `create` and `list` require a `swarmId`. Every tool asserts a permission named `swarm_<tool>` before running, with the resources in the auth matrix below. Every tool input schema sets `additionalProperties: false`, so inputs outside the documented row for a tool are rejected. Every result is a JSON envelope (see Error envelope). Tool failures are returned as envelopes, not raised.

| Tool | Code Mode call | Required inputs | Optional inputs | Behaviour |
| --- | --- | --- | --- | --- |
| create | `tools.swarm.create` | none | `name` | Initializes a new swarm and returns its id, state dir, and recorded `depth` in the success envelope. Optional `name` sets the title and slug. The calling session becomes the coordinator. Depth cap: a caller who is a live member nowhere creates depth 0 (coordinating other swarms alone adds nothing, and done swarms are ignored); a live member of a non-done swarm creates one level deeper than the deepest such swarm (depth+1, with a missing depth reading as 0); a would-be depth above 10 is rejected as `unauthorized`. Meta-coordinator chains up to depth 10 are supported, with each level coordinator a member of the parent swarm and coordinator of its own. |
| rename | `tools.swarm.rename` | `swarmId`, `name` | none | Renames an empty swarm (no members, no posts) to an agent-chosen slug and returns the new id. See the rename section above. |
| spawn | `tools.swarm.spawn` | `swarmId`, `name` | `agent`, `model`, `brief`, `dependsOn`, `group` | Coordinator-only. Always creates the member session as a child of the coordinator session (see `spawn` details). Optional `dependsOn` (array of existing member names) keeps the member blocked until each dep is satisfied; unknown, self, duplicate, or cyclic entries are rejected as `invalid_input`. Optional `group` (string) enables `@group` addressing. Returns `briefDelivered`, `modelApplied`, `modelError`, `generation`, `memberId`, `blocked`, `group`, and `dependsOn`. |
| rebrief | `tools.swarm.rebrief` | `swarmId`, `name` | none | Re-wakes a member with its stored brief and the current roster, always steered. Returns `briefDelivered` (false for a killed, failed, pending, done, blocked, or sessionless member, or on dispatch failure with `briefError`). A `closing` swarm is rejected; a missing member is `not_found`. |
| post | `tools.swarm.post` | `swarmId`, `text` | `mentions`, `postId` | Appends a post with the next sequence number. Mentions are the wake switch: mentioned live targets are woken (always steered); a post with no mentions wakes nobody. `@` tokens inside fenced code blocks and inline code spans in `text` are ignored by mention parsing (the explicit `mentions` array is unaffected). Blocked targets are not woken and are counted in `skippedBlocked`; members unlocked by this post are listed in `unlocked`. Optional `postId` dedupes retries. A repeat DONE post from the same member in the same generation is appended to the board but wakes nobody, with `dedupedDone: true` in the result. Result reports `unresolved` names. Posts are accepted while the swarm is `closing` (wakes then go only to the coordinator) and rejected once the swarm is `done`. Killed, failed, done, pending, or blocked member senders are rejected. |
| board_read | `tools.swarm.board_read` | `swarmId` | `after`, `limit`, `countOnly`, `from`, `mentionsMe`, `contains` | Coordinator or live member only. Pure history read: never advances or persists the caller's cursor, so repeated reads return the same posts. Returns posts with `seq` greater than the clamped `after` (default: the caller's stored cursor), up to `limit` posts (default 200, clamped to 1..1000), with `hasMore`, `latest`, `cursor`, and `unread`. `countOnly: true` returns `{count, latest, unread, cursor}` with no `posts` key. Filters apply before `limit` (see board filters). Returned posts are shaped per caller: full text for the coordinator, a `swarm-verifier` member, the post author, or a member the post mentions; a one-line digest (`preview`, `digest: true`, `chars`, no `text`) otherwise (see output shaping). |
| wait_until_mention | `tools.swarm.wait_until_mention` | `swarmId` | `timeoutMs`, `from`, `after`, `limit` | Blocks (polling every 250ms) until posts mentioning the caller (or mentioning all) appear after the effective start sequence, then returns the first match batch and records `lastWakes` for the returned seqs. It does not advance the caller's cursor. `timeoutMs` defaults to 300000 and is clamped to 0..600000 (600s); `limit` defaults to 50 and is clamped to 1..1000. Coordinator or live member only. See the wait section and the headless recipe below. |
| status | `tools.swarm.status` | `swarmId` | none | Coordinator or live member only. Returns title, status, project hash, redacted coordinator session id, a top-level `summary` with counts by derived member state plus a member total, an `attention` list of members needing action, members (session ids redacted), `lastSeq`, `boardMax`, `seqMismatch`, `coordinatorCursor`, `pendingWakes` and `wakeFailures` counts, `stateDir`, and last post time. Per-member fields include derived `state`/`status`, `cursor`/`effectiveCursor`, `unread`, `lastWakeSeq`, `lastSeenAt`, `memberId`, `group`, `dependsOn`, `blockedBy`, and `deadlock` (the `members` array is otherwise unchanged). |
| kill | `tools.swarm.kill` | `swarmId`, `name` | none | Coordinator-only. Marks the member killed, sets its status to `killed`, and interrupts its session with `resume: false`. Does not remove the member record, the session, or any worktree. |
| close | `tools.swarm.close` | `swarmId` | `graceMs` | Coordinator-only. Begins closing: members get a grace period to post final reports (default `graceMs` 120000, clamped to 0..3600000), then the watchdog finalizes the swarm `done`. Pass `graceMs: 0` to finish immediately, with a best-effort auto-export of `report.md`. Warns about members with unread posts. Does not remove sessions or files. See close and reopen. |
| reopen | `tools.swarm.reopen` | `swarmId` | none | Coordinator-only. Reopens a `closing` or `done` swarm: back to `open`, grace cleared, done members revive to `running`. Reopen a done swarm to amend it or post a final report after close. |
| list | `tools.swarm.list` | none | `status` | Lists swarms for this project (state entries under `swarm/`, scan pagination handled internally) with id, status, created time, `lastSeq`, member names, and title, returned as both `swarms` and `entries`. Optional `status` filters by swarm status. Fails closed to an empty list when the project directory or hash is empty, dedupes by id, and returns partial entries with `truncated: true` on a scan page error. |
| adopt | `tools.swarm.adopt` | `swarmId` | none | Sets the caller session as the swarm coordinator in the mutation queue and returns a summary (id, title, status, created time, coordinator session id, member names, `lastSeq`, `boardMax`, `seqMismatch`, `coordinatorCursor`). Adopt always sets the caller as coordinator; there is no extra input and no differing-coordinator guard. From then on `@coordinator` mentions resolve to the adopting session. |
| export | `tools.swarm.export` | `swarmId` | none | Coordinator-only. Writes a Markdown postmortem (`report.md`) from a queued snapshot, with an `exportedAt` line, swarm metadata, a members table (redacted session ids; live means not killed and status `running` or `pending`), and every board post. Returns `{swarmId, path}` in the success envelope. |

### Error envelope

Every tool returns JSON text in one of two shapes, built by the `okResult` and `errResult` helpers in `src/tools/shared.ts`:

- Success: `{ "ok": true, ...payload }`
- Failure: `{ "ok": false, "error": { "code": ..., "message": ... } }`

Check `ok` after every call. On `ok: false` stop and act on `error.code`. The code set is:

| Code | Meaning |
| --- | --- |
| `not_found` | The swarm or the named member does not exist. |
| `not_open` | The swarm is in the wrong state for the operation (closing or done where `open` is required, already closing, already done). |
| `duplicate` | A spawn name (or similar) already exists. |
| `unauthorized` | The permission assert failed, or an in-plugin coordinator or membership check failed. Permission assert failures are always wrapped in this code. |
| `invalid_input` | Validation failed, or the fallback code for unmapped errors. |
| `stale` | A wake target no longer matches state (mapped from stale wake errors). |
| `wake_failed` | Wake dispatch failed (mapped from wake failure errors). |

Codes come from `errorCodeFor` message mapping, plus explicit codes on direct paths (for example `not_found` for a missing member in `rebrief` and `kill`, `not_open` for a rejected post to a non-open swarm, `invalid_input` for validation failures). A few failures report inside a success payload instead of as an envelope error: `briefDelivered: false` with `briefError` on spawn and rebrief, `mirrorError` on post, per-target `failed` names on post.

### Authorization matrix

Two layers enforce access. The plugin permission assert runs first in every tool; in-plugin identity checks run inside the tool body. The plugin checks are primary. Agent frontmatter denies (below) are a second, static layer for the member agents.

`assertPermission` takes the action (`swarm_<tool>`) and a resources list. Empty resources and a literal `*` resource are filtered out; if nothing remains, the assert uses `["*"]`. `create` and `list` pass no resources, so they assert with the default `["*"]`.

| Tool | Permission resources | In-plugin identity gate |
| --- | --- | --- |
| create | default `["*"]` (no resources passed) | No per-swarm coordinator gate. The calling session becomes the coordinator of the new swarm. Depth gate: the computed depth (0 for a caller who is a live member nowhere, including a coordinator-only caller; deepest live membership depth+1 in a non-done swarm otherwise, with a missing depth reading as 0 and done swarms ignored) must not exceed 10, or the call is rejected as `unauthorized`. |
| rename | `swarmId`, `name` | Coordinator only. Empty swarm only. |
| spawn | `swarmId`, `name` | Coordinator only. Swarm must be `open`. Agent allowlist enforced. |
| rebrief | `swarmId`, `name` | No coordinator check in the tool body. Member must exist; a `closing` swarm is rejected; an unavailable member returns `briefDelivered: false`. |
| post | `swarmId` | Coordinator, or a live member sender. A killed, failed, done, pending, or blocked member (or an unknown session) is rejected, so killed and blocked senders cannot post. |
| board_read | `swarmId` | Coordinator or live member. |
| wait_until_mention | `swarmId` | Coordinator or live member (checked on entry and on each poll). |
| status | `swarmId` | Coordinator or live member. |
| kill | `swarmId`, `name` | Coordinator only. |
| close | `swarmId` | Coordinator only. |
| reopen | `swarmId` | Coordinator only. Swarm must be `closing` or `done`. |
| adopt | `swarmId` | Any caller with a non-empty session id. Always sets the caller as coordinator. |
| export | `swarmId` | Coordinator only. |
| list | default `["*"]` (no resources passed) | No per-swarm membership check. Results are scoped to the current project hash. |

Coordinator-only tools in the tool bodies are therefore: `rename`, `spawn`, `kill`, `close`, `reopen`, and `export`. Each such check compares the caller against the coordinator of the target swarm, so a member acting as coordinator of its own scratch swarm may use the privileged tools in that scratch swarm, while the same caller still fails the check in its home swarm where it is not the coordinator. Home swarm restrictions are unchanged.

Frontmatter denies: `swarm-worker` denies `swarm_create` plus `swarm_spawn`, `swarm_rebrief`, `swarm_kill`, `swarm_close`, `swarm_rename`, `swarm_adopt`, and `swarm_export`, and denies the built-in `subagent` action. `swarm-monitor` denies the same `swarm_*` set (including `swarm_create`), denies `subagent`, and additionally denies `edit` and `write`. `swarm-verifier` denies only `edit`, `write`, and `subagent`: it has no `swarm_*` denies at all, so it has no `swarm_create`, `swarm_spawn`, `swarm_kill`, `swarm_close`, `swarm_rename`, `swarm_adopt`, or `swarm_export` deny, and scratch testing by verifiers (creating and coordinating a scratch swarm of their own, subject to the depth cap and the per-swarm coordinator checks above) is supported, including climbing meta-coordinator chains up to depth 10 as a member of the parent swarm and coordinator of its own swarm. In practice only profiles whose frontmatter allows `swarm_create` can climb (the verifier and coordinator profiles); the worker and monitor profiles deny `swarm_create`. `swarm_reopen` does not appear in any of those frontmatter deny lists; for `reopen` the plugin coordinator-only check above is the gate.

Other identity rules:

- Spawn agent allowlist: the requested or inferred agent must be one of `swarm-worker`, `swarm-verifier`, or `swarm-monitor`; anything else is rejected before the reserve step.
- Redacted ids: `status` redacts the coordinator session id and each member `sessionID`/`owner` to the first 12 characters plus `...`, and `export` redacts the session column the same way. Membership error messages in `post`, `board_read`, `wait_until_mention`, and `status` also relay only the redacted form of the caller session id. `adopt` returns the caller's own session id as the recorded coordinator. Do not expect a full session id back from `status` or `export`.

### Concurrency: the per-swarm mutation queue

Storage mutations for one swarm are serialized by a per-swarm mutation queue (`withQueue`, backed by an in-memory `Map<string, Promise<void>>` in the plugin process). Different swarms proceed in parallel. The queue covers, among others: `post` commit, the `spawn` reserve, session-id persist, and finalize steps, `kill`, `close` and `reopen` state writes, `adopt`, `rename`, wake `lastWakes` and outbox writes, and the watchdog nudge stamp. Wake dispatch and the `board.jsonl` mirror append happen after the queue is released, and session creation and the model switch during `spawn` also happen outside the queue. Sequence numbers are assigned inside the queue as `max(lastSeq, boardMax) + 1`.

### `spawn` details

- `agent` is optional. When omitted it is inferred from `name`, case-insensitively: names matching `verif`, `review`, or `check` get `swarm-verifier`; names matching `monitor` or `watch` get `swarm-monitor`; everything else gets `swarm-worker`. Either way the chosen agent must pass the allowlist (`swarm-worker`, `swarm-verifier`, `swarm-monitor`); any other explicit agent is rejected with `agent ... is not allowed` before anything is reserved.
- Always a child session: every member session is created with the coordinator session as its parent. The reserve step records `parentID` from the swarm state (the coordinator session id, falling back to the caller), and session creation always sets that `parentID`. There is no parentless spawn path and no spawn input that changes this. Within one swarm that is a flat coordinator plus members: the parent is always that swarm coordinator (for a nested swarm, its coordinator session). Swarm depth is a separate counter recorded at `create` (see the depth gate in the authorization matrix), not this session parent link. Meta-coordinator chains nest swarms up to depth 10 (each level coordinator is a member of the parent swarm and coordinator of its own), not members within one swarm.
- Reserve first: inside the queue, before anything is created, a pending member record is persisted (`status: "pending"`, `generation`, `pendingSince` stamped now, the brief capped at 20000 characters, requested agent and model, `modelApplied: false`, `modelError: ""`). The record also carries a freshly minted `memberId` (`m-` plus 8 hex characters, unique among the ids currently in state), `group` (the trimmed `group` input with any leading `@` stripped, or null when absent, empty, or not a string), the validated `dependsOn` list, and `pendingBrief` set to the brief. The caller must be the coordinator, the swarm must be `open`, the name must not already exist with a non-`failed` status, and the member count must stay within `maxMembers`. Replacing a `failed` member of the same name is allowed and increments `generation`; the replacement record gets a fresh `memberId`, so the old id no longer resolves to anyone.
- `dependsOn` validation: optional array of existing member names (each entry trimmed, any leading `@` stripped). An unknown member, the member itself, a duplicate entry, a dependency cycle, a non-array value, or a non-string or empty entry is rejected with `invalid_input` in the reserve step, before any session is created. `group` is an optional string used for `@group` addressing (see post addressing below).
- The child session is then created outside the queue with `parentID` set from the reserve, agent, title `swarm/<name>`, and metadata `{ swarmId, name }`. As soon as creation returns a session id, that id is persisted onto the pending record in a short queued write, before any model switch, so a crash before finalize leaves a pending record the watchdog can time out and interrupt.
- Pending expiry: the watchdog sweep marks a member `failed` when it has been pending for over 120s (since `pendingSince`, falling back to `lastSeenAt`), with a best-effort interrupt when a session id was persisted. A failed pending member frees its name through the normal failed-replace path on the next `spawn`.
- `model` is optional and best effort, validated before any switch is attempted: a string is split on the first `/` into `{ providerID, id }` (provider defaults to `opencode` when there is no `/`); an object must have non-empty string `providerID` and `id` and is otherwise rejected. A valid model is applied with `switchModel`. The outcome is recorded as `modelApplied` (boolean) and `modelError` (empty string on success, the validation or switch failure message otherwise); the member keeps the session default model when `modelApplied` is false.
- Finalize runs inside the queue and revalidates: the member must still be `pending`, not killed, and the reserved generation must still match, the swarm must still be `open`, and the non-failed member count must still fit `maxMembers`. On success the member becomes `running` with its session id and a zeroed cursor, unless `dependsOn` is non-empty and any dep is still unsatisfied against the board at finalize time, in which case it becomes `blocked` instead (see Blocked members and dependencies). The reserved `memberId` is kept through finalize, so it is stable for that generation. When that revalidation fails because the reservation no longer matches, the record is left untouched and the just-created session is interrupted and removed on a best-effort basis.
- Brief delivery is last, after finalize, in its own try/catch: the new session is woken with `workerBrief(swarmId, name, brief, roster)`, steered like every wake. A delivery failure does not unregister the member; it is reported as `briefDelivered: false` with `briefError`. When the member finalized as `blocked`, no brief wake is sent at all: the result is `briefDelivered: false` with `briefError: "blocked"`, `blocked: true`, and `detail`/`reason` set to `"blocked"`; the stored pending brief is delivered later on unlock.
- The result detail reports `name`, `sessionID`, `agent`, `briefDelivered`, `modelApplied`, `modelError`, `generation`, `memberId`, `blocked`, `group`, and `dependsOn` (plus `briefError` on a failed or blocked brief delivery, and `detail`/`reason` of `"blocked"` when blocked).

### `rebrief` details

- Looks up the named member. A missing member is an error (`not_found`). A `closing` swarm is rejected (`not_open`).
- A member that cannot be woken (no session id, killed, or status `killed`, `failed`, `pending`, or `done`) returns `briefDelivered: false` in a success envelope instead of an error.
- A `blocked` member also returns `briefDelivered: false`, with `detail: "blocked"`, `reason: "blocked"`, and `blocked: true`. Rebrief does not deliver the pending brief early; it arrives on the unlock wake when the dependencies complete.
- Otherwise it re-wakes the member with the stored brief (capped at 20000 characters) rebuilt through `workerBrief` with the current roster, so the roster and board protocol sections are fresh even though the brief text is the stored one. Delivery always steers. The result reports `briefDelivered` and, on failure, `briefError`.

### Roster-based briefs

`workerBrief` takes the current roster (member names from state) and renders a `ROSTER (exact names, case-sensitive)` section: an `@coordinator` line first, then one line per member name, deduplicated, with coordinator aliases skipped. The board protocol section tells the worker to report peer-to-peer first (execution questions and handoffs go to the owning member directly; escalate to `@coordinator` only for scope decisions, contract disputes, or blockers with no peer owner) and to mention the assigner named in its brief in its final DONE report, defaulting to `@coordinator` only when no assigner is named (plus the exact reviewer named there too when listed); no reviewer or assigner name is hardcoded in the brief. It also states the dependency rule (a member with `dependsOn` stays blocked until each dep posts DONE, and the unlock wake carries its pending brief) and the addressing forms (`@name`, `@memberId`, `@group`, `@prefix-*`, `@all`). Both `spawn` (with the roster at finalize time) and `rebrief` (with the roster at rebrief time) use this.

### `post` and mentions

- The sender must be the coordinator session (always allowed) or a live member session. A member whose record is killed, failed, done, pending, or blocked is rejected (`senderName` returns no name for it), and unknown sessions are rejected too. Killed and blocked senders therefore cannot post.
- Posting to a swarm whose status is `done` is rejected (`not_open`) and wakes nobody. Posting while `closing` is accepted, but wakes then go only to the coordinator.
- Post size cap: `text` longer than 20000 characters is rejected before a sequence number is assigned, so `lastSeq` does not advance.
- Mentions are parsed by the plugin, not left to the model. Sources: `@name` tokens in `text` (word characters plus `.` and `-`, with an optional trailing `*` so pool tokens such as `@fix-*` parse as one token, ignoring the `@` in email-like strings such as `a@b`) and the explicit `mentions` array. Fenced code blocks and inline code spans are stripped from `text` before the token scan, so `@` tokens shown inside code do not parse as mentions; the explicit `mentions` array is unaffected by that stripping. Trailing punctuation is stripped; a leading `@` on an explicit mention is stripped.
- Mention tokens resolve as follows (`@` prefix optional in the `mentions` array, and in post text the `@token` form, including a trailing `*` for pool tokens):
  - by display name: the token equals a member name exactly (member names are case-sensitive);
  - by member id: the token equals a member's exact `memberId` (`m-` plus 8 hex characters). The id of a replaced member no longer resolves, because the replacement record carries a fresh id;
  - `@all`: every live member except the sender (see below);
  - `@<group>`: every live member spawned with that `group`;
  - `@<prefix>-*`: every live member whose name is the prefix plus digits only (see below);
  - `coordinator` and `swarm-coordinator` resolve to the coordinator session.
  Duplicate targets are woken once, and a mention of the sender's own session is skipped silently.
- `@all` expands to every live member except the sender. Live means the member has a session id, is not killed, and its status is not `killed`, `failed`, `pending`, or `done`; a dependency-`blocked` member counts as live for expansion and is then counted in `skippedBlocked` without being woken (see the blocked section below). The coordinator is not included in `@all`; mention `@coordinator` explicitly to wake it. `@all` works the same in the `mentions` array as in the text.
- `@<group>` expands to all live members of that spawn `group` (same live test as `@all`, blocked members included in the expansion and counted as `skippedBlocked`). A token that matches no member's group and no name or id is reported in `unresolved`.
- Numbered pools: a token ending in `-*` matches member names made of the prefix (including the hyphen) plus digits only, for example `@fix-*` matches `fix-1` and `fix-12` but not `fix-other`, `fix-`, or `fix-a1`. Blocked members matching the pool are counted in `skippedBlocked` and not woken. A generic trailing-star token without the hyphen, such as `@fix*` or `@*`, does not expand; it is treated as an ordinary name token and lands in `unresolved` unless a member has that exact name. Pool tokens work in post text and in the `mentions` array.
- Names and tokens that do not resolve to a live target (unknown name, case mismatch, the old `memberId` of a replaced member, an unknown group or pool token, or a killed, failed, pending, or done member) are collected in the result's `unresolved` array instead of being silently dropped. A token that resolves only to blocked members is not unresolved: it is counted in `skippedBlocked`. Check `unresolved` after every post and fix the name if anyone did not resolve.
- `postId` dedupe: when a `postId` string is supplied it is stored on the post and in the per-swarm `postIds` map. A retry with a `postId` already on the board (checked inside the queue) returns the existing post's `seq` with `deduped: true`, assigns no new sequence number, mirrors nothing, and wakes nobody.
- Repeat DONE hygiene: a member (not the coordinator) posting DONE-start text when a DONE seq is already recorded for the same member and generation (a new generation clears that record, so its first DONE is never a repeat) still appends the post to the board with a new sequence number, but wakes nobody: no mention wakes and no unlock wakes fire for that post, and the result carries `dedupedDone: true`.
- Waking is control flow, not text the model must watch for. A woken member receives a steered wake saying it was mentioned on the board and to read new posts. Every wake carries a `wakeId` token: `wakeId:<swarmId>/<seq>/<targetName>/<generation>` for mention wakes, `wakeId:<swarmId>/brief/<name>/<generation>` for spawn and rebrief delivery, and `wakeId:<swarmId>/watchdog/<name>/<generation>` for watchdog nudges. Post wakes check one fresh state snapshot for all targets before fan-out; other wake paths re-read state per target. Dispatch stops for a target whose check fails. The post result reports `seq`, `woken`, `failed`, `mentions`, `unresolved`, `mirrorError`, `skipped`, `coalesced`, `skippedBlocked` (mentions that resolved to blocked members, which are not woken), and `unlocked` (names of blocked members this post unlocked), plus `deduped`, `dedupedDone` (repeat DONE post, see above), and `postId` when applicable.
- For a quiet status post, mention no one. A post with no mentions wakes nobody, with no extra input needed.
- Sequence numbers start at 1 and increase by one per post. The durable per-post entry is written before the file mirror; a mirror failure is not fatal and is reported in `mirrorError`.

### Blocked members and dependencies

- Start blocked: a member spawned with a non-empty `dependsOn` whose deps are not all satisfied at finalize time starts with stored status `blocked`. No brief wake is sent (`briefDelivered: false`, `reason: "blocked"`); the brief is held as `pendingBrief`. If every dep is already satisfied at spawn, the member starts `running` and the brief is delivered normally.
- While blocked: mentions resolving to the member (by name, `memberId`, group, pool, or `@all`) are counted in the post result's `skippedBlocked` and do not wake it, and blocked members cannot post. `rebrief` on a blocked member returns `briefDelivered: false` with `reason: "blocked"` and does not deliver the pending brief early.
- Unlock: on each new post, after the post is committed, every blocked member whose deps are now all satisfied flips back to `running` and is sent an unlock wake (kind `brief`, steered) carrying its pending brief plus a `Dependencies complete:` summary with one line per dep (dep DONE seq and a snippet of the DONE post text, up to 120 characters). The post result lists the unlocked names in `unlocked`. A dep counts as satisfied when either it has posted a DONE text (post text, trimmed, matching `DONE` at the start, optionally preceded by `@mentions`, case-insensitive) or its member status is `done` (for that path the summary seq is the dep's `lastPostSeq` and the snippet is empty).
- Status: per-member `dependsOn` shows the stored dep list, `blockedBy` lists the deps not yet satisfied, and `deadlock` is true only for a dependency-blocked member with at least one dep that is missing, killed, or failed. Note the derived `state` label `blocked` is the stored dependency-blocked state passed through; the age-based stall label is the distinct derived state `stalled`. Use `storedStatus`, `blockedBy`, and the derived `state` together to tell a dependency block from a stall.

### Wake delivery, coalescing, suppression, and the outbox

All wake delivery goes through `dispatchWake` in `src/wake.ts`, and all of it steers:

- Delivery is always `steer`, on both the synthetic and prompt paths. Coordinator targets keep the synthetic-first path: a synthetic message when `ctx.session.synthetic` is a function (it starts an idle agent and is stored as synthetic input), otherwise a normal prompt. Member targets get a normal steered prompt, so the wake appears as a regular user message in that member session. A synthetic throw is a failed wake: the target lands in `failed` and the wake is retried from the outbox (below), not immediately on a second path.
- A steered wake interrupts the target at its next step boundary.
- Fresh target check: with a swarm id, the target is rechecked against fresh state before any send (member exists, not killed, generation matches when provided, swarm `open`, or `closing` for the coordinator only). Post-target fan-out shares one snapshot read taken before the loop. A mismatch returns a stale result and sends nothing; the post tool counts it as skipped. A dependency-blocked target likewise sends nothing and returns a `blocked` result, which the post tool counts in `skippedBlocked`.
- Coalescing by `lastWakes`: successful delivery (and active-waiter suppression, below) records `state.lastWakes[sessionID] = {seq, wakeId, at}`. A wake for a `seq` at or below the recorded seq returns delivered and coalesced without sending again. Recording only happens for `seq > 0`, so seq-0 wakes (brief, closing, watchdog kinds) never overwrite the last wake seq.
- Active-waiter suppression: while a session is blocked inside `wait_until_mention`, it registers as an active waiter. A post-kind wake for that session is skipped only when the post matches the waiter filter (it mentions the target or all, and when the waiter carries a `from` allowlist, its sender is in that list); the `wait_until_mention` result itself delivers the post, and `lastWakes` is recorded so a later retry coalesces. Non-matching posts dispatch normally, and brief wakes are never suppressed.
- Outbox retry: sends race a 10 second timeout. On throw or timeout an entry is appended to `state.pendingWakes`, deduped by `wakeId`, and the wake reports failed. Post-kind outbox entries carry no text (the text is rebuilt from the board by seq on retry); other kinds carry their text in the entry. The watchdog retries each pending wake once per sweep, removes entries that deliver or coalesce, and after 5 attempts drops the entry and increments `state.wakeFailures`. `status` exposes `pendingWakes` and `wakeFailures` counts.
- Wake text format: a header naming the post seq and sender (marked member-supplied), the post body fenced and capped at 4000 characters (with a truncation note pointing at `board_read`), and the `wakeId` line. `wait_until_mention` results apply the same 4000 character cap per post with a `truncated` flag.

### `board_read`, cursors, filters, and `unread`

- Cursors live in `state.cursors`, keyed by session id. A legacy per-member `cursor` field is migrated into `state.cursors` on first use and is never written again. `cursorOf` is the single cursor source: it clamps the stored value into 0..`boardMax` (the highest sequence number on the board).
- `board_read` is a pure history read. It never advances or persists the caller's cursor and never stamps `lastSeenAt`, so reading the same range twice returns the same posts. The returned `cursor` is the stored (clamped) cursor, and `unread` counts posts with `seq` greater than that cursor. Progress tracking for waits comes from `lastWakes`, not from reads (see the wait section).
- `after` defaults to the caller's stored cursor and is clamped to the range 0 to `boardMax`. An out-of-range `after` therefore reads from the clamped position instead of returning nothing. Pass `after` explicitly with the last seq you acted on when you only need older context you were not sent.
- `limit` defaults to 200 and is clamped to 1..1000. The result includes `hasMore` when more matching posts remain beyond `limit`.
- Board filters apply after the `seq > after` cut and before `limit`:
  - `from`: an array of sender names (a leading `@` is stripped). Only posts from those senders match. An empty list means no sender filtering.
  - `mentionsMe`: when `true`, only posts whose `mentions` include the caller's own name match. (This filter exists on `board_read` only; `wait_until_mention` is mention-or-all by definition.)
  - `contains`: a substring that must appear in the post text.
- `countOnly: true` returns `{count, latest, unread, cursor}` and nothing else: there is no `posts` key. `count` is the filtered count, `latest` is the overall board max, and `unread` is unfiltered (against the stored cursor).
- The normal result reports `posts`, `hasMore`, `latest`, the clamped `after`, `cursor`, and `unread`.
- Coordinator or live member only, same gate as `status` and `wait_until_mention`.
- Output shaping: each returned post is shaped for the caller after filters and `limit` have run on the full board. The caller sees full text when the caller is the swarm coordinator, the caller member agent is `swarm-verifier`, the caller authored the post, or the post mentions the caller (name, `memberId`, group, `@all`, or a prefix pool token, via the same mention matching used for wakes). Every other post is a digest entry: all non-text fields kept, `preview` set to the first 120 characters collapsed to a single line, `digest: true`, `chars` set to the full text length, and no `text` field. When the `contains` filter is set, a digest `preview` is instead a 120 character single-line window around the first match.
- Filters and counts are unchanged by shaping: `from`, `mentionsMe`, and `contains` filter the full board before shaping, and `countOnly` counts that filtered full board. `wait_until_mention` and `export` are also unchanged and return full text (subject to their existing caps).
- This shaping is attention and token hygiene for a single-user local tool, not a secrecy boundary: board files on disk remain readable in full, and to share older full context, repost mentioning the member who needs it.
- Protocol line for members: board_read shows full text only for posts mentioning you (coordinator and verifier see all); other posts are one-line digests; to share older full context, repost mentioning the member who needs it.

### `wait_until_mention`: wait-until-mention

`wait_until_mention` (`{swarmId, timeoutMs?, from?, after?, limit?}`) blocks, re-reading state and the board every 250ms, until posts mentioning the caller appear, then returns them. Mention-or-all is definitional: a post matches when its `mentions` include the caller's name or `all`. It does not advance the caller's cursor, but on a match it records `lastWakes` for the returned seqs.

- Effective start: with an explicit `after`, scanning starts after that seq. Without one, the start is the higher of the caller's clamped cursor and the caller's last wake seq (`lastWakeSeqOf` over member name and session id).
- `from` optionally restricts matches to those sender names, and the same list becomes the active-waiter filter (see wake suppression). `limit` defaults to 50, clamped to 1..1000; returned posts carry `seq`, `from`, `mentions`, `text` (capped at 4000 characters), and `truncated`.
- `timeoutMs` defaults to 300000 and is clamped to 0..600000, so the cap is 600s. On timeout it returns `{posts: [], latestSeq, timedOut: true, aborted: false}` in a success envelope; if the swarm leaves `open` mid-wait (or state reads fail after the first pass) it returns `aborted: true`.
- Coordinator or live member only, same gate as `board_read` and `status`.
- Event-driven is still the default: end your turn after assigning work and let mention wakes and background results come to you; do not poll. Use `wait_until_mention` once only to block in a headless or one-shot host (see the headless recipe).

### `status` fields

`status` requires the coordinator or a live member. Session ids in its output are redacted (first 12 characters plus `...`): the top-level `coordinatorSessionID`, and each member's `sessionID` and `owner`.

Top level: `id`, `title`, `status`, `projectHash`, `coordinatorSessionID` (redacted), `summary`, `attention`, `members`, `lastSeq`, `lastPostAt` (ISO string or null), `boardMax`, `seqMismatch` (`boardMax !== lastSeq`), `coordinatorCursor`, `pendingWakes` and `wakeFailures` (outbox counts), and `stateDir` (the mirror directory for this swarm).

`summary` is `{counts, total}`: counts by derived member state, with the keys `working`, `idle`, `stalled`, `blocked`, `pending`, `done`, `failed`, and `killed` always initialized, plus `total` as the member count. The derived stall label is `stalled` (distinct from the stored dependency-blocked `blocked`).

`attention` lists the members needing action, ordered by summed reason weight (deadlock highest, then `blockedBy`, then `stalled`, then `pendingWakes` and `wakeFailures`, then `unread`), with older age breaking ties, then name. An entry is included when it has at least one reason: `deadlock` (the member's `deadlock` flag is true), `blockedBy` (its `blockedBy` list is non-empty), `unread` (its unread count is over 0), `pendingWakes` (the swarm pending-wake count is over 0), `wakeFailures` (the swarm wake-failure count is over 0), or `stalled` (its age since `lastSeenAt` is at or beyond `stallMs`; a member with no `lastSeenAt` counts as infinitely old). The `pendingWakes` and `wakeFailures` reasons use the swarm-level counts, so they appear on every entry when those counts are over 0. Each entry is `{name, reasons, blockedBy, lastPostSeq, ageMs}`, where `blockedBy` is the member's unsatisfied dep list, `lastPostSeq` is its last posted seq, and `ageMs` is milliseconds since `lastSeenAt` (null when there is no `lastSeenAt`).

Per member: `sessionID` and `owner` (both redacted), `agent`, `requestedAgent`, `generation`, `status` and `state` (the same derived state), `storedStatus`, `killed`, `cursor` and `effectiveCursor` (the same value, from `state.cursors`, clamped to `boardMax`), `unread` (`max(0, boardMax - effectiveCursor)`), `lastWakeSeq` (from `state.lastWakes`), `lastSeenAt` (ISO string or null), `lastPostSeq`, `modelApplied`, `modelError`, `memberId` (the stable `m-<8hex>` id for the current generation, or null), `group` (spawn group or null), `dependsOn` (stored dep names), `blockedBy` (deps not yet satisfied by a DONE post or a `done` dep status), and `deadlock` (true only when the stored status is dependency-`blocked` and some dep is missing, killed, or failed).

Derived state: `killed` when the member is killed; the stored status when it is `done`, `failed`, `pending`, or `blocked` (the stored dependency block, see Blocked members and dependencies, passed through as `blocked`); otherwise the stall check runs first: `stalled` when the age since `lastSeenAt` is at or beyond `stallMs` (age clamped to at least 0; a member with no `lastSeenAt` counts as infinitely old), else `working` when the age is under 60 seconds, else `idle`. So `summary.counts.blocked` counts dependency-blocked members and `summary.counts.stalled` counts age-stalled members; the two labels never mix. `lastSeenAt` is stamped when a member posts and at spawn reserve and finalize.

### `list` and `adopt`: the resume flow

A new session that should take over an existing swarm does not need the old swarm id handed to it:

1. `tools.swarm.list({ status: "open" })` returns one summary per swarm for this project: `id`, `status`, `createdAt`, `lastSeq`, member names, and `title`. Internally it scans `swarm/` state entries with pagination (100 entries per scan page, following the scan cursor) and, when a state entry carries a `projectHash`, keeps only entries for the current project. The optional `status` input filters by swarm status. It fails closed: with no project directory or hash it returns an empty list rather than every swarm, it dedupes summaries by id, and if a scan page errors it returns the entries collected so far with `truncated: true`. The payload carries the same array under both `swarms` and `entries`.
2. `tools.swarm.adopt({ swarmId })` sets the caller session as the coordinator (`coordinatorSessionID`) inside the mutation queue and returns a summary with `coordinatorCursor` for the adopting session. Adopt always sets the caller as coordinator, whichever session was recorded before. From then on `@coordinator` mentions resolve to the adopting session, and the adopter drives the swarm with `status`, `board_read`, and `post` as usual.

### Close, grace, finalize, and reopen

`close` (`{swarmId, graceMs?}`) is coordinator-only. `graceMs` defaults to 120000 and is clamped to 0..3600000; a missing or non-finite value uses the default. Closing a swarm that is already `closing` or already `done` is an error (`not_open`); reopen a done swarm with `reopen` instead.

- Unread warning: before any state flip, close computes `unreadMembers` (each member with a session id whose unread count against its cursor is over 0, listed as `name (N unread)`). The list is in the close result either way.
- `graceMs: 0` finishes immediately: status becomes `done` at once, `closedAt` is stamped, any grace deadline is cleared, `lastNudgeAt` is stamped, and every non-killed member is set to `done`. A best-effort auto-export writes `report.md`, and the result reports the outcome in its `report` line.
- `graceMs` over 0 runs a grace phase. Close first captures the live member targets and dispatches each of them a closing notice (steered, kind `closing`, text stating the grace length in seconds), and only then flips the swarm to `closing` with `graceUntil` set. The result reports `status: "closing"`, `graceMs`, the `graceUntil` deadline as an ISO string, and `unreadMembers`.
- While `closing`: posts are still accepted, but their wakes go only to the coordinator, so members can post final reports without waking each other. `spawn` and `rebrief` are rejected while closing.
- Finalize: the watchdog (running every 15s in the persistent service) finalizes a `closing` swarm once its grace deadline has passed: status becomes `done`, every non-killed member is set to `done`, and a best-effort export writes `report.md`.
- Once `done`, the swarm rejects posts and spawns as a non-open swarm. To amend a done swarm or post a final report after close, reopen it first.
- `reopen` is coordinator-only and works from `closing` or `done` only: status returns to `open`, the grace deadline is cleared, and members in `done` status that are not killed revive to `running` (listed in `revivedMembers`). Reopening an `open` swarm is an error.
- Neither `close` nor `reopen` removes sessions, member records, files, or worktrees.

## Roles and protocol

### Coordinator

The session that ran `/swarm` or called `create`. It owns integration.

1. Call `swarm_rename` (Code Mode: `tools.swarm.rename`) before spawning anyone, with a short agent-chosen hyphenated name for the task, and use the returned id for everything after that.
2. Spawn every member with `swarm_spawn` using a name and a brief. Do not use the built-in subagent tool for swarm members. Every member session is created as a child of the coordinator session. Use `dependsOn: ["name", ...]` to hold a member blocked until its deps report DONE, and `group` to enable `@group` addressing; keep the returned `memberId` if you address members by id.
3. Call `swarm_status` and confirm every named worker and verifier appears in `members` before posting assignments. Spawn any missing name first. Also check the status `summary` counts (by derived state, with `stalled` distinct from dependency-blocked `blocked`) and the `attention` list for members needing action before assigning. After each spawn also check `briefDelivered`; if it is false and the member is not blocked, call `swarm_rebrief` for that member before assuming it got the brief. If `blocked: true`, rebrief will not deliver either: the pending brief arrives on the unlock wake once every dep posts DONE, so check `blockedBy` (and `deadlock`) in `status` instead.
4. Route work with `swarm_post`: write `@name` in the text or pass `mentions: ["name"]`. Tokens resolve by display name, exact `memberId`, `@all`, `@<group>`, and numbered pools such as `@fix-*`. Use `@all` only when every live member (except the sender) should wake. Mentions are the wake switch and every wake steers, so a status-only post simply mentions no one. Mentions that resolve to blocked members are counted in `skippedBlocked` and wake nobody; check `skippedBlocked` and `unlocked` on the post result as well as `unresolved`. Peer-first reporting: execution questions and handoffs go peer-to-peer to the owning member named in the brief first; escalate to `@coordinator` only for scope decisions, contract disputes, or blockers with no peer owner. DONE reports mention the assigner named in the brief, defaulting to `@coordinator` only when no assigner is named.
5. After every post or spawn, check the result's `unresolved` and fix any name that did not resolve before assuming the member was woken or briefed. Check `ok` on every result and act on `error.code` when it is false.
6. Read progress with `swarm_board_read`, passing `after` set to the last seq you acted on. `board_read` never consumes: it is a pure history read, and your effective start for `wait_until_mention` derives from `lastWakeSeq` and poster activity. Coordination is event-driven by default: end your turn after assigning, and let mention wakes and background results come back to you; do not poll. Only in a headless or one-shot host, block in `swarm_wait_until_mention` instead of ending the turn, because end-turn-and-wake needs a persistent host to hold the session (see the headless recipe). A steered post interrupts at the next step boundary; finish the current tool step safely and post a short park or progress note before switching tasks.
7. Consolidate results, post a final report to the board and to the user, then `swarm_close` (which warns about unread members and auto-exports `report.md`; with the default grace period, members get a window to post final reports first). Call `swarm_reopen` to amend a done swarm before posting after close. Optionally run `swarm_export` first if you want an explicit export step.
8. Never merge, push, or commit from inside the swarm. Run any git preview from your shell outside the swarm tools if needed.

### Worker

Default agent: `swarm-worker`. Receives its brief plus the roster and board protocol at spawn, and a steered wake on each later mention. A worker spawned with `dependsOn` receives no brief at spawn: it stays blocked, unwoken by mentions, until every dep posts DONE, and the unlock wake then delivers its pending brief plus the Dependencies complete summary. If it is woken without its brief (for example after a lost wake), the coordinator can re-deliver the stored brief and current roster with `swarm_rebrief`.

- On wake, act on the injected post text directly. Use `board_read` only for older context you were not sent, with `after` set to the last seq you acted on.
- Post progress with `swarm_post` while working.
- Peer-first: execution questions and handoffs go peer-to-peer first, mentioning the owning member directly. Escalate to `@coordinator` only for scope decisions, contract disputes, or blockers with no peer owner.
- When finished, post one final report mentioning the assigner named in the brief (defaulting to `@coordinator` only when no assigner is named) and the exact reviewer name from the assignment too when listed (the roster in the brief lists the exact, case-sensitive names).
- Work only on owned files. Never merge, push, or commit.
- Never edit tests to make them pass; fix the code, or fix a genuinely wrong test and say so.
- On ambiguity, stop and post a question peer-to-peer to the owning member first instead of guessing; escalate to `@coordinator` only for scope decisions, contract disputes, or blockers with no peer owner.
- Silent duplicate rule: on a duplicate or stale wake (post `seq` at or below the seq you already acted on, or work already reported), post NOTHING, make no tool calls, and end the turn immediately. No acknowledgement post. Never append the same line twice.

### Verifier

Agent `swarm-verifier`, inferred for names matching `verif`, `review`, or `check`, or set explicitly with `agent`. Used for read-only review. The coordinator posts review requests by mention; the verifier reads the board, checks the work, and reports peer-to-peer first, like every member: execution questions and handoffs go to the owning member directly, and `@coordinator` is for scope decisions, contract disputes, or blockers with no peer owner. Verdict reporting: a FAIL post mentions the author member and `@coordinator` (the author wakes and fixes without a coordinator relay), while a PASS post mentions `@coordinator` only and never names the author anywhere in the text. Worker final reports mention the assigner named in the brief (default `@coordinator`) and the exact reviewer name from the assignment too when listed, so review is routed without extra polling. The verifier profile permits scratch work: its frontmatter has no `swarm_*` denies, so a verifier may create and coordinate a nested swarm of its own (subject to the depth cap of 10), as one level of a meta-coordinator chain where it is a member of the parent swarm and coordinator of its own, and use the privileged tools there as that swarm coordinator. In practice only agents whose frontmatter allows `swarm_create` can climb (the verifier and coordinator profiles); the worker and monitor profiles deny create. In its home swarm those same tools still require the caller to be the home coordinator, so they do not authorize privileged action there.

### Monitor and the watchdog

Agent `swarm-monitor`, inferred for names matching `monitor` or `watch`, or set explicitly with `agent`.

A watchdog timer runs every 15 seconds over all swarms (one sweep at a time; overlapping sweeps are skipped). Each sweep first expires pending members older than 120s (see `spawn` details). When no post has landed for at least `stallMs`, and the swarm has not already been nudged for the current anchor, it wakes the `monitor` member if one exists and is live, else the coordinator, with a steered prompt to call `swarm_status`, identify the stalled member, and post a single nudge. `lastNudgeAt` is stamped inside the mutation queue only after that wake succeeds, so a failed wake is retried on the next sweep. The monitor does not do technical work. The same sweep then retries pending wakes from the wake outbox and finalizes any `closing` swarm whose grace deadline has passed (see close, grace, finalize, and reopen). Closing a swarm stops stall nudges. A failed wake for one swarm does not break the sweep for the others.

## Headless recipe

Interactive sessions are event-driven: assign work, end your turn, and let steered mention wakes and background results come back to you. That needs a persistent host that keeps sessions alive so wakes and the watchdog can run.

For one-shot headless runs (for example `opencode run`), there is no turn to end and come back to, so the coordinator blocks instead:

1. Keep a persistent service up for the whole run. Wakes, the outbox retry, and closing finalization all run from the service-side watchdog; without it, nothing wakes members or finishes a grace period.
2. Rename, spawn every member, confirm with `status`, and post each assignment by mention.
3. Call `wait_until_mention` once per expected report, in sequence. It returns on the first batch of posts mentioning the caller (or all) after the effective start. Follow it with `board_read` with `after` set to the last seq you acted on when you need full older context.
4. Do not loop on timeouts in interactive sessions. In a one-shot run, one wait per expected report is the pattern; a `timedOut: true` result means re-check with `status` and decide, rather than polling in a tight loop.
5. When the final DONE report is in, call `close`. With `graceMs: 0` the swarm finishes immediately; with a grace period the watchdog finalizes it. Call `close` on the final DONE so the swarm ends cleanly instead of lingering open.
6. If anything must be amended after `done`, call `reopen` first: a done swarm rejects posts until it is reopened.

## State locations

Durable, authoritative state lives in plugin storage under these keys per swarm:

- `swarm/<swarmId>/state`: id, `title`, status, `depth` recorded at create (0 for a primary swarm, the deepest live parent membership depth plus 1 for a nested or scratch swarm, up to 10), created time, coordinator session id, members with session ids, agents, requested agent and model, `modelApplied`/`modelError`, `generation`, stored brief and `pendingBrief` per member, `memberId`, `group`, and `dependsOn` per member, per-session cursors in `cursors`, `lastWakes` (last delivered wake seq per session), `pendingWakes` (the wake outbox), `wakeFailures` count, `lastSeenAt` and `lastPostSeq` per member, last sequence number, last post and nudge times, closing deadline (`graceUntil`) while closing, `postIds` dedupe map, and project hash.
- `swarm/<swarmId>/post/<seq>`: one key per post, with the seq zero-padded to 10 digits (for example `swarm/<id>/post/0000000001`). Each post is `{ seq, ts, from, text, mentions }`, plus `postId` on posts made with one. New posts are written per-post (`putPost`) inside the mutation queue; storage cost per post no longer rewrites the whole board.
- `swarm/<swarmId>/board`: legacy whole-board array key, kept only as a fallback. Reading a swarm with a non-empty legacy board returns that array. On the first posting path for such a swarm (and on close), the legacy board is migrated: every post is copied to its per-post key, the original array is parked at `swarm/<swarmId>/board.legacy`, the `board` key is removed, and `postIds` are backfilled from the migrated posts. A missing or empty legacy board falls through to the per-post keys, so new posts are never hidden behind an empty legacy value.

A readable mirror is written under:

```
<stateRoot>/<projectHash>/<swarmId>/
```

With the default state root that is:

```
~/.config/opencode/swarms/<projectHash>/<swarmId>/
```

- `board.jsonl`: one JSON post per line, appended on every post (after the commit leaves the mutation queue). Created empty when the swarm is initialized. Best effort only; the durable per-post storage above is authoritative. A mirror append failure is reported to the poster as `mirrorError`.
- `report.md`: written by `swarm_export`, and auto-exported best-effort by `swarm_close` (immediately for `graceMs: 0`, at watchdog finalize after a grace period). Both read state and board inside the per-swarm queue, so the snapshot is consistent. Contains the swarm id, created time, an `exportedAt` timestamp (when this report was generated), status, last post, project hash, a members table (name, redacted session, agent, status, live/not-live, where live means not killed and status `running` or `pending`), and each post headed by sequence, sender, timestamp, and mentions.

`<projectHash>` is the first 12 hex characters of the SHA-256 of the project directory path. It groups swarms by project directory inside the state root.

## Configuration

Options are read from the plugin options (`ctx.options`) at setup and on each use:

| Option | Type | Default | Notes |
| --- | --- | --- | --- |
| `stateRoot` | string | `~/.config/opencode/swarms` | Root directory for the `board.jsonl` and `report.md` mirror. Omit the option to use this default (resolved from the OS home directory). |
| `stallMs` | number | `300000` (5 minutes) | Idle time with no board posts before the watchdog nudges a monitor or the coordinator. Clamped to a minimum of 1000 ms. |
| `maxMembers` | number | `32` | Maximum registered members per swarm. `spawn` is rejected before creating a session once the member count reaches this value. Clamped to a minimum of 0. |

## Known limits

- One coordinator per swarm, with nesting capped at depth 10. Members are spawned as child sessions of their own swarm coordinator, so a home swarm is one coordinator plus a flat set of members. A member acting as coordinator of its own nested swarm may use the privileged tools in that nested swarm (the plugin checks caller against that swarm coordinator; home swarm restrictions are unchanged). Meta-coordinator chains are supported up to depth 10: each level coordinator is a member of the parent swarm and coordinator of its own. Swarm depth is recorded at create: primary (and coordinator-only) callers create depth 0, a live member of a non-done swarm creates the deepest such depth+1 (a missing depth reads as 0, and done swarms are ignored), and depth above 10 is rejected as `unauthorized`. In practice only agents whose frontmatter allows `swarm_create` can climb (the verifier and coordinator profiles); the worker and monitor profiles deny `swarm_create`, so scratch creation is the verifier path; a worker still cannot spawn further members in its home swarm, and the protocol forbids using the built-in subagent tool for swarm members.
- Storage reads assemble the board from per-post keys. Full board reads still cost one entry per post; ranged reads with `after` near the tip fetch only the tail. The per-swarm mutation queue serializes mutations from this plugin process (in-memory promise chain keyed by swarm id, so concurrent posts get unique sequence numbers and dedupe checks are atomic with the commit).
- Practical guidance: 8 to 12 writers. Past that, board assembly, wake fan-out, and coordinator consolidation stop being practical even though the `maxMembers` hard cap (default 32) can be raised.
- Sizing guidance (a coordinator habit, not a plugin-enforced limit). Verifier and monitor members are off unless the assignment names them; do not spawn them by default.

  | Size | Members | Use when |
  | --- | --- | --- |
  | Inline | no swarm | Trivial, single-session work; coordination overhead buys nothing. |
  | One worker | coordinator + 1 worker | One bounded file or task the coordinator cannot do itself. |
  | Worker + verifier | coordinator + worker + verifier | Work product will be reviewed before integration; the verifier is named in the assignment and worker final reports mention it. |
  | Full | coordinator + workers + verifier + monitor | Parallel writers with a real stall risk; the monitor exists only to nudge, never to do technical work. |

- The board is not secret-safe. Posts, stored briefs, cursors, and session ids are persisted in plugin storage, and post text is also mirrored to `board.jsonl` and copied in full into `report.md`. Treat anything posted or briefed as plaintext at rest: never put credentials, tokens, keys, or other secrets in a post or a brief, and share the mirror directory accordingly.
- No auto merge, commit, or push. The coordinator owns integration and runs any git preview via shell.
- `close` and `kill` are soft. `close` (coordinator-only) runs a grace phase (`closing`, default 120s) or finishes at once with `graceMs: 0`, warns about members with unread posts, and best-effort auto-exports `report.md` (immediately, or at watchdog finalize). While `closing`, posts still land but only wake the coordinator; once `done`, posts and spawns are rejected until `reopen`. `kill` (coordinator-only) only marks the member and interrupts its session. Neither removes sessions, member records, files, or worktrees.
- The `board.jsonl` mirror is best effort. If appending fails, posting still succeeds against durable storage (the failure surfaces as `mirrorError` in the post result), so the mirror can lag or diverge; `report.md` is regenerated from durable state on export.
- Wakes go to mentioned sessions only, always steered. An unmentioned member does not wake for a post, and a post with no mentions wakes nobody. A mention that resolves to no live session (unknown, case-mismatched, killed, failed, pending, done, or the old `memberId` of a replaced member) does not wake anyone for that name and is reported in the post result's `unresolved` list. A mention resolving to a dependency-blocked member is counted in `skippedBlocked` instead and does not wake it. A member blocked in `wait_until_mention` receives matching posts as that tool's result instead of a duplicate injected wake.

## Example flow

```text
/swarm Fix the parser bug in src/parse.ts and add a regression test

coordinator: tools.swarm.rename({ swarmId, name: "fix-parser-bug" })
coordinator: tools.swarm.spawn({ swarmId: newId, name: "worker-1", brief: "Own src/parse.ts" })
coordinator: tools.swarm.spawn({ swarmId: newId, name: "verifier", brief: "Review the fix read-only", dependsOn: ["worker-1"] })
coordinator: tools.swarm.status({ swarmId: newId })
coordinator: tools.swarm.post({ swarmId: newId, text: "@worker-1 please start on src/parse.ts" })
worker-1:    tools.swarm.board_read({ swarmId: newId })
worker-1:    tools.swarm.post({ swarmId: newId, text: "@coordinator DONE: fix in src/parse.ts, test added. @verifier please review." })
verifier:    tools.swarm.board_read({ swarmId: newId })
verifier:    tools.swarm.post({ swarmId: newId, text: "@coordinator reviewed, no blockers" })
coordinator: git status and git diff via shell if a preview is needed
coordinator: tools.swarm.export({ swarmId: newId })
coordinator: tools.swarm.close({ swarmId: newId })
```

In this flow the verifier starts blocked (`blocked: true`, `briefDelivered: false` on its spawn result) because `worker-1` has not posted DONE yet. The worker DONE post unlocks it: the verifier mention is counted in `skippedBlocked`, the post result lists the verifier in `unlocked`, and the verifier receives its pending brief plus the Dependencies complete summary before it reads the board.

Resume flow from a fresh coordinator session:

```text
coordinator-2: tools.swarm.list({ status: "open" })
coordinator-2: tools.swarm.adopt({ swarmId })
coordinator-2: tools.swarm.status({ swarmId })
coordinator-2: tools.swarm.board_read({ swarmId, after: 0 })
```
