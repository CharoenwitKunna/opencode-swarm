# opencode-swarm

OpenCode V2 plugin that runs a swarm of named subagents over a shared board. A coordinator session splits a task into pieces, spawns one worker session per piece, and a verifier reviews the diffs before anything lands. Members coordinate through board posts; mentions are the only wake switch.

Version 0.2.0. TypeScript ESM, no build step. OpenCode loads the `.ts` files directly. `@opencode/plugin` is pinned exactly in `package.json`. Do not loosen the pin.

## Layout

| File | Contents |
|---|---|
| `index.ts` | Plugin entry: `/swarm` command, tool registration wiring, watchdog start |
| `src/store.ts` | State and per-post board storage, mutation queue, cursors, member records, slug and ID generation |
| `src/wake.ts` | Mention parsing and resolution, steering delivery, wake outbox and coalescing |
| `src/watchdog.ts` | Stall detection, nudge dispatch, pending-wake retries, close-grace finalization |
| `src/protocol.ts` | Coordinator protocol and worker brief text injected into sessions |
| `src/tools/shared.ts` | Permission assert helper and the error envelope |
| `src/tools/write.ts` | create, rename, spawn, rebrief, post, kill, close, reopen, adopt |
| `src/tools/read.ts` | board_read, wait_until_mention, status, list, export |
| `agents/` | Agent profiles to copy into `~/.config/opencode/agents/` on install |

## Invariants (do not redesign without discussion)

- Mentions are the wake switch. A post mentioning a member wakes it. No mention, no wake. `@all` broadcasts. `@group` and `@prefix-*` expand to member sets.
- Delivery is always steer: wakes land at the next step boundary. There is no queue delivery mode.
- Spawn is always nested: members are child sessions of the coordinator. There is no parentless mode.
- `board_read` never consumes. Progress derives from `lastWakeSeq` and posting activity.
- No polling. Coordinators end their turn after assigning and get woken by mentions. `wait_until_mention` is the only blocking primitive, for headless runs and blocked members.
- No new per-agent flags. Semantics are baked in by role (coordinator, verifier, worker, monitor). Numeric inputs with safe defaults (`timeoutMs`, `graceMs`, `limit`, `after`) are the only knobs.
- Every tool returns the envelope: success `{ok:true, ...payload}`, failure `{ok:false, error:{code, message}}`.
- Mutating swarm tools in a swarm are coordinator-only, enforced in plugin code by session identity. Frontmatter denies are a second layer, not the boundary.
- Spawn depth is capped at 10: primary coordinators create depth 0 swarms, a live member creating a swarm makes depth+1 (deepest live membership in a non-done swarm plus 1; coordinator-only callers create depth 0, done swarms are ignored, and a missing depth reads as 0), and depth above 10 is rejected. Meta-coordinator chains are supported up to depth 10, each level coordinator being a member of the parent swarm and coordinator of its own; in practice only agents whose frontmatter allows `swarm_create` can climb (verifier and coordinator profiles), while worker and monitor profiles deny create.
- Storage: one key per post (`swarm/<id>/post/<seq>`), `lastSeq` on state is authoritative, legacy board arrays still read and migrate on first post with the original parked at `board.legacy`.
- Close has a grace window (`closing` state) where final reports are still accepted, then watchdog finalizes to `done` and auto-exports. `reopen` revives.

## Conventions

- Keep it small. Prefer deleting code over adding. If a feature needs a new flag an agent might forget, redesign until it does not.
- No em dash characters in code, docs, or commit messages.
- No AI co-author or generated-with attribution lines in commits.
- Never edit tests to make them pass. Fix the code or the genuinely wrong assertion.
- Commit messages are short imperatives with a scope prefix, for example `feat:`, `fix:`, `perf:`, `refactor:`, `docs:`.

## Testing

- `npm test` syntax-checks all 8 modules with `node --experimental-strip-types --check`. It does not typecheck or run behavior tests.
- Live behavior needs a running OpenCode service with the plugin loaded. After editing dependency modules (anything imported by `index.ts`), restart the background service (`opencode service restart`); plain reload can serve stale cached modules.
- Smoke path: create a scratch swarm, spawn a worker and a dependent worker (`dependsOn`), post, wait for unlock, check `status`, close with `graceMs: 0`. Verifier members cannot spawn by design in their home swarm; use your own scratch swarm as coordinator for live checks.

## Adding a tool

1. Register it in `src/tools/write.ts` or `src/tools/read.ts` with an `additionalProperties: false` schema.
2. Wrap the permission assert so denials return the envelope with code `unauthorized`.
3. Return through the shared envelope helpers, never raw strings.
4. Add one row to the README tools table and one line to `src/protocol.ts` if the coordinator must know it exists.
5. Run `npm test` and a live scratch smoke before committing.
