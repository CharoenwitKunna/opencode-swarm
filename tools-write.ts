/**
 * Write tools for opencode-swarm: create, rename, spawn, rebrief, post,
 * kill, close and adopt registrations.
 */

import { promises as fs } from "node:fs"
import { join } from "node:path"
import { workerBrief } from "./protocol.ts"
import { boardMaxOf, config, cursorOf, initSwarm, isLiveMember, memberBySession, mirrorPost, newId, readBoard, readState, splitModel, swarmDir, truncateTitle, withQueue, writeBoard, writeExportSnapshot, writeState } from "./store.ts"
import { parseMentions, resolveTarget, senderName, wakeMember, wakePostTargets } from "./wake.ts"
import { assertPermission, msg, textResult, TOOL_OPTIONS } from "./tools-shared.ts"

function rosterOf(state: any): string[] {
  return Object.keys(state?.members ?? {})
}

export function registerWriteTools(ctx: any, editor: any): void {
  editor.add({
    name: "create",
    description: "Initialize a new swarm board and return its id. Optional name sets the title and slug.",
    input: {
      type: "object",
      properties: { name: { type: "string" } },
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      await assertPermission(ctx, context, "swarm_create")
      try {
        const name = typeof input?.name === "string" ? truncateTitle(input.name) : ""
        const id = await initSwarm(ctx, context?.sessionID, { nameHint: name, title: name })
        return textResult(`Swarm created: ${id}\nState dir: ${swarmDir(ctx, id)}`)
      } catch (e) {
        return textResult(`swarm.create error: ${msg(e)}`)
      }
    },
  })

  editor.add({
    name: "rename",
    description: "Rename an empty swarm (no members, no posts) to an agent-chosen slug and return the new id.",
    input: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        name: { type: "string" },
      },
      required: ["swarmId", "name"],
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      await assertPermission(ctx, context, "swarm_rename")
      try {
        const oldId = String(input.swarmId || "")
        const nameRaw = String(input.name || "")
        const callerSessionID = String(context?.sessionID || "")
        if (!nameRaw.trim()) return textResult("swarm.rename error: name is required")
        const title = truncateTitle(nameRaw)
        const outcome = await withQueue(oldId, async () => {
          const state = await readState(ctx, oldId)
          if (callerSessionID !== String(state.coordinatorSessionID || "")) {
            return {
              ok: false as const,
              error: `swarm.rename error: coordinator only; caller is not the coordinator of ${oldId}.`,
            }
          }
          const memberNames = Object.keys(state.members ?? {})
          if (memberNames.length > 0) {
            return {
              ok: false as const,
              error: `swarm.rename error: swarm ${oldId} already has members (${memberNames.join(", ")}); rename is only allowed on an empty swarm.`,
            }
          }
          if (Number(state.lastSeq || 0) !== 0) {
            return {
              ok: false as const,
              error: `swarm.rename error: swarm ${oldId} already has posts (lastSeq ${Number(
                state.lastSeq || 0,
              )}); rename is only allowed before any posts.`,
            }
          }
          const board = await readBoard(ctx, oldId)
          const boardMax = boardMaxOf(board)
          if (boardMax !== 0 || board.length !== 0) {
            return {
              ok: false as const,
              error: `swarm.rename error: swarm ${oldId} already has posts (boardMax ${boardMax}, ${board.length} post(s)); rename is only allowed on an empty board.`,
            }
          }
          const newIdValue = newId(nameRaw)
          const newState = { ...state, id: newIdValue, title }
          await writeState(ctx, newIdValue, newState)
          await writeBoard(ctx, newIdValue, board)
          const removeKey = async (key: string) => {
            if (typeof ctx?.storage?.remove === "function") await ctx.storage.remove(key)
            else if (typeof ctx?.storage?.delete === "function") await ctx.storage.delete(key)
            else await ctx.storage.set(key, null)
          }
          await removeKey(`swarm/${oldId}/state`)
          await removeKey(`swarm/${oldId}/board`)
          const oldDir = swarmDir(ctx, oldId)
          const newDir = swarmDir(ctx, newIdValue)
          try {
            await fs.rename(oldDir, newDir)
          } catch {
            await fs.mkdir(newDir, { recursive: true })
            await fs.writeFile(join(newDir, "board.jsonl"), "", "utf8")
          }
          return { ok: true as const, newId: newIdValue }
        })
        if (!outcome.ok) return textResult(outcome.error)
        return textResult(`Renamed swarm ${oldId} to ${outcome.newId}`)
      } catch (e) {
        return textResult(`swarm.rename error: ${msg(e)}`)
      }
    },
  })

  editor.add({
    name: "spawn",
    description: "Create a child session for a swarm member and post its briefing to the board.",
    input: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        name: { type: "string" },
        agent: { type: "string" },
        model: {},
        brief: { type: "string" },
        nested: { type: "boolean" },
      },
      required: ["swarmId", "name"],
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      await assertPermission(ctx, context, "swarm_spawn")
      try {
        const swarmId = String(input.swarmId || "")
        const name = String(input.name || "").trim()
        if (!name) return textResult("swarm.spawn error: name is required")
        const brief = String(input.brief || "").slice(0, 20000)
        const requestedAgent =
          typeof input.agent === "string" && input.agent.trim() ? input.agent.trim() : ""
        const inferredAgent = /verif|review|check/i.test(name)
          ? "swarm-verifier"
          : /monitor|watch/i.test(name)
            ? "swarm-monitor"
            : "swarm-worker"
        const agent = requestedAgent || inferredAgent
        if (!["swarm-worker", "swarm-verifier", "swarm-monitor"].includes(agent)) {
          return textResult(
            `swarm.spawn error: agent "${agent}" is not allowed; use swarm-worker, swarm-verifier, or swarm-monitor.`,
          )
        }
        const requestedModel = input.model ?? null
        const callerSessionID = String(context?.sessionID || "")
        // Reserve: persist a pending record inside the queue before creating anything.
        const reserve = await withQueue(swarmId, async () => {
          const state = await readState(ctx, swarmId)
          if (callerSessionID !== String(state.coordinatorSessionID || "")) {
            return {
              ok: false as const,
              error: `swarm.spawn error: coordinator only; caller is not the coordinator of ${swarmId}.`,
            }
          }
          if (state.status !== "open") {
            return {
              ok: false as const,
              error: `swarm.spawn error: Swarm ${swarmId} is ${state.status}; cannot spawn.`,
            }
          }
          const existing = state.members?.[name]
          if (existing && existing.status !== "failed") {
            return {
              ok: false as const,
              error: `swarm.spawn error: Member ${name} already exists in ${swarmId}.`,
            }
          }
          const maxMembers = config(ctx).maxMembers
          const memberCount = Object.keys(state.members ?? {}).length
          const effectiveCount = existing ? memberCount : memberCount + 1
          if (effectiveCount > maxMembers) {
            return {
              ok: false as const,
              error: `swarm.spawn error: maxMembers limit (${maxMembers}) reached for ${swarmId}; cannot spawn ${name}.`,
            }
          }
          const generation = existing ? Number(existing.generation || 0) + 1 : 1
          state.members = state.members ?? {}
          state.members[name] = {
            sessionID: "",
            owner: callerSessionID,
            agent,
            requestedAgent,
            model: requestedModel,
            requestedModel,
            brief,
            status: "pending",
            generation,
            killed: false,
            pendingSince: Date.now(),
            lastSeenAt: Date.now(),
            lastPostSeq: 0,
            modelApplied: false,
            modelError: "",
          }
          await writeState(ctx, swarmId, state)
          return {
            ok: true as const,
            generation,
            parentID: state.coordinatorSessionID || callerSessionID,
          }
        })
        if (!reserve.ok) return textResult(reserve.error)
        const markFailed = async (errText: string) => {
          await withQueue(swarmId, async () => {
            const fresh = await readState(ctx, swarmId)
            const member = fresh.members?.[name]
            if (member && Number(member.generation || 0) === reserve.generation) {
              member.status = "failed"
              member.error = errText
              await writeState(ctx, swarmId, fresh)
            }
          }).catch(() => {})
        }
        // Create outside the queue.
        let sessionID = ""
        try {
          const createArgs: Record<string, any> = {
            agent,
            title: `swarm/${name}`,
            metadata: { swarmId, name },
          }
          if (input.nested === true) createArgs.parentID = reserve.parentID
          const created = (await ctx.session.create(createArgs as any)) as any
          sessionID = String(created?.id ?? created?.sessionID ?? "")
        } catch (e) {
          await markFailed(msg(e))
          return textResult(`swarm.spawn error: ${msg(e)}`)
        }
        if (!sessionID) {
          await markFailed("session creation returned no id")
          return textResult("swarm.spawn error: session creation returned no id")
        }
        // Persist the new sessionID on the pending record before any
        // further work, so a crash before finalize leaves a resumable
        // pending record the watchdog can time out and interrupt.
        try {
          await withQueue(swarmId, async () => {
            const fresh = await readState(ctx, swarmId)
            const pendingMember = fresh.members?.[name]
            if (
              pendingMember &&
              Number(pendingMember.generation || 0) === reserve.generation &&
              pendingMember.status === "pending" &&
              !pendingMember.killed
            ) {
              pendingMember.sessionID = sessionID
              await writeState(ctx, swarmId, fresh)
            }
          })
        } catch {}
        // Model switch outside the queue, validated before attempting it.
        let modelApplied = false
        let modelError = ""
        if (input.model !== undefined && input.model !== null && input.model !== "") {
          let ref: any
          let valid = true
          let why = ""
          if (typeof input.model === "string") {
            ref = splitModel(input.model)
            if (!ref?.providerID || !ref?.id) {
              valid = false
              why = "Invalid model string: expected provider/model."
            }
          } else if (typeof input.model === "object" && !Array.isArray(input.model)) {
            if (
              typeof input.model.providerID === "string" &&
              input.model.providerID &&
              typeof input.model.id === "string" &&
              input.model.id
            ) {
              ref = input.model
            } else {
              valid = false
              why = "Invalid model object: providerID and id must be non-empty strings."
            }
          } else {
            valid = false
            why = "Invalid model: expected a string or an object with providerID and id."
          }
          if (!valid) {
            modelError = why
          } else {
            try {
              if (typeof ctx?.session?.switchModel !== "function") {
                throw new Error("ctx.session.switchModel is unavailable")
              }
              await ctx.session.switchModel({ sessionID, model: ref } as any)
              modelApplied = true
            } catch (e) {
              modelError = msg(e)
            }
          }
        }
        // Finalize inside the queue, revalidating swarm state.
        const finalize = await withQueue(swarmId, async () => {
          const state = await readState(ctx, swarmId)
          const member = state.members?.[name]
          const generationMatches = !!member && Number(member.generation || 0) === reserve.generation
          const pendingOk = !!member && member.status === "pending" && !member.killed && generationMatches
          const maxMembers = config(ctx).maxMembers
          const activeCount = Object.values(state.members ?? {}).filter(
            (m: any) => m?.status !== "failed",
          ).length
          if (!pendingOk || state.status !== "open" || activeCount > maxMembers) {
            let reason: string
            if (!pendingOk) reason = `member ${name} is no longer pending in ${swarmId}`
            else if (state.status !== "open") reason = `Swarm ${swarmId} is ${state.status}; cannot spawn ${name}.`
            else
              reason = `swarm.spawn error: maxMembers limit (${maxMembers}) reached for ${swarmId}; cannot spawn ${name}.`
            if (pendingOk && member) {
              member.status = "failed"
              member.sessionID = sessionID
              member.modelApplied = modelApplied
              member.modelError = modelError
              await writeState(ctx, swarmId, state)
            }
            return { ok: false as const, reason }
          }
          member.sessionID = sessionID
          member.status = "running"
          member.agent = agent
          member.requestedAgent = requestedAgent
          member.model = requestedModel
          member.requestedModel = requestedModel
          member.brief = brief
          member.modelApplied = modelApplied
          member.modelError = modelError
          member.killed = false
          member.lastSeenAt = Date.now()
          member.lastPostSeq = 0
          delete member.cursor
          delete member.error
          state.cursors = state.cursors ?? {}
          state.cursors[sessionID] = 0
          await writeState(ctx, swarmId, state)
          return { ok: true as const, roster: rosterOf(state), generation: reserve.generation }
        })
        if (!finalize.ok) {
          try {
            if (typeof ctx?.session?.interrupt === "function") {
              await ctx.session.interrupt({ sessionID, resume: false } as any)
            }
          } catch {}
          try {
            if (typeof ctx?.session?.remove === "function") {
              await ctx.session.remove({ sessionID } as any)
            }
          } catch {}
          const prefix = finalize.reason.startsWith("swarm.spawn error") ? "" : "swarm.spawn error: "
          return textResult(`${prefix}${finalize.reason}`)
        }
        // Brief delivery after finalize, in its own try/catch. A delivery
        // failure does not unregister the member.
        let briefDelivered = true
        let briefError = ""
        try {
          await wakeMember(
            ctx,
            sessionID,
            `${workerBrief(swarmId, name, brief, finalize.roster)} wakeId:${swarmId}/brief/${name}/${finalize.generation}`,
          )
        } catch (e) {
          briefDelivered = false
          briefError = msg(e)
        }
        const detail: Record<string, any> = {
          name,
          sessionID,
          agent,
          briefDelivered,
          modelApplied,
          modelError,
          generation: finalize.generation,
        }
        if (briefError) detail.briefError = briefError
        return textResult(
          `Spawned ${name} as ${sessionID} (agent ${agent}).\n${JSON.stringify(detail)}`,
        )
      } catch (e) {
        return textResult(`swarm.spawn error: ${msg(e)}`)
      }
    },
  })

  editor.add({
    name: "rebrief",
    description: "Re-wake a swarm member with its stored brief and the current roster.",
    input: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        name: { type: "string" },
      },
      required: ["swarmId", "name"],
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      await assertPermission(ctx, context, "swarm_rebrief")
      try {
        const swarmId = String(input.swarmId || "")
        const name = String(input.name || "").trim()
        if (!name) return textResult("swarm.rebrief error: name is required")
        const state = await readState(ctx, swarmId)
        const member = state.members?.[name]
        if (!member) return textResult(`swarm.rebrief error: member ${name} not found in ${swarmId}.`)
        const sessionID = String(member.sessionID || "")
        const unavailable =
          !sessionID ||
          !!member.killed ||
          member.status === "killed" ||
          member.status === "failed" ||
          member.status === "pending" ||
          member.status === "done"
        if (unavailable) {
          return textResult(JSON.stringify({ swarmId, name, sessionID, briefDelivered: false }, null, 2))
        }
        let briefDelivered = true
        let briefError = ""
        try {
          await wakeMember(
            ctx,
            sessionID,
            `${workerBrief(swarmId, name, String(member.brief || "").slice(0, 20000), rosterOf(state))} wakeId:${swarmId}/brief/${name}/${Number(member.generation || 0) || 0}`,
          )
        } catch (e) {
          briefDelivered = false
          briefError = msg(e)
        }
        const detail: Record<string, any> = { swarmId, name, sessionID, briefDelivered }
        if (briefError) detail.briefError = briefError
        return textResult(JSON.stringify(detail, null, 2))
      } catch (e) {
        return textResult(`swarm.rebrief error: ${msg(e)}`)
      }
    },
  })

  editor.add({
    name: "post",
    description: "Post to the swarm board. By default wakes mentioned live members; pass wake:false for quiet status posts. Optional postId dedupes retries.",
    input: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        text: { type: "string" },
        mentions: { type: "array", items: { type: "string" } },
        wake: { type: "boolean" },
        postId: { type: "string" },
      },
      required: ["swarmId", "text"],
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      await assertPermission(ctx, context, "swarm_post")
      try {
        const swarmId = String(input.swarmId || "")
        const sender = String(context?.sessionID || "")
        const text = String(input.text ?? "")
        const postId = typeof input.postId === "string" && input.postId ? input.postId : ""
        const quiet = /\b(re-?delivery|stale wake|duplicate wake|already completed at seq|no action needed)\b/i.test(
          text,
        )
        const shouldWake = input.wake !== false && !quiet
        // Commit inside the queue; mirror and wake dispatch happen after.
        const committed = await withQueue(swarmId, async () => {
          const state = await readState(ctx, swarmId)
          if (state.status !== "open") {
            return {
              ok: false as const,
              error: `swarm.post error: swarm ${swarmId} is ${state.status}; cannot post to a non-open swarm.`,
            }
          }
          const from = senderName(state, sender)
          if (!from) {
            return {
              ok: false as const,
              error: `swarm.post error: ${sender} is not the coordinator or a member of ${swarmId}.`,
            }
          }
          if (text.length > 20000) {
            return {
              ok: false as const,
              error: `swarm.post error: text exceeds 20000 characters (${text.length}); post rejected.`,
            }
          }
          const mentions = parseMentions(text, input.mentions)
          const board = await readBoard(ctx, swarmId)
          const resolveMentions = (list: string[]) => {
            const targets: Array<{ name: string; sessionID: string; generation: number }> = []
            const seenSessions = new Set<string>()
            const unresolved: string[] = []
            for (const raw of list) {
              const mentionName = String(raw || "").replace(/^@/, "")
              if (mentionName === "all") {
                for (const [memberName, member] of Object.entries(state.members ?? {})) {
                  if (!isLiveMember(member)) continue
                  const sid = String((member as any).sessionID)
                  if (sid === sender || seenSessions.has(sid)) continue
                  seenSessions.add(sid)
                  targets.push({
                    name: memberName,
                    sessionID: sid,
                    generation: Number((member as any).generation || 0) || 0,
                  })
                }
                continue
              }
              const target = resolveTarget(state, mentionName)
              if (!target || target.killed || !target.sessionID) {
                unresolved.push(mentionName)
                continue
              }
              if (target.sessionID === sender) continue
              if (seenSessions.has(target.sessionID)) continue
              seenSessions.add(target.sessionID)
              targets.push({
                name: mentionName,
                sessionID: target.sessionID,
                generation: target.generation ?? 0,
              })
            }
            return { targets, unresolved }
          }
          if (postId) {
            const existing = board.find((p: any) => p?.postId === postId)
            if (existing) {
              const existingMentions = Array.isArray(existing.mentions)
                ? existing.mentions.map((m: any) => String(m))
                : mentions
              const resolved = resolveMentions(existingMentions)
              return {
                ok: true as const,
                deduped: true,
                seq: Number(existing.seq),
                from,
                post: existing,
                mentions: existingMentions,
                targets: [] as Array<{ name: string; sessionID: string; generation: number }>,
                unresolved: resolved.unresolved,
              }
            }
          }
          const seq = Math.max(Number(state.lastSeq || 0), boardMaxOf(board)) + 1
          const ts = Date.now()
          const post: Record<string, any> = { seq, ts, from, text, mentions }
          if (postId) post.postId = postId
          board.push(post)
          await writeBoard(ctx, swarmId, board)
          state.lastSeq = seq
          state.lastPostAt = ts
          cursorOf(state, sender, boardMaxOf(board))
          const senderMember = memberBySession(state, sender)?.member
          if (senderMember) {
            senderMember.lastSeenAt = ts
            senderMember.lastPostSeq = seq
            delete senderMember.cursor
          }
          await writeState(ctx, swarmId, state)
          const resolved = resolveMentions(mentions)
          return {
            ok: true as const,
            deduped: false,
            seq,
            from,
            post,
            mentions,
            targets: resolved.targets,
            unresolved: resolved.unresolved,
          }
        })
        if (!committed.ok) return textResult(committed.error)
        const seq = committed.seq
        let mirrorError: string | null = null
        if (!committed.deduped) {
          try {
            await mirrorPost(ctx, swarmId, committed.post)
          } catch (e) {
            // The durable board is authoritative; a mirror failure is not fatal.
            mirrorError = msg(e)
          }
        }
        const woken: string[] = []
        const failed: string[] = []
        const effectiveWake = shouldWake && !committed.deduped
        if (effectiveWake) {
          const dispatched = await wakePostTargets(ctx, swarmId, committed.targets, seq, committed.from)
          woken.push(...dispatched.woken)
          failed.push(...dispatched.failed)
        }
        const result: Record<string, any> = {
          seq,
          woken,
          failed,
          mentions: committed.mentions,
          wake: effectiveWake,
          unresolved: committed.unresolved,
          mirrorError,
        }
        if (committed.deduped) result.deduped = true
        if (postId) result.postId = postId
        return textResult(JSON.stringify(result, null, 2))
      } catch (e) {
        return textResult(`swarm.post error: ${msg(e)}`)
      }
    },
  })

  editor.add({
    name: "kill",
    description: "Mark a swarm member killed and interrupt its session without removing it or its worktree.",
    input: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        name: { type: "string" },
      },
      required: ["swarmId", "name"],
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      await assertPermission(ctx, context, "swarm_kill")
      try {
        const swarmId = String(input.swarmId || "")
        const name = String(input.name || "")
        const caller = String(context?.sessionID || "")
        const outcome: any = await withQueue(swarmId, async () => {
          const state = await readState(ctx, swarmId)
          if (caller !== String(state.coordinatorSessionID || "")) {
            return {
              ok: false as const,
              error: `swarm.kill error: coordinator only; caller is not the coordinator of ${swarmId}.`,
            }
          }
          const member = state.members?.[name]
          if (!member) return { ok: false as const }
          member.killed = true
          member.status = "killed"
          delete member.cursor
          await writeState(ctx, swarmId, state)
          return { ok: true as const, sessionID: String(member.sessionID || "") }
        })
        if (!outcome.ok)
          return textResult(outcome.error ?? `swarm.kill error: member ${name} not found in ${swarmId}.`)
        let interrupted = true
        try {
          if (!outcome.sessionID) throw new Error("member has no session")
          await ctx.session.interrupt({ sessionID: outcome.sessionID, resume: false } as any)
        } catch {
          interrupted = false
        }
        return textResult(`Killed ${name} (${outcome.sessionID}); interrupted=${interrupted}.`)
      } catch (e) {
        return textResult(`swarm.kill error: ${msg(e)}`)
      }
    },
  })

  editor.add({
    name: "close",
    description: "Mark a swarm done so the watchdog stops nudging it. Does not remove sessions or files.",
    input: {
      type: "object",
      properties: { swarmId: { type: "string" } },
      required: ["swarmId"],
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      await assertPermission(ctx, context, "swarm_close")
      try {
        const swarmId = String(input.swarmId || "")
        const caller = String(context?.sessionID || "")
        const outcome: any = await withQueue(swarmId, async () => {
          const state = await readState(ctx, swarmId)
          if (caller !== String(state.coordinatorSessionID || "")) {
            return {
              ok: false as const,
              error: `swarm.close error: coordinator only; caller is not the coordinator of ${swarmId}.`,
            }
          }
          const board = await readBoard(ctx, swarmId)
          const boardMax = boardMaxOf(board)
          const unreadMembers: string[] = []
          for (const [memberName, memberValue] of Object.entries(state.members ?? {})) {
            const member = (memberValue ?? {}) as any
            const sid = String(member.sessionID || "")
            if (!sid) continue
            const unread = Math.max(0, boardMax - cursorOf(state, sid, boardMax))
            if (unread > 0) unreadMembers.push(`${memberName} (${unread} unread)`)
          }
          state.status = "done"
          state.lastNudgeAt = Date.now()
          for (const member of Object.values(state.members ?? {}) as any[]) {
            if (member && !member.killed && member.status !== "killed") member.status = "done"
          }
          await writeState(ctx, swarmId, state)
          return { ok: true as const, unreadMembers }
        })
        if (!outcome?.ok)
          return textResult(outcome?.error ?? `swarm.close error: could not close ${swarmId}.`)
        let reportLine = ""
        try {
          const snap = await writeExportSnapshot(ctx, swarmId)
          reportLine = snap.ok
            ? `Auto-export written to ${snap.path}`
            : `Auto-export failed: ${snap.error}`
        } catch (e) {
          reportLine = `Auto-export failed: ${msg(e)}`
        }
        const lines = [`Swarm ${swarmId} marked done.`]
        if (Array.isArray(outcome.unreadMembers) && outcome.unreadMembers.length) {
          lines.push(`Warning: members with unread posts: ${outcome.unreadMembers.join(", ")}.`)
        }
        lines.push(reportLine)
        return textResult(lines.join("\n"))
      } catch (e) {
        return textResult(`swarm.close error: ${msg(e)}`)
      }
    },
  })

  editor.add({
    name: "adopt",
    description: "Adopt a swarm by setting the caller session as its coordinator.",
    input: {
      type: "object",
      properties: { swarmId: { type: "string" }, takeover: { type: "boolean" } },
      required: ["swarmId"],
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      await assertPermission(ctx, context, "swarm_adopt")
      try {
        const swarmId = String(input.swarmId || "")
        const caller = String(context?.sessionID || "")
        if (!caller) return textResult("swarm.adopt error: caller sessionID is required")
        const summary: any = await withQueue(swarmId, async () => {
          const state = await readState(ctx, swarmId)
          if (
            state.coordinatorSessionID &&
            String(state.coordinatorSessionID) !== caller &&
            input.takeover !== true
          ) {
            return {
              error: `swarm.adopt error: swarm ${swarmId} already has a coordinator; pass takeover:true to take over.`,
            }
          }
          state.coordinatorSessionID = caller
          await writeState(ctx, swarmId, state)
          const board = await readBoard(ctx, swarmId)
          const boardMax = boardMaxOf(board)
          const lastSeq = Number(state.lastSeq || 0)
          return {
            id: state.id || swarmId,
            title: state.title || "",
            status: state.status || "",
            createdAt: state.createdAt || "",
            coordinatorSessionID: caller,
            members: Object.keys(state.members ?? {}),
            lastSeq,
            boardMax,
            seqMismatch: boardMax !== lastSeq,
            coordinatorCursor: cursorOf(state, caller, boardMax),
          }
        })
        if (summary?.error) return textResult(String(summary.error))
        return textResult(JSON.stringify(summary, null, 2))
      } catch (e) {
        return textResult(`swarm.adopt error: ${msg(e)}`)
      }
    },
  })

}
