/**
 * Read tools for opencode-swarm: board_read, status, wait, list,
 * export and merge_preview registrations.
 */

import { execFile } from "node:child_process"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { boardMaxOf, config, cursorOf, exportSnapshot, memberBySession, projectHash, readBoard, readState, redactSessionID, swarmDir, timeMsOf, withQueue, writeState } from "./store.ts"
import { assertPermission, errFrom, errResult, errorCodeFor, msg, okResult, textResult, TOOL_OPTIONS } from "./tools-shared.ts"
import { senderName } from "./wake.ts"

const execFileAsync = promisify(execFile)

function normalizeFromList(inputFrom: any): string[] {
  const rawList: any[] = Array.isArray(inputFrom) ? inputFrom : typeof inputFrom === "string" && inputFrom ? [inputFrom] : []
  const out: string[] = []
  for (const raw of rawList) {
    const name = String(raw ?? "").trim().replace(/^@/, "")
    if (name) out.push(name)
  }
  return out
}

function applyBoardFilters(
  posts: any[],
  opts: { fromList: string[]; mentionsMe: boolean; callerName: string; contains: string },
): any[] {
  let out = posts
  if (opts.fromList.length) {
    out = out.filter((p: any) => opts.fromList.includes(String(p?.from || "").replace(/^@/, "")))
  }
  if (opts.mentionsMe) {
    out = out.filter(
      (p: any) =>
        Array.isArray(p?.mentions) &&
        p.mentions.map((m: any) => String(m).replace(/^@/, "")).includes(opts.callerName),
    )
  }
  if (opts.contains) {
    out = out.filter((p: any) => String(p?.text || "").includes(opts.contains))
  }
  return out
}

function countCollection(value: any): number {
  if (Array.isArray(value)) return value.length
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.floor(value))
  if (value && typeof value === "object") return Object.keys(value).length
  return 0
}

function lastWakeSeqOf(state: any, memberName: string, memberObj: any): number {
  const lastWakes = state?.lastWakes
  if (!lastWakes || typeof lastWakes !== "object") return 0
  for (const candidate of [memberName, String(memberObj?.sessionID || "")]) {
    if (!candidate) continue
    const value = lastWakes[candidate]
    if (value === undefined || value === null) continue
    if (typeof value === "object") {
      return Number(value.seq ?? value.lastWakeSeq ?? value.wakeSeq ?? 0) || 0
    }
    return Number(value) || 0
  }
  return 0
}

async function wakeRegistryFn(names: string[]): Promise<((...args: any[]) => any) | undefined> {
  try {
    const wakeMod: any = await import("./wake.ts")
    for (const name of names) {
      if (typeof wakeMod[name] === "function") return wakeMod[name]
    }
  } catch {}
  return undefined
}

async function registerActiveWaiterBestEffort(
  sessionID: string,
  swarmId: string,
  startSeq: number,
  startedAt: number,
  fromList: string[],
): Promise<boolean> {
  const fn = await wakeRegistryFn(["registerActiveWaiter", "registerWaiter", "addActiveWaiter"])
  if (!fn) return false
  const filter = fromList.length ? { from: [...fromList] } : undefined
  try {
    await fn(sessionID, swarmId, startSeq, filter)
    return true
  } catch {}
  try {
    await fn({ sessionID, swarmId, startSeq, startedAt, seq: startSeq, after: startSeq, filter, from: [...fromList] })
    return true
  } catch {}
  try {
    await fn(swarmId, sessionID)
    return true
  } catch {}
  return false
}

async function unregisterActiveWaiterBestEffort(sessionID: string, swarmId: string): Promise<void> {
  const fn = await wakeRegistryFn(["unregisterActiveWaiter", "unregisterWaiter", "removeActiveWaiter"])
  if (!fn) return
  try {
    const removed = await fn(sessionID, swarmId)
    if (removed !== false) return
  } catch {}
  try {
    const removed = await fn({ sessionID, swarmId })
    if (removed !== false) return
  } catch {}
  try {
    await fn(swarmId, sessionID)
  } catch {}
}

export function registerReadTools(ctx: any, editor: any): void {
  editor.add({
    name: "board_read",
    description:
      "Read swarm board posts after a sequence number. Pure history read: never advances or persists the caller's cursor (effective start derives from lastWakeSeq and poster activity). countOnly:true returns {count, latest, unread, cursor} with no posts. Optional from (array of sender names), mentionsMe and contains filters apply before limit; countOnly count is the filtered count, latest is overall, unread is unfiltered.",
    input: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        after: { type: "number" },
        limit: { type: "number" },
        countOnly: { type: "boolean" },
        from: { type: "array", items: { type: "string" } },
        mentionsMe: { type: "boolean" },
        contains: { type: "string" },
      },
      required: ["swarmId"],
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      try {
        await assertPermission(ctx, context, "swarm_board_read", [String(input?.swarmId || "")])
      } catch (e) {
        return errResult("unauthorized", `swarm.board_read error: ${msg(e)}`)
      }
      try {
        const swarmId = String(input.swarmId || "")
        const sender = String(context?.sessionID || "")
        const countOnly = input.countOnly === true
        const rawLimit = Number.isFinite(input.limit) ? Number(input.limit) : 200
        const limit = Math.min(1000, Math.max(1, Math.floor(rawLimit)))
        const fromList = normalizeFromList(input.from)
        const mentionsMeFilter = input.mentionsMe === true
        const containsFilter = typeof input.contains === "string" ? input.contains : ""
        const outcome: any = await withQueue(swarmId, async () => {
          const state = await readState(ctx, swarmId)
          const board = await readBoard(ctx, swarmId, state)
          const latest = boardMaxOf(board)
          const callerName = senderName(state, sender)
          if (!callerName) {
            return {
              error: `swarm.board_read error: ${redactSessionID(sender)} is not the coordinator or a live member of ${swarmId}.`,
            }
          }
          const stored = cursorOf(state, sender, latest)
          if (countOnly) {
            const filteredAll = applyBoardFilters(board, {
              fromList,
              mentionsMe: mentionsMeFilter,
              callerName,
              contains: containsFilter,
            })
            const unreadCount = board.filter((p: any) => Number(p.seq) > stored).length
            return { count: filteredAll.length, latest, unread: unreadCount, cursor: stored }
          }
          const afterRaw = Number.isFinite(input.after) ? Number(input.after) : stored
          const after = Math.min(Math.max(0, afterRaw), latest)
          const matching = applyBoardFilters(board.filter((p: any) => Number(p.seq) > after), {
            fromList,
            mentionsMe: mentionsMeFilter,
            callerName,
            contains: containsFilter,
          })
          const posts = matching.slice(0, limit)
          const hasMore = matching.length > posts.length
          // Pure history read: the cursor is never advanced or persisted
          // here. The effective start for waits derives from lastWakeSeq
          // and poster activity instead.
          const cursor = stored
          const unread = board.filter((p: any) => Number(p.seq) > cursor).length
          return { posts, hasMore, latest, after, cursor, unread }
        })
        if (outcome?.error) return errResult(errorCodeFor(String(outcome.error)), String(outcome.error))
        return okResult(outcome)
      } catch (e) {
        return errFrom(e, "swarm.board_read error: ")
      }
    },
  })

  editor.add({
    name: "wait_until_mention",
    description:
      "Wait until board posts mentioning the caller (or mentioning all) appear after the effective start sequence, then return the first match batch. Does not advance the caller's cursor, but records lastWakes for returned seqs. Polls every 250ms until timeoutMs (default 300000, clamped to 0..600000).",
    input: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        timeoutMs: { type: "number" },
        from: { type: "array", items: { type: "string" } },
        after: { type: "number" },
        limit: { type: "number" },
      },
      required: ["swarmId"],
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      try {
        await assertPermission(ctx, context, "swarm_wait_until_mention", [String(input?.swarmId || "")])
      } catch (e) {
        return errResult("unauthorized", `swarm.wait_until_mention error: ${msg(e)}`)
      }
      const swarmId = String(input.swarmId || "")
      const caller = String(context?.sessionID || "")
      const timeoutMs = Number.isFinite(input.timeoutMs)
        ? Math.min(600000, Math.max(0, Math.floor(Number(input.timeoutMs))))
        : 300000
      const fromList = normalizeFromList(input.from)
      const limit = Number.isFinite(input.limit)
        ? Math.min(1000, Math.max(1, Math.floor(Number(input.limit))))
        : 50
      const afterGiven = Number.isFinite(input.after)
      const afterVal = afterGiven ? Math.floor(Number(input.after)) : 0
      const started = Date.now()
      let registered = false
      let latestSeq = 0
      try {
        let state: any
        let board: any[] = []
        try {
          state = await readState(ctx, swarmId)
          board = await readBoard(ctx, swarmId, state)
        } catch (e) {
          return errFrom(e, "swarm.wait_until_mention error: ")
        }
        let callerName = senderName(state, caller)
        if (!callerName) {
          return errResult(
            "unauthorized",
            `swarm.wait_until_mention error: ${redactSessionID(caller)} is not the coordinator or a live member of ${swarmId}.`,
          )
        }
        latestSeq = boardMaxOf(board)
        const startSeq = afterGiven
          ? Math.max(0, afterVal)
          : Math.max(cursorOf(state, caller, latestSeq), lastWakeSeqOf(state, callerName, { sessionID: caller }))
        registered = await registerActiveWaiterBestEffort(caller, swarmId, startSeq, started, fromList)
        while (true) {
          const matches = board.filter((p: any) => {
            if (Number(p.seq) <= startSeq) return false
            const mentions = Array.isArray(p.mentions)
              ? p.mentions.map((m: any) => String(m).replace(/^@/, ""))
              : []
            if (!mentions.includes(callerName) && !mentions.includes("all")) return false
            if (fromList.length && !fromList.includes(String(p.from || "").replace(/^@/, ""))) return false
            return true
          })
          if (matches.length) {
            const posts = matches.slice(0, limit).map((p: any) => {
              const rawText = String(p.text || "")
              const truncated = rawText.length > 4000
              return {
                seq: Number(p.seq),
                from: String(p.from || ""),
                mentions: Array.isArray(p.mentions) ? p.mentions.map((m: any) => String(m)) : [],
                text: truncated ? rawText.slice(0, 4000) : rawText,
                truncated,
              }
            })
            try {
              await withQueue(swarmId, async () => {
                const fresh = await readState(ctx, swarmId)
                if (!fresh.lastWakes || typeof fresh.lastWakes !== "object" || Array.isArray(fresh.lastWakes)) {
                  fresh.lastWakes = {}
                }
                for (const post of posts) {
                  fresh.lastWakes[caller] = {
                    seq: post.seq,
                    wakeId: `${swarmId}/${post.seq}/${callerName}`,
                    at: Date.now(),
                  }
                }
                await writeState(ctx, swarmId, fresh)
              })
            } catch {}
            return okResult({ posts, latestSeq, timedOut: false, aborted: false })
          }
          const signal: any = context?.signal
          if (signal?.aborted || state?.status !== "open") {
            return okResult({ posts: [], latestSeq, timedOut: false, aborted: true })
          }
          if (Date.now() - started >= timeoutMs) {
            return okResult({ posts: [], latestSeq, timedOut: true, aborted: false })
          }
          await new Promise((resolvePromise) => setTimeout(resolvePromise, 250))
          try {
            state = await readState(ctx, swarmId)
            board = await readBoard(ctx, swarmId, state)
          } catch {
            return okResult({ posts: [], latestSeq, timedOut: false, aborted: true })
          }
          latestSeq = boardMaxOf(board)
          const nextCallerName = senderName(state, caller)
          if (!nextCallerName) {
            return errResult(
              "unauthorized",
              `swarm.wait_until_mention error: ${redactSessionID(caller)} is not the coordinator or a live member of ${swarmId}.`,
            )
          }
          callerName = nextCallerName
        }
      } catch (e) {
        return errFrom(e, "swarm.wait_until_mention error: ")
      } finally {
        if (registered) await unregisterActiveWaiterBestEffort(caller, swarmId)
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
      try {
        await assertPermission(ctx, context, "swarm_status", [String(input?.swarmId || "")])
      } catch (e) {
        return errResult("unauthorized", `swarm.status error: ${msg(e)}`)
      }
      try {
        const caller = String(context?.sessionID || "")
        const state = await readState(ctx, input.swarmId)
        if (!senderName(state, caller)) {
          return errResult(
            "unauthorized",
            `swarm.status error: ${redactSessionID(caller)} is not the coordinator or a live member of ${String(input.swarmId || "")}.`,
          )
        }
        const boardMax = Number(state.lastSeq || 0) || 0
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
            lastWakeSeq: lastWakeSeqOf(state, memberName, memberObj),
            modelApplied: !!memberObj.modelApplied,
            modelError: String(memberObj.modelError || ""),
          }
        }
        return okResult(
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
              pendingWakes: countCollection(state.pendingWakes),
              wakeFailures: countCollection(state.wakeFailures),
              stateDir: swarmDir(ctx, input.swarmId),
            },
        )
      } catch (e) {
        return errFrom(e, "swarm.status error: ")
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
      try {
        await assertPermission(ctx, context, "swarm_list")
      } catch (e) {
        return errResult("unauthorized", `swarm.list error: ${msg(e)}`)
      }
      try {
        const wantedStatus = typeof input?.status === "string" && input.status ? input.status : ""
        const rawDir = typeof ctx?.location?.directory === "string" ? ctx.location.directory : ""
        const thisHash = projectHash(ctx)
        if (!rawDir || !thisHash) return okResult({ swarms: [], entries: [], truncated: false })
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
        if (truncated) return okResult({ swarms: out, entries: out, truncated: true })
        return okResult({ swarms: out, entries: out, truncated: false })
      } catch (e) {
        return errFrom(e, "swarm.list error: ")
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
      try {
        await assertPermission(ctx, context, "swarm_merge_preview", [String(input?.repo || ".")])
      } catch (e) {
        return errResult("unauthorized", `swarm.merge_preview error: ${msg(e)}`)
      }
      const rawRepo = typeof input?.repo === "string" ? input.repo : ""
      const rawBranch = typeof input?.branch === "string" ? input.branch : ""
      if (rawRepo.trim().startsWith("-")) {
        return errResult("invalid_input", `swarm.merge_preview error: repo must not start with "-".`)
      }
      if (rawBranch.trim().startsWith("-")) {
        return errResult("invalid_input", `swarm.merge_preview error: branch must not start with "-".`)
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
        return errResult(
          "invalid_input",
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
      return okResult({ repo, branch: rawBranch || null, output: out.join("\n\n") })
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
      try {
        await assertPermission(ctx, context, "swarm_export", [String(input?.swarmId || "")])
      } catch (e) {
        return errResult("unauthorized", `swarm.export error: ${msg(e)}`)
      }
      try {
        const caller = String(context?.sessionID || "")
        const swarmId = String(input.swarmId || "")
        const state = await readState(ctx, swarmId)
        if (String(state.coordinatorSessionID || "") !== caller) {
          return errResult(
            "unauthorized",
            `swarm.export error: coordinator only; caller is not the coordinator of ${swarmId}.`,
          )
        }
        const snap = await exportSnapshot(ctx, swarmId)
        return okResult({ swarmId, path: snap.path })
      } catch (e) {
        return errFrom(e, "swarm.export error: ")
      }
    },
  })

}
