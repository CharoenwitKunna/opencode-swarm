/**
 * opencode-swarm - OpenCode V2 board-based subagent coordination.
 *
 * Registers a native /swarm command and a namespaced, Code-Mode enabled tool
 * set (swarm_post, swarm_board_read, ...). Mentions are parsed by the plugin,
 * not left to the model: a post wakes every mentioned live member with a
 * queued synthetic message so the mention lands after that member's current
 * work without appearing as a user turn in its transcript.
 *
 * State lives in ctx.storage under swarm/<id>/state and swarm/<id>/board.
 * A readable JSONL mirror is written under stateRoot/<projectHash>/<id>/.
 */

import { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { coordinatorProtocol } from "./protocol.ts"
import { config, projectHash, swarmDir, truncateTitle, titleFromPrompt, newId, readState, writeState, readBoard, writeBoard, mirrorPost, initSwarm, withQueue, cursorOf, boardMaxOf, timeMsOf, isLiveMember, senderName, resolveTarget, memberBySession, redactSessionID, writeExportSnapshot, splitModel } from "./store.ts"
import { startWatchdog } from "./watchdog.ts"
import { assertPermission, msg, textResult, TOOL_OPTIONS } from "./tools-shared.ts"
import { registerWriteTools } from "./tools-write.ts"

const execFileAsync = promisify(execFile)


// Per-swarm mutation queue: serializes storage mutations for one swarm while
// letting different swarms proceed in parallel. Wake dispatch and other
// session calls happen after the queue is released.
























// Single cursor source, backed by state.cursors. A legacy member.cursor is
// migrated into state.cursors on first read; member.cursor is never written.













// ---------------------------------------------------------------------------
// plugin
// ---------------------------------------------------------------------------

export default Plugin.define({
  id: "opencode-swarm",
  async setup(ctx: any) {
    await ctx.command.transform((editor: any) => {
      editor.add({
        name: "swarm",
        description: "Coordinate a swarm of subagents over a shared board with wake-on-mention.",
        async execute({ sessionID, prompt, delivery }: any) {
          try {
            const promptText = String(prompt?.text ?? "")
            const derivedTitle = titleFromPrompt(promptText)
            const id = await initSwarm(ctx, sessionID, { nameHint: derivedTitle, title: derivedTitle })
            const text = `${coordinatorProtocol(id)}\n\n${promptText}`
            await ctx.session.prompt({
              sessionID,
              text,
              files: prompt?.files,
              agents: prompt?.agents,
              skills: prompt?.skills,
              delivery,
            } as any)
          } catch (e) {
            // Log only. A second prompt submission would duplicate the request.
            console.error("[opencode-swarm] /swarm command failed:", msg(e))
          }
        },
      })
    })

    await ctx.tool.transform((editor: any) => {
      registerWriteTools(ctx, editor)





      editor.add({
        name: "board_read",
        description:
          "Read swarm board posts after a sequence number and advance the caller's cursor. peek:true reads without persisting. countOnly:true returns {count, latest, unread, cursor} with no posts and never advances or persists the cursor.",
        input: {
          type: "object",
          properties: {
            swarmId: { type: "string" },
            after: { type: "number" },
            limit: { type: "number" },
            peek: { type: "boolean" },
            countOnly: { type: "boolean" },
          },
          required: ["swarmId"],
          additionalProperties: false,
        },
        options: TOOL_OPTIONS,
        async execute(input: any, context: any) {
          await assertPermission(ctx, context, "swarm_board_read")
          try {
            const swarmId = String(input.swarmId || "")
            const sender = String(context?.sessionID || "")
            const peek = input.peek === true
            const countOnly = input.countOnly === true
            const rawLimit = Number.isFinite(input.limit) ? Number(input.limit) : 200
            const limit = Math.min(1000, Math.max(1, Math.floor(rawLimit)))
            const outcome: any = await withQueue(swarmId, async () => {
              const state = await readState(ctx, swarmId)
              const board = await readBoard(ctx, swarmId)
              const latest = boardMaxOf(board)
              const callerName = senderName(state, sender)
              if (!callerName) {
                return {
                  error: `swarm.board_read error: ${sender} is not the coordinator or a live member of ${swarmId}.`,
                }
              }
              const member = memberBySession(state, sender)
              const stored = cursorOf(state, sender, latest)
              if (countOnly) {
                const unreadCount = board.filter((p: any) => Number(p.seq) > stored).length
                return { count: board.length, latest, unread: unreadCount, cursor: stored }
              }
              const afterRaw = Number.isFinite(input.after) ? Number(input.after) : stored
              const after = Math.min(Math.max(0, afterRaw), latest)
              const matching = board.filter((p: any) => Number(p.seq) > after)
              const posts = matching.slice(0, limit)
              const hasMore = matching.length > posts.length
              const lastReturned = posts.length ? Math.max(...posts.map((p: any) => Number(p.seq))) : null
              // An empty result never moves the cursor backwards, but a
              // non-peek empty read still persists the clamped (repaired)
              // cursor. A non-empty result never moves it backwards.
              const computedCursor = lastReturned === null ? stored : Math.max(stored, lastReturned)
              const cursor = peek ? stored : computedCursor
              const unread = board.filter((p: any) => Number(p.seq) > cursor).length
              if (!peek) {
                state.cursors = state.cursors ?? {}
                state.cursors[sender] = computedCursor
                if (member) {
                  member.member.lastSeenAt = Date.now()
                  delete member.member.cursor
                }
                await writeState(ctx, swarmId, state)
              }
              return { posts, hasMore, latest, after, cursor, unread }
            })
            if (outcome?.error) return textResult(String(outcome.error))
            return textResult(JSON.stringify(outcome, null, 2))
          } catch (e) {
            return textResult(`swarm.board_read error: ${msg(e)}`)
          }
        },
      })

      editor.add({
        name: "wait",
        description:
          "Wait until board posts mentioning the caller appear, then return them. Does not advance the caller's cursor.",
        input: {
          type: "object",
          properties: {
            swarmId: { type: "string" },
            after: { type: "number" },
            timeoutMs: { type: "number" },
            mentionsMe: { type: "boolean" },
            from: { type: "string" },
            limit: { type: "number" },
          },
          required: ["swarmId"],
          additionalProperties: false,
        },
        options: TOOL_OPTIONS,
        async execute(input: any, context: any) {
          await assertPermission(ctx, context, "swarm_wait")
          try {
            const swarmId = String(input.swarmId || "")
            const caller = String(context?.sessionID || "")
            const timeoutMs = Number.isFinite(input.timeoutMs)
              ? Math.min(600000, Math.max(0, Math.floor(Number(input.timeoutMs))))
              : 60000
            const mentionsMe = input.mentionsMe !== false
            const fromFilter =
              typeof input.from === "string" ? input.from.trim().replace(/^@/, "") : ""
            const limit = Number.isFinite(input.limit)
              ? Math.min(1000, Math.max(1, Math.floor(Number(input.limit))))
              : 50
            const started = Date.now()
            let first = true
            while (true) {
              let state: any
              let board: any[] = []
              try {
                state = await readState(ctx, swarmId)
                board = await readBoard(ctx, swarmId)
              } catch (e) {
                if (first) return textResult(`swarm.wait error: ${msg(e)}`)
                return textResult(
                  JSON.stringify({ posts: [], latest: 0, timedOut: false, aborted: true }, null, 2),
                )
              }
              first = false
              const latest = boardMaxOf(board)
              const callerName = senderName(state, caller)
              if (!callerName) {
                return textResult(
                  `swarm.wait error: ${caller} is not the coordinator or a live member of ${swarmId}.`,
                )
              }
              const afterVal = Number.isFinite(input.after)
                ? Number(input.after)
                : cursorOf(state, caller, latest)
              let filtered = board.filter((p: any) => Number(p.seq) > afterVal)
              if (mentionsMe) {
                filtered = filtered.filter(
                  (p: any) =>
                    Array.isArray(p.mentions) &&
                    p.mentions.map((m: any) => String(m).replace(/^@/, "")).includes(callerName),
                )
              }
              if (fromFilter) {
                filtered = filtered.filter((p: any) => String(p.from || "") === fromFilter)
              }
              filtered = filtered.slice(0, limit)
              if (filtered.length) {
                return textResult(
                  JSON.stringify({ posts: filtered, latest, timedOut: false, aborted: false }, null, 2),
                )
              }
              if (state?.status !== "open") {
                return textResult(
                  JSON.stringify({ posts: [], latest, timedOut: false, aborted: true }, null, 2),
                )
              }
              if (Date.now() - started >= timeoutMs) {
                return textResult(
                  JSON.stringify({ posts: [], latest, timedOut: true, aborted: false }, null, 2),
                )
              }
              await new Promise((resolvePromise) => setTimeout(resolvePromise, 250))
            }
          } catch (e) {
            return textResult(`swarm.wait error: ${msg(e)}`)
          }
        },
      })

      editor.add({
        name: "status",
        description: "Return swarm state, registered members, last sequence number, and last post time.",
        input: {
          type: "object",
          properties: { swarmId: { type: "string" } },
          required: ["swarmId"],
          additionalProperties: false,
        },
        options: TOOL_OPTIONS,
        async execute(input: any, context: any) {
          await assertPermission(ctx, context, "swarm_status")
          try {
            const caller = String(context?.sessionID || "")
            const state = await readState(ctx, input.swarmId)
            if (!senderName(state, caller)) {
              return textResult(
                `swarm.status error: ${caller} is not the coordinator or a live member of ${String(input.swarmId || "")}.`,
              )
            }
            const board = await readBoard(ctx, input.swarmId)
            const boardMax = boardMaxOf(board)
            const lastSeq = Number(state.lastSeq || 0)
            const stallMs = config(ctx).stallMs
            const now = Date.now()
            const members: Record<string, any> = {}
            for (const [memberName, memberValue] of Object.entries(state.members ?? {})) {
              const memberObj = (memberValue ?? {}) as any
              const effectiveCursor = cursorOf(state, String(memberObj.sessionID || ""), boardMax)
              const lastSeenMs = timeMsOf(memberObj.lastSeenAt)
              const storedStatus = String(memberObj.status || "")
              let derived: string
              if (memberObj.killed || storedStatus === "killed") derived = "killed"
              else if (
                storedStatus === "done" ||
                storedStatus === "failed" ||
                storedStatus === "pending"
              ) {
                derived = storedStatus
              } else {
                const age = lastSeenMs ? Math.max(0, now - lastSeenMs) : Number.POSITIVE_INFINITY
                if (age >= stallMs) derived = "blocked"
                else if (age < 60000) derived = "working"
                else derived = "idle"
              }
              members[memberName] = {
                sessionID: redactSessionID(memberObj.sessionID || ""),
                owner: redactSessionID(memberObj.owner || ""),
                agent: memberObj.agent || "",
                requestedAgent: memberObj.requestedAgent || "",
                generation: Number(memberObj.generation || 0) || 0,
                status: derived,
                state: derived,
                storedStatus: storedStatus || null,
                killed: !!memberObj.killed,
                cursor: effectiveCursor,
                effectiveCursor,
                unread: Math.max(0, boardMax - effectiveCursor),
                lastSeenAt: lastSeenMs ? new Date(lastSeenMs).toISOString() : null,
                lastPostSeq: Number(memberObj.lastPostSeq || 0),
                modelApplied: !!memberObj.modelApplied,
                modelError: String(memberObj.modelError || ""),
              }
            }
            return textResult(
              JSON.stringify(
                {
                  id: state.id,
                  title: state.title || "",
                  status: state.status,
                  projectHash: state.projectHash,
                  coordinatorSessionID: redactSessionID(state.coordinatorSessionID),
                  members,
                  lastSeq,
                  lastPostAt: state.lastPostAt ? new Date(Number(state.lastPostAt)).toISOString() : null,
                  boardMax,
                  seqMismatch: boardMax !== lastSeq,
                  coordinatorCursor: cursorOf(state, String(state.coordinatorSessionID || ""), boardMax),
                  stateDir: swarmDir(ctx, input.swarmId),
                },
                null,
                2,
              ),
            )
          } catch (e) {
            return textResult(`swarm.status error: ${msg(e)}`)
          }
        },
      })



      editor.add({
        name: "list",
        description: "List swarms for this project (state entries under swarm/), newest scan pagination handled internally.",
        input: {
          type: "object",
          properties: { status: { type: "string" } },
          additionalProperties: false,
        },
        options: TOOL_OPTIONS,
        async execute(input: any, context: any) {
          await assertPermission(ctx, context, "swarm_list")
          try {
            const wantedStatus = typeof input?.status === "string" && input.status ? input.status : ""
            const rawDir = typeof ctx?.location?.directory === "string" ? ctx.location.directory : ""
            const thisHash = projectHash(ctx)
            if (!rawDir || !thisHash) return textResult("[]")
            const out: Array<Record<string, any>> = []
            const seenIds = new Set<string>()
            let truncated = false
            let after: any = undefined
            let guard = 0
            while (guard++ < 1000) {
              const args: Record<string, any> = { prefix: "swarm/", limit: 100 }
              if (after !== undefined) args.after = after
              let result: any
              try {
                result = await ctx.storage.scan(args)
              } catch {
                truncated = true
                break
              }
              const entries: any[] = Array.isArray(result) ? result : (result?.entries ?? result?.items ?? [])
              for (const entry of entries) {
                const key = typeof entry?.key === "string" ? entry.key : ""
                if (!key.endsWith("/state")) continue
                const parsedId = key.slice("swarm/".length, -"/state".length)
                let state: any =
                  entry?.value && typeof entry.value === "object" && ("status" in entry.value || "members" in entry.value)
                    ? entry.value
                    : entry?.state && typeof entry.state === "object"
                      ? entry.state
                      : null
                if (!state) {
                  try {
                    state = await readState(ctx, parsedId)
                  } catch {
                    continue
                  }
                }
                if (state.projectHash && state.projectHash !== thisHash) continue
                if (wantedStatus && state.status !== wantedStatus) continue
                const entryId = String(state.id || parsedId)
                if (seenIds.has(entryId)) continue
                seenIds.add(entryId)
                out.push({
                  id: entryId,
                  status: state.status || "",
                  createdAt: state.createdAt || "",
                  lastSeq: Number(state.lastSeq || 0),
                  members: Object.keys(state.members ?? {}),
                  title: state.title || "",
                })
              }
              let next: any = result?.next ?? result?.cursor ?? result?.nextCursor ?? result?.after
              if (next && typeof next === "object") next = next.after ?? next.cursor ?? next.next ?? undefined
              if (!next || next === after) break
              after = next
            }
            if (truncated) return textResult(JSON.stringify({ entries: out, truncated: true }, null, 2))
            return textResult(JSON.stringify(out, null, 2))
          } catch (e) {
            return textResult(`swarm.list error: ${msg(e)}`)
          }
        },
      })


      editor.add({
        name: "merge_preview",
        description:
          "Git preview: status --short, diff --stat, and merge-tree --write-tree if branch given. --write-tree writes tree objects to the object database; working tree untouched. No merge, commit, or push.",
        input: {
          type: "object",
          properties: {
            repo: { type: "string" },
            branch: { type: "string" },
          },
          additionalProperties: false,
        },
        options: TOOL_OPTIONS,
        async execute(input: any, context: any) {
          await assertPermission(ctx, context, "swarm_merge_preview")
          const rawRepo = typeof input?.repo === "string" ? input.repo : ""
          const rawBranch = typeof input?.branch === "string" ? input.branch : ""
          if (rawRepo.trim().startsWith("-")) {
            return textResult(`swarm.merge_preview error: repo must not start with "-".`)
          }
          if (rawBranch.trim().startsWith("-")) {
            return textResult(`swarm.merge_preview error: branch must not start with "-".`)
          }
          const baseDir =
            typeof ctx?.location?.directory === "string" && ctx.location.directory
              ? ctx.location.directory
              : "."
          const resolvedBase = resolve(baseDir)
          const repo = resolve(resolvedBase, rawRepo || ".")
          const relToBase = relative(resolvedBase, repo)
          const insideBase =
            relToBase === "" ||
            (relToBase !== ".." && !relToBase.startsWith(`..${sep}`) && !isAbsolute(relToBase))
          if (!insideBase) {
            return textResult(
              `swarm.merge_preview error: repo "${repo}" is outside the project directory "${resolvedBase}".`,
            )
          }
          const gitPrefix = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.pager=cat"]
          const jobs: Array<{ label: string; args: string[] }> = [
            { label: "status", args: [...gitPrefix, "-C", repo, "status", "--short"] },
            { label: "diff", args: [...gitPrefix, "-C", repo, "diff", "--stat"] },
          ]
          if (rawBranch) {
            jobs.unshift({
              label: "merge-tree",
              args: [...gitPrefix, "-C", repo, "merge-tree", "--write-tree", "HEAD", rawBranch],
            })
          }
          const out: string[] = [
            "merge-preview: merge-tree --write-tree writes tree objects to the object database; working tree untouched. status and diff are read-only.",
          ]
          for (const job of jobs) {
            try {
              const { stdout, stderr } = await execFileAsync("git", job.args, {
                timeout: 30000,
                maxBuffer: 10 * 1024 * 1024,
              })
              out.push(`## ${job.label}\n${stdout}${stderr ? `\n(stderr) ${stderr}` : ""}`)
            } catch (e: any) {
              out.push(
                `## ${job.label} (exit ${e?.code ?? "?"})\n${e?.stdout ?? ""}${e?.stderr ?? ""}\nerror: ${msg(e)}`,
              )
            }
          }
          return textResult(out.join("\n\n"))
        },
      })

      editor.add({
        name: "export",
        description: "Write a Markdown postmortem with members and board posts to the swarm state directory.",
        input: {
          type: "object",
          properties: { swarmId: { type: "string" } },
          required: ["swarmId"],
          additionalProperties: false,
        },
        options: TOOL_OPTIONS,
        async execute(input: any, context: any) {
          await assertPermission(ctx, context, "swarm_export")
          try {
            const caller = String(context?.sessionID || "")
            const snap = await writeExportSnapshot(ctx, String(input.swarmId || ""), {
              coordinatorSessionID: caller,
            })
            if (!snap.ok) return textResult(snap.error)
            return textResult(`Postmortem written to ${snap.path}`)
          } catch (e) {
            return textResult(`swarm.export error: ${msg(e)}`)
          }
        },
      })
    })

    return startWatchdog(ctx)
  },
})
