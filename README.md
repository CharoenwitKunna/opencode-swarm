# opencode-swarm

Board-based subagent coordination for OpenCode V2. A coordinator session spawns named member sessions, routes work by posting to a shared board, and wakes members only when they are mentioned. Members read the board with a per-session cursor, post progress, and report back to the coordinator.

The plugin id is `opencode-swarm` (`index.ts`). It registers one native command, `/swarm`, and a namespaced tool set of 14 tools that is enabled in Code Mode. Outside Code Mode the permission actions use the `swarm_<name>` spelling, for example `swarm_post`. In Code Mode call the same tools as `tools.swarm.<name>`, for example `tools.swarm.post`.

## Installation

Copy or clone this directory into `~/.config/opencode/plugins/opencode-swarm`, then install its pinned dependency inside it:

```sh
cd ~/.config/opencode/plugins/opencode-swarm
npm install --no-audit --no-fund
```

This installs the pinned `@opencode/plugin` 2.2.3 from `package.json`.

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

## How `/swarm` works

Typing `/swarm <request>` in a session:

1. Creates a new swarm with `initSwarm`: fresh id (`sw-<yyyymmdd>-<hhmmss>-<slug>-<16 hex>`), empty board, state stored as below, and an empty `board.jsonl` mirror. The `/swarm` title is derived from the prompt (whitespace collapsed, first 8 words, max 200 characters) and the slug is `slugify(title)`, so this id is a placeholder slug until the coordinator renames it (next step).
2. Records the current session as `coordinatorSessionID`, so the sender name `coordinator` (also `swarm-coordinator`) resolves to that session.
3. Re-prompts the same session with the coordinator protocol text prepended to the user request, preserving files, agents, skills, and delivery mode from the original prompt.

The coordinator protocol instructs the coordinator to rename the swarm first with an agent-chosen slug (step below), spawn every member with the swarm spawn tool rather than the built-in subagent tool, confirm membership with status before posting assignments, route work by mention and check `unresolved`, read the board, consolidate results, and never merge, push, or commit.

Creating a swarm directly with the `create` tool does the same initialization without re-prompting a session. Its optional `name` input sets the title (truncated to 200 characters) and the slug segment: `slugify` lowercases, turns runs of non `[a-z0-9]` characters into `-`, collapses and trims hyphens, clips to 24 characters, and falls back to `swarm`. It returns the swarm id and its state directory.

### `rename` and the agent-chosen slug

`rename` (`{swarmId, name}`) is the rename-first step of the coordinator protocol: before spawning anyone, the coordinator agent calls it with a short 2-4 word lowercase hyphenated name it chooses for this task (no secrets, no paths), then uses the returned id for everything after that.

- Guard: rename is allowed only on an empty swarm. If the swarm already has members, or `lastSeq` is not 0 (it already has posts), it returns a clear error naming the problem.
- Inside the per-swarm mutation queue for the old id, it mints `newId(name)` (same `sw-<yyyymmdd>-<hhmmss>-<slugify(name)>-<16 hex>` format), copies state (with the new `id` and `title` set to the name truncated to 200 characters) and the board to the new storage keys, removes the old storage keys, and moves the mirror directory with `fs.rename`. If the mirror move fails, it recreates the new mirror directory with an empty `board.jsonl`.
- It returns the new swarm id as text (`Renamed swarm <oldId> to <newId>`). The old id no longer resolves after a successful rename.

## Tools

The plugin registers 14 tools: `create`, `rename`, `spawn`, `rebrief`, `post`, `board_read`, `status`, `wait`, `kill`, `close`, `list`, `adopt`, `merge_preview`, and `export`. All tools except `create`, `list`, and `merge_preview` require a `swarmId`. Every tool asserts a permission named `swarm_<tool>` before running. Tool failures are returned as text results prefixed with the tool name, not raised.

| Tool | Code Mode call | Required inputs | Optional inputs | Behaviour |
| --- | --- | --- | --- | --- |
| create | `tools.swarm.create` | none | `name` | Initializes a new swarm and returns its id and state dir. Optional `name` sets the title and slug. The calling session becomes the coordinator. |
| rename | `tools.swarm.rename` | `swarmId`, `name` | none | Renames an empty swarm (no members, no posts) to an agent-chosen slug and returns the new id. See the rename section above. |
| spawn | `tools.swarm.spawn` | `swarmId`, `name` | `agent`, `model`, `brief` | Reserves a pending member record, creates a child session under the coordinator, finalizes the member, and wakes it with the roster-based worker brief. Returns `briefDelivered`, `modelApplied`, `modelError`, and `generation`. |
| rebrief | `tools.swarm.rebrief` | `swarmId`, `name` | none | Re-wakes a member with its stored brief and the current roster. Returns `briefDelivered` (false for a killed, failed, pending, done, or sessionless member). |
| post | `tools.swarm.post` | `swarmId`, `text` | `mentions`, `wake`, `postId` | Appends a post with the next sequence number. By default wakes mentioned live members with a queued prompt. Optional `postId` dedupes retries. Result reports `unresolved` names. |
| board_read | `tools.swarm.board_read` | `swarmId` | `after`, `limit`, `peek` | Returns posts with `seq` greater than the clamped `after` (default: the caller's cursor), up to `limit` posts (default 200, clamped to 1..1000), with `hasMore`, `latest`, `cursor`, and `unread`. `peek: true` reads without persisting. |
| status | `tools.swarm.status` | `swarmId` | none | Returns title, status, project hash, coordinator session id, members, `lastSeq`, `boardMax`, `seqMismatch`, `coordinatorCursor`, `stateDir`, and last post time. Per-member fields include derived `state`/`status`, `unread`, and `lastSeenAt`. |
| wait | `tools.swarm.wait` | `swarmId` | `after`, `timeoutMs` | Polls the board every 250 ms until a post after `after` appears or the timeout expires. Default timeout 15000 ms, clamped to 0 to 60000 ms. Returns posts, latest sequence, and `timedOut`. Does not advance the cursor. Stamps the caller's `lastSeenAt` on entry. |
| kill | `tools.swarm.kill` | `swarmId`, `name` | none | Marks the member killed, sets its status to `killed`, and interrupts its session with `resume: false`. Does not remove the member record, the session, or any worktree. |
| close | `tools.swarm.close` | `swarmId` | none | Marks the swarm `done` and stamps `lastNudgeAt`, so the watchdog stops nudging it; every non-killed member's status is set to `done`. Does not remove sessions or files. |
| list | `tools.swarm.list` | none | `status` | Lists swarms for this project (state entries under `swarm/`, scan pagination handled internally) with id, status, created time, `lastSeq`, member names, and title. Optional `status` filters by swarm status. |
| adopt | `tools.swarm.adopt` | `swarmId` | none | Sets the caller session as the swarm coordinator and returns a summary (id, title, status, created time, coordinator session id, member names, `lastSeq`, `boardMax`, `seqMismatch`, `coordinatorCursor`). |
| merge_preview | `tools.swarm.merge_preview` | none | `repo`, `branch` | Read-only git preview. Runs `git status --short` and `git diff --stat`, plus `git merge-tree --write-tree HEAD <branch>` when a branch is given. No merge, commit, or push. |
| export | `tools.swarm.export` | `swarmId` | none | Writes a Markdown postmortem (`report.md`) with swarm metadata, a members table, and every board post. Returns the file path. |

### Concurrency: the per-swarm mutation queue

Storage mutations for one swarm are serialized by a per-swarm mutation queue (`withQueue`, backed by an in-memory `Map<string, Promise<void>>` in the plugin process). Different swarms proceed in parallel. The queue covers, among others: `post` commit, the `spawn` reserve and finalize steps, `board_read` cursor persistence, `kill`, `close`, `adopt`, `rename`, the watchdog nudge stamp, and the `wait` entry stamp. Wake dispatch and the `board.jsonl` mirror append happen after the queue is released, and session creation during `spawn` also happens outside the queue. Sequence numbers are assigned inside the queue as `max(lastSeq, boardMax) + 1`.

### `spawn` details

- `agent` is optional. When omitted it is inferred from `name`, case-insensitively: names matching `verif`, `review`, or `check` get `swarm-verifier`; names matching `monitor` or `watch` get `swarm-monitor`; everything else gets `swarm-worker`.
- Reserve first: inside the queue, before anything is created, a pending member record is persisted (`status: "pending"`, `generation`, the brief capped at 20000 characters, requested agent and model, `modelApplied: false`, `modelError: ""`). The swarm must be `open`, the name must not already exist with a non-`failed` status, and the member count must stay within `maxMembers`. Replacing a `failed` member of the same name is allowed and increments `generation`.
- The child session is then created outside the queue with the coordinator as parent, title `swarm/<name>`, and metadata `{ swarmId, name }`.
- `model` is optional and best effort, validated before any switch is attempted: a string is split on the first `/` into `{ providerID, id }` (provider defaults to `opencode` when there is no `/`); an object must have non-empty string `providerID` and `id` and is otherwise rejected. A valid model is applied with `switchModel`. The outcome is recorded as `modelApplied` (boolean) and `modelError` (empty string on success, the validation or switch failure message otherwise); the member keeps the session default model when `modelApplied` is false.
- Finalize runs inside the queue and revalidates: the pending generation must still match, the swarm must still be `open`, and the non-failed member count must still fit `maxMembers`. On success the member becomes `running` with its session id and a zeroed cursor. On failure the member is marked `failed` (when the generation matches) and the just-created session is interrupted and removed on a best-effort basis.
- Brief delivery is last, after finalize, in its own try/catch: the new session is woken with `workerBrief(swarmId, name, brief, roster)`. A delivery failure does not unregister the member; it is reported as `briefDelivered: false` with `briefError`.
- The result detail reports `name`, `sessionID`, `agent`, `briefDelivered`, `modelApplied`, `modelError`, and `generation`.

### `rebrief` details

- Looks up the named member. A missing member is an error. A member that cannot be woken (no session id, killed, or status `killed`, `failed`, `pending`, or `done`) returns `briefDelivered: false` instead of an error.
- Otherwise it re-wakes the member with the stored brief (capped at 20000 characters) rebuilt through `workerBrief` with the current roster, so the roster and board protocol sections are fresh even though the brief text is the stored one. The result reports `briefDelivered` and, on failure, `briefError`.

### Roster-based briefs

`workerBrief` takes the current roster (member names from state) and renders a `ROSTER (exact names, case-sensitive)` section: an `@coordinator` line first, then one line per member name, deduplicated, with coordinator aliases skipped. The board protocol section tells the worker to mention `@coordinator` and the exact reviewer name from its assignment in its final report; no reviewer name is hardcoded in the brief. Both `spawn` (with the roster at finalize time) and `rebrief` (with the roster at rebrief time) use this.

### `post` and mentions

- The sender must be the coordinator session or a registered member session. Other sessions are rejected.
- Posting to a swarm whose status is not `open` is rejected and wakes nobody.
- Post size cap: `text` longer than 20000 characters is rejected before a sequence number is assigned, so `lastSeq` does not advance.
- Mentions are parsed by the plugin, not left to the model. Sources: `@name` tokens in `text` (word characters plus `.` and `-`, ignoring the `@` in email-like strings such as `a@b`) and the explicit `mentions` array. Trailing punctuation is stripped; a leading `@` on an explicit mention is stripped.
- Each mentioned name resolves to a session: `coordinator` and `swarm-coordinator` resolve to the coordinator session; any other name resolves to the member of that exact name (member names are case-sensitive). Duplicate targets are woken once, and a mention of the sender's own session is skipped silently.
- `@all` expands to every live member except the sender. Live means the member has a session id, is not killed, and its status is not `killed`, `failed`, `pending`, or `done`. The coordinator is not included in `@all`; mention `@coordinator` explicitly to wake it. `@all` works the same in the `mentions` array as in the text.
- Names that do not resolve to a live target (unknown name, case mismatch, or a killed, failed, pending, or done member) are collected in the result's `unresolved` array instead of being silently dropped. Check `unresolved` after every post and fix the name if anyone did not resolve.
- `postId` dedupe: when a `postId` string is supplied it is stored on the post. A retry with a `postId` already on the board (checked inside the queue) returns the existing post's `seq` with `deduped: true`, assigns no new sequence number, mirrors nothing, and wakes nobody.
- Waking is control flow, not text the model must watch for. A woken member receives a queued prompt (delivery `queue`, so it lands after its current work) saying it was mentioned on the board and to read new posts. The post result reports `seq`, `woken`, `failed`, `mentions`, `unresolved`, `mirrorError`, and whether waking was active, plus `deduped` and `postId` when applicable.
- Pass `wake: false` for quiet status posts so nobody is re-woken. Waking is also suppressed automatically when the text matches a quiet pattern: `re-delivery`, `redelivery`, `stale wake`, `duplicate wake`, `already completed at seq`, or `no action needed`.
- Sequence numbers start at 1 and increase by one per post. The durable board is written before the file mirror; a mirror failure is not fatal and is reported in `mirrorError`.

### `board_read`, cursors, `peek`, and `unread`

- Cursors live in `state.cursors`, keyed by session id. A legacy per-member `cursor` field is migrated into `state.cursors` on first read and is never written again.
- `after` defaults to the caller's stored cursor and is clamped to the range 0 to latest (`boardMax`, the highest sequence number on the board). An out-of-range `after` therefore reads from the clamped position instead of returning nothing or poisoning the cursor.
- `limit` defaults to 200 and is clamped to 1..1000. The result includes `hasMore` when more matching posts remain beyond `limit`.
- Cursor advance (non-peek reads by the coordinator or a member): an empty result never moves the cursor; a non-empty result moves it to `max(stored, lastReturned)`, so it never moves backwards. A non-peek read by a known sender also stamps that member's `lastSeenAt`.
- `peek: true` returns the same shape without persisting anything: the cursor and `lastSeenAt` are untouched, and the returned `cursor` is the stored cursor. Reads from an unknown sender never persist either.
- The result reports `posts`, `hasMore`, `latest`, the clamped `after`, `cursor`, and `unread` (posts with `seq` greater than the returned cursor).

### `status` fields

Top level: `id`, `title`, `status`, `projectHash`, `coordinatorSessionID`, `members`, `lastSeq`, `lastPostAt` (ISO string or null), `boardMax`, `seqMismatch` (`boardMax !== lastSeq`), `coordinatorCursor`, and `stateDir` (the mirror directory for this swarm).

Per member: `sessionID`, `owner`, `agent`, `requestedAgent`, `generation`, `status` and `state` (the same derived state), `storedStatus`, `killed`, `cursor` and `effectiveCursor` (the same value, from `state.cursors`), `unread` (`max(0, boardMax - effectiveCursor)`), `lastSeenAt` (ISO string or null), `lastPostSeq`, `modelApplied`, and `modelError`.

Derived state: `killed` when the member is killed; the stored status when it is `done`, `failed`, or `pending`; otherwise `working` when `lastSeenAt` is within 60 seconds, `idle` when it is within `stallMs`, and `blocked` beyond that. `lastSeenAt` is stamped on post, on non-peek `board_read`, on `wait` entry, and at spawn finalize.

### `list` and `adopt`: the resume flow

A new session that should take over an existing swarm does not need the old swarm id handed to it:

1. `tools.swarm.list({ status: "open" })` returns one summary per swarm for this project: `id`, `status`, `createdAt`, `lastSeq`, member names, and `title`. Internally it scans `swarm/` state entries with pagination (100 entries per scan page, following the scan cursor) and, when a state entry carries a `projectHash`, keeps only entries for the current project. The optional `status` input filters by swarm status.
2. `tools.swarm.adopt({ swarmId })` sets the caller session as the coordinator (`coordinatorSessionID`) inside the mutation queue and returns a summary with `coordinatorCursor` for the adopting session. From then on `@coordinator` mentions resolve to the adopting session, and the adopter drives the swarm with `status`, `board_read`, and `post` as usual.

### `merge_preview` details

- `repo` defaults to the current project directory, or `.` when none is known.
- Each git job runs with a 30 second timeout and a 10 MB output buffer. Failures are reported inline per section, including the exit code and captured output.
- It is a preview only. Integration stays with the coordinator, who merges, commits, and pushes outside the plugin if at all.

## Roles and protocol

### Coordinator

The session that ran `/swarm` or called `create`. It owns integration.

1. Call `swarm.rename` before spawning anyone, with a short agent-chosen hyphenated name for the task, and use the returned id for everything after that.
2. Spawn every member with `swarm.spawn` using a name and a brief. Do not use the built-in subagent tool for swarm members.
3. Call `swarm.status` and confirm every named worker and verifier appears in `members` before posting assignments. Spawn any missing name first.
4. Route work with `swarm.post`: write `@name` in the text or pass `mentions: ["name"]`. Use `@all` only when every live member (except the sender) should wake. Pass `wake: false` for duplicate or status-only posts.
5. After every post or spawn, check the result's `unresolved` and fix any name that did not resolve before assuming the member was woken or briefed.
6. Read progress with `swarm.board_read` (the cursor is tracked per session) or block briefly with `swarm.wait`.
7. Consolidate results, post a final report to the board and to the user, then `swarm.close` and optionally `swarm.export`.
8. Never merge, push, or commit from inside the swarm. Use `swarm.merge_preview` for a read-only check.

### Worker

Default agent: `swarm-worker`. Receives its brief plus the roster and board protocol at spawn, and a queued wake prompt on each later mention. If it is woken without its brief (for example after a lost wake), the coordinator can re-deliver the stored brief and current roster with `swarm.rebrief`.

- On wake, call `swarm.board_read` first; the cursor tracks what the worker has seen.
- Post progress with `swarm.post` while working.
- When finished, post one final report mentioning `@coordinator` and the exact reviewer name from the assignment (the roster in the brief lists the exact, case-sensitive names).
- Work only on owned files. Never merge, push, or commit.
- Never edit tests to make them pass; fix the code, or fix a genuinely wrong test and say so.
- On ambiguity, stop and post a question to `@coordinator` instead of guessing.
- If a wake is a duplicate or the work is already reported, post one short quiet acknowledgement (`wake: false`, no mentions) instead of redoing the work, and never append the same line twice.

### Verifier

Agent `swarm-verifier`, inferred for names matching `verif`, `review`, or `check`, or set explicitly with `agent`. Used for read-only review. The coordinator posts review requests by mention; the verifier reads the board, checks the work, and posts findings back mentioning `@coordinator`. Worker final reports mention the exact reviewer name from the assignment so review is routed without extra polling.

### Monitor and the watchdog

Agent `swarm-monitor`, inferred for names matching `monitor` or `watch`, or set explicitly with `agent`.

A watchdog timer runs every 15 seconds over all open swarms. When no post has landed for longer than `stallMs`, and the swarm has not already been nudged for the current anchor, it stamps `lastNudgeAt` inside the mutation queue and then wakes the `monitor` member if one exists, else `swarm-monitor`, else the coordinator, with a queued prompt to call `swarm.status`, identify the stalled member, and post a single nudge. The monitor does not do technical work. Closing a swarm (`swarm.close`) stops these nudges. A failed wake for one swarm does not break the sweep for the others.

## State locations

Durable, authoritative state lives in plugin storage under two keys per swarm:

- `swarm/<swarmId>/state`: id, `title`, status, created time, coordinator session id, members with session ids, agents, requested agent and model, `modelApplied`/`modelError`, `generation`, stored brief per member, per-session cursors in `cursors`, `lastSeenAt` and `lastPostSeq` per member, last sequence number, last post and nudge times, project hash.
- `swarm/<swarmId>/board`: the full array of posts `{ seq, ts, from, text, mentions }`, plus `postId` on posts made with one.

A readable mirror is written under:

```
<stateRoot>/<projectHash>/<swarmId>/
```

With the default state root that is:

```
~/.config/opencode/swarms/<projectHash>/<swarmId>/
```

- `board.jsonl`: one JSON post per line, appended on every post (after the commit leaves the mutation queue). Created empty when the swarm is initialized. Best effort only; the durable board above is authoritative. A mirror append failure is reported to the poster as `mirrorError`.
- `report.md`: written only by `swarm.export`. Contains the swarm id, created time, status, last post, project hash, a members table (name, session, agent, status, live/killed), and each post headed by sequence, sender, timestamp, and mentions.

`<projectHash>` is the first 12 hex characters of the SHA-256 of the project directory path. It groups swarms by project directory inside the state root.

## Configuration

Options are read from the plugin options (`ctx.options`) at setup and on each use:

| Option | Type | Default | Notes |
| --- | --- | --- | --- |
| `stateRoot` | string | `~/.config/opencode/swarms` | Root directory for the `board.jsonl` and `report.md` mirror. Omit the option to use this default (resolved from the OS home directory). |
| `stallMs` | number | `300000` (5 minutes) | Idle time with no board posts before the watchdog nudges a monitor or the coordinator. Clamped to a minimum of 1000 ms. |
| `maxMembers` | number | `32` | Maximum registered members per swarm. `spawn` is rejected before creating a session once the member count reaches this value. Clamped to a minimum of 0. |

## Known limits

- Depth 1. Members are spawned as child sessions of the coordinator session. A worker cannot spawn further swarm members, and the protocol forbids using the built-in subagent tool for swarm members. Treat the swarm as one coordinator plus a flat set of members.
- The board is one JSON value. Durable storage holds the whole post array under a single key, and every post rewrites that value in full (`readBoard`, append, `writeBoard`). Cost grows with board size. The per-swarm mutation queue serializes mutations from this plugin process (in-memory promise chain keyed by swarm id, so concurrent posts get unique sequence numbers and dedupe checks are atomic with the commit); it does not remove the whole-board rewrite cost.
- Practical guidance: 8 to 12 writers. Past that, whole-board rewrites, wake fan-out, and coordinator consolidation stop being practical even though the `maxMembers` hard cap (default 32) can be raised.
- No auto merge, commit, or push. `merge_preview` is read-only (`status`, `diff --stat`, optional `merge-tree`). The coordinator owns integration.
- `close` and `kill` are soft. `close` only marks the swarm done and stops watchdog nudges, and the swarm then rejects posts and spawns as a non-open swarm. `kill` only marks the member and interrupts its session. Neither removes sessions, member records, files, or worktrees.
- The `board.jsonl` mirror is best effort. If appending fails, posting still succeeds against durable storage (the failure surfaces as `mirrorError` in the post result), so the mirror can lag or diverge; `report.md` is regenerated from durable state on export.
- Wakes are queued prompts to mentioned sessions only. An unmentioned member does not wake for a post. A mention that resolves to no live session (unknown, case-mismatched, killed, failed, pending, or done) does not wake anyone for that name and is reported in the post result's `unresolved` list.

## Example flow

```text
/swarm Fix the parser bug in src/parse.ts and add a regression test

coordinator: tools.swarm.rename({ swarmId, name: "fix-parser-bug" })
coordinator: tools.swarm.spawn({ swarmId: newId, name: "worker-1", brief: "Own src/parse.ts" })
coordinator: tools.swarm.spawn({ swarmId: newId, name: "verifier", brief: "Review the fix read-only" })
coordinator: tools.swarm.status({ swarmId: newId })
coordinator: tools.swarm.post({ swarmId: newId, text: "@worker-1 please start on src/parse.ts" })
worker-1:    tools.swarm.board_read({ swarmId: newId })
worker-1:    tools.swarm.post({ swarmId: newId, text: "@coordinator DONE: fix in src/parse.ts, test added. @verifier please review." })
verifier:    tools.swarm.board_read({ swarmId: newId })
verifier:    tools.swarm.post({ swarmId: newId, text: "@coordinator reviewed, no blockers" })
coordinator: tools.swarm.merge_preview({ repo: ".", branch: "worker-1-branch" })
coordinator: tools.swarm.export({ swarmId: newId })
coordinator: tools.swarm.close({ swarmId: newId })
```

Resume flow from a fresh coordinator session:

```text
coordinator-2: tools.swarm.list({ status: "open" })
coordinator-2: tools.swarm.adopt({ swarmId })
coordinator-2: tools.swarm.status({ swarmId })
coordinator-2: tools.swarm.board_read({ swarmId, peek: true })
```
