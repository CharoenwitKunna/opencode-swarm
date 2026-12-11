/**
 * Read tools for opencode-swarm: board_read, status, wait, list
 * and export registrations.
 */

import { backfillDoneSeqs, boardMax, boardMaxOf, config, cursorOf, derivedMemberState, effectiveStartSeq, exportSnapshot, hasDoneSeqs, lastWakeSeqOf, projectHash, readBoard, readState, redactSessionID, scanAll, senderName, shapeBoardReadPost, swarmDir, timeMsOf, unsatisfiedDeps, withQueue, writeState } from "./store.ts"
import { assertPermission, errFrom, errResult, errorCodeFor, msg, okResult, TOOL_OPTIONS } from "./tools-shared.ts"
import { registerActiveWaiter, unregisterActiveWaiter } from "./wake.ts"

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

export function registerReadTools(ctx: any, editor: any): void {
  editor.add({
    name: "board_read",
    description:
      "Read swarm board posts after a sequence number. Pure history read: never advances or persists the caller's cursor (effective start derives from lastWakeSeq and poster activity). countOnly:true returns {count, latest, unread, cursor} with no posts. Optional from (array of sender names), mentionsMe and contains filters apply before limit; countOnly count is the filtered count, latest is overall, unread is unfiltered. Posts that do not mention the caller return {preview, digest:true, chars} instead of full text; own posts and coordinator or swarm-verifier callers see full text.",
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
          const stateLastSeq = boardMax(state)
          const callerName = senderName(state, sender)
          if (!callerName) {
            return {
              error: `swarm.board_read error: ${redactSessionID(sender)} is not the coordinator or a live member of ${swarmId}.`,
            }
          }
          const inputAfterGiven = Number.isFinite(input.after)
          const storedRaw = cursorOf(state, sender)
          const clampSeq = (v: number, max: number) => Math.min(Math.max(0, v), max)
          // Ranged read: fetch only seq > effective after. countOnly without
          // an explicit after fetches from 0 so its filtered count still
          // covers the whole board; with explicit after > 0 the count is
          // over that range and latest comes from state.lastSeq.
          const fetchAfter = countOnly
            ? inputAfterGiven
              ? clampSeq(Number(input.after), stateLastSeq)
              : 0
            : clampSeq(inputAfterGiven ? Number(input.after) : storedRaw, stateLastSeq)
          const board = await readBoard(ctx, swarmId, state, fetchAfter)
          const latest = Math.max(stateLastSeq, boardMaxOf(board))
          const stored = cursorOf(state, sender, latest)
          const after = clampSeq(inputAfterGiven ? Number(input.after) : stored, latest)
          const unread =
            fetchAfter <= stored
              ? board.filter((p: any) => Number(p.seq) > stored).length
              : Math.max(0, latest - stored)
          if (countOnly) {
            const countBase = board.filter((p: any) => Number(p.seq) > (inputAfterGiven ? after : 0))
            const filteredAll = applyBoardFilters(countBase, {
              fromList,
              mentionsMe: mentionsMeFilter,
              callerName,
              contains: containsFilter,
            })
            return { count: filteredAll.length, latest, unread, cursor: stored }
          }
          const matching = applyBoardFilters(board.filter((p: any) => Number(p.seq) > after), {
            fromList,
            mentionsMe: mentionsMeFilter,
            callerName,
            contains: containsFilter,
          })
          const page = matching.slice(0, limit)
          const hasMore = matching.length > page.length
          // Filters and limit ran on the full board above; shape each
          // returned post for this caller (full text or one-line digest).
          const posts = page.map((p: any) => shapeBoardReadPost(state, sender, p, containsFilter))
          // Pure history read: the cursor is never advanced or persisted
          // here. The effective start for waits derives from lastWakeSeq
          // and poster activity instead.
          return { posts, hasMore, latest, after, cursor: stored, unread }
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
        try {
          state = await readState(ctx, swarmId)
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
        latestSeq = boardMax(state)
        const startSeq = afterGiven
          ? Math.max(0, afterVal)
          : effectiveStartSeq(state, caller, callerName, latestSeq)
        try {
          registerActiveWaiter(caller, swarmId, startSeq, fromList.length ? { from: [...fromList] } : undefined)
          registered = true
        } catch {}
        while (true) {
          const board = await readBoard(ctx, swarmId, state, startSeq).catch(() => [] as any[])
          latestSeq = Math.max(latestSeq, boardMax(state), boardMaxOf(board))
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
          } catch {
            return okResult({ posts: [], latestSeq, timedOut: false, aborted: true })
          }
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
        if (registered) unregisterActiveWaiter(caller, swarmId)
      }
    },
  })

  editor.add({
    name: "status",
    description: "Return swarm state, summary counts by derived member state, an attention list (members needing attention, most urgent first), registered members, last sequence number, and last post time.",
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
        const swarmId = String(input.swarmId || "")
        const state = await readState(ctx, input.swarmId)
        if (!senderName(state, caller)) {
          return errResult(
            "unauthorized",
            `swarm.status error: ${redactSessionID(caller)} is not the coordinator or a live member of ${swarmId}.`,
          )
        }
        // Legacy swarms without doneSeqs: backfill once inside the queue
        // and persist; steady-state status needs no board read at all.
        if (!hasDoneSeqs(state)) {
          await withQueue(swarmId, async () => {
            const fresh = await readState(ctx, swarmId).catch(() => undefined)
            if (!fresh) return
            if (hasDoneSeqs(fresh)) {
              state.doneSeqs = fresh.doneSeqs
              return
            }
            const posts = await readBoard(ctx, swarmId, fresh).catch(() => undefined)
            if (posts) {
              backfillDoneSeqs(fresh, posts)
              await writeState(ctx, swarmId, fresh)
              state.doneSeqs = fresh.doneSeqs
            }
          }).catch(() => {})
        }
        // Backfill failed (storage error): fall back to a board scan for
        // this call only; unsatisfiedDeps ignores it once doneSeqs exists.
        const legacyBoard = hasDoneSeqs(state) ? undefined : await readBoard(ctx, swarmId, state).catch(() => undefined)
        const boardMaxValue = boardMax(state)
        const lastSeq = boardMaxValue
        const stallMs = config(ctx).stallMs
        const now = Date.now()
        const pendingWakesCount = countCollection(state.pendingWakes)
        const wakeFailuresCount = countCollection(state.wakeFailures)
        const summaryCounts: Record<string, number> = {
          working: 0,
          idle: 0,
          stalled: 0,
          blocked: 0,
          pending: 0,
          done: 0,
          failed: 0,
          killed: 0,
        }
        const attentionRaw: Array<{ name: string; reasons: string[]; blockedBy: string[]; lastPostSeq: number; ageMs: number | null }> = []
        const members: Record<string, any> = {}
        for (const [memberName, memberValue] of Object.entries(state.members ?? {})) {
          const memberObj = (memberValue ?? {}) as any
          const effectiveCursor = cursorOf(state, String(memberObj.sessionID || ""), boardMaxValue)
          const lastSeenMs = timeMsOf(memberObj.lastSeenAt)
          const storedStatus = String(memberObj.status || "")
          const derived = derivedMemberState(memberObj, now, stallMs)
          const dependsOn: string[] = Array.isArray(memberObj.dependsOn)
            ? memberObj.dependsOn.map((d: any) => String(d).trim().replace(/^@/, "")).filter(Boolean)
            : []
          const depBlocked = storedStatus === "blocked"
          const blockedBy: string[] = unsatisfiedDeps(state, legacyBoard, memberName)
          const deadlock =
            depBlocked &&
            dependsOn.some((dep: string) => {
              let depMember: any = state.members?.[dep]
              if (!depMember) {
                for (const candidate of Object.values(state.members ?? {}) as any[]) {
                  if (candidate?.memberId && String(candidate.memberId) === dep) depMember = candidate
                }
              }
              return (
                !depMember ||
                !!depMember.killed ||
                depMember.status === "killed" ||
                depMember.status === "failed"
              )
            })
          const unreadCount = Math.max(0, boardMaxValue - effectiveCursor)
          const ageMs: number | null = lastSeenMs ? Math.max(0, now - lastSeenMs) : null
          const ageForStall = ageMs === null ? Number.POSITIVE_INFINITY : ageMs
          summaryCounts[derived] = (summaryCounts[derived] ?? 0) + 1
          const reasons: string[] = []
          if (deadlock) reasons.push("deadlock")
          if (blockedBy.length > 0) reasons.push("blockedBy")
          if (unreadCount > 0) reasons.push("unread")
          if (pendingWakesCount > 0) reasons.push("pendingWakes")
          if (wakeFailuresCount > 0) reasons.push("wakeFailures")
          if (ageForStall >= stallMs) reasons.push("stalled")
          if (reasons.length > 0) {
            attentionRaw.push({
              name: memberName,
              reasons,
              blockedBy: [...blockedBy],
              lastPostSeq: Number(memberObj.lastPostSeq || 0),
              ageMs,
            })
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
            unread: unreadCount,
            lastSeenAt: lastSeenMs ? new Date(lastSeenMs).toISOString() : null,
            lastPostSeq: Number(memberObj.lastPostSeq || 0),
            lastWakeSeq: lastWakeSeqOf(state, memberName, String(memberObj.sessionID || "")),
            modelApplied: !!memberObj.modelApplied,
            modelError: String(memberObj.modelError || ""),
            memberId: memberObj.memberId || null,
            group: memberObj.group ?? null,
            dependsOn,
            blockedBy,
            deadlock,
          }
        }
        // Attention first: deadlock and dependency blocks outrank stalls,
        // wake trouble, then plain unread mail; older age breaks ties.
        const attentionWeight: Record<string, number> = {
          deadlock: 16,
          blockedBy: 8,
          stalled: 4,
          pendingWakes: 2,
          wakeFailures: 2,
          unread: 1,
        }
        const attention = [...attentionRaw].sort((a, b) => {
          const score = (e: (typeof attentionRaw)[number]) =>
            e.reasons.reduce((sum: number, r: string) => sum + (attentionWeight[r] ?? 0), 0)
          const byScore = score(b) - score(a)
          if (byScore !== 0) return byScore
          const ageA = a.ageMs === null ? Number.POSITIVE_INFINITY : a.ageMs
          const ageB = b.ageMs === null ? Number.POSITIVE_INFINITY : b.ageMs
          if (ageB !== ageA) return ageB - ageA
          return a.name.localeCompare(b.name)
        })
        return okResult(
            {
              id: state.id,
              title: state.title || "",
              status: state.status,
              projectHash: state.projectHash,
              coordinatorSessionID: redactSessionID(state.coordinatorSessionID),
              summary: { counts: summaryCounts, total: Object.keys(members).length },
              attention,
              members,
              lastSeq,
              lastPostAt: state.lastPostAt ? new Date(Number(state.lastPostAt)).toISOString() : null,
              boardMax: boardMaxValue,
              seqMismatch: boardMaxValue !== lastSeq,
              coordinatorCursor: cursorOf(state, String(state.coordinatorSessionID || ""), boardMaxValue),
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
        const entries = await scanAll(ctx, "swarm/", {
          onError: () => {
            truncated = true
          },
        })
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
        return okResult({ swarms: out, entries: out, truncated })
      } catch (e) {
        return errFrom(e, "swarm.list error: ")
      }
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
