/**
 * Write tools for opencode-swarm: create, rename, spawn, rebrief, post,
 * kill, close and adopt registrations.
 */

import { promises as fs } from "node:fs"
import { join } from "node:path"
import { workerBrief } from "../protocol.ts"
import { backfillDoneSeqs, boardMaxOf, buildMemberRecord, clearDoneSeq, config, copySwarmPosts, createDepthForCaller, cursorOf, ensureDoneSeqs, exportSnapshot, findUnlockable, initSwarm, isLiveMember, isRepeatDone, memberBySession, migrateLegacyBoard, mirrorPost, newId, newMemberIdForState, normalizeDependsOn, putPost, readBoard, readState, recordDonePost, redactSessionID, resolveMentionTargets, scanAll, senderName, splitModel, storageRemove, swarmDir, truncateTitle, unsatisfiedDeps, withQueue, writeState } from "../store.ts"
import { dispatchWake, formatWakeText, parseMentions } from "../wake.ts"
import { assertPermission, errFrom, errResult, errorCodeFor, msg, okResult, TOOL_OPTIONS } from "./shared.ts"

function rosterOf(state: any): string[] {
  return Object.keys(state?.members ?? {})
}

async function scanAllStates(ctx: any): Promise<any[]> {
  const out: any[] = []
  const entries = await scanAll(ctx, "swarm/")
  for (const entry of entries ?? []) {
    const key = typeof entry?.key === "string" ? entry.key : ""
    if (!key.endsWith("/state")) continue
    const parsedId = key.slice("swarm/".length, -"/state".length)
    let state: any =
      entry?.value && typeof entry.value === "object" && ("status" in entry.value || "members" in entry.value || "coordinatorSessionID" in entry.value)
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
    if (state && typeof state === "object") out.push(state)
  }
  return out
}

function cleanNameList(raw: any): string[] {
  if (!Array.isArray(raw)) return []
  return raw.map((d: any) => String(d).trim().replace(/^@/, "")).filter(Boolean)
}

const DEFAULT_GRACE_MS = 120000
const MAX_GRACE_MS = 3600000

function clampGraceMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_GRACE_MS
  return Math.min(MAX_GRACE_MS, Math.max(0, Math.floor(value)))
}

// Legacy board present (non-empty array on the legacy key): migrate it to
// per-post keys before committing new posts.
async function migrateLegacyIfPresent(ctx: any, swarmId: string, state?: any): Promise<void> {
  let legacyPresent = false
  try {
    const legacy = await ctx.storage.get(`swarm/${swarmId}/board`)
    legacyPresent = Array.isArray(legacy) && legacy.length > 0
  } catch {}
  if (legacyPresent) await migrateLegacyBoard(ctx, swarmId, state)
}

type WakeTarget = {
  name: string
  sessionID: string
  generation: number
  memberId?: string | null
  blocked?: boolean
  group?: string | null
}
type DispatchResult = {
  status: "woken" | "failed" | "skipped" | "coalesced" | "blocked"
  skipped: number
  coalesced: number
  skippedBlocked?: number
}

// ../wake.ts dispatchWake returns { delivered, coalesced?, suppressed?, status?, reason? }:
// status "woken" on delivery, "coalesced"/"suppressed" on coalesced paths,
// "failed" on send errors (also enqueued to the outbox), and reason "stale"
// when the target check rejects the wake. Stale rejection counts as skipped.
function parseDispatchResult(raw: any): DispatchResult {
  if (raw?.coalesced === true || raw?.suppressed === true || raw?.status === "coalesced" || raw?.status === "suppressed") {
    return { status: "coalesced", skipped: 0, coalesced: 1 }
  }
  if (raw?.reason === "blocked" || raw?.status === "blocked") {
    return { status: "blocked", skipped: 0, coalesced: 0, skippedBlocked: 1 }
  }
  if (raw?.status === "stale") {
    return { status: "skipped", skipped: 1, coalesced: 0 }
  }
  if (raw?.delivered === false) {
    return { status: "failed", skipped: 0, coalesced: 0 }
  }
  return { status: "woken", skipped: 0, coalesced: 0 }
}

export function registerWriteTools(ctx: any, editor: any): void {
  editor.add({
    name: "create",
    description: "Initialize a new swarm board and return its id. Optional name sets the title and slug. Depth: a primary caller found in no swarm creates depth 0; a live member of an existing swarm creates depth+1; depth above 1 is rejected.",
    input: {
      type: "object",
      properties: { name: { type: "string" } },
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      try {
        await assertPermission(ctx, context, "swarm_create")
      } catch (e) {
        return errResult("unauthorized", `swarm.create error: ${msg(e)}`)
      }
      try {
        const name = typeof input?.name === "string" ? truncateTitle(input.name) : ""
        const caller = String(context?.sessionID || "")
        const existingStates = await scanAllStates(ctx)
        const depth = createDepthForCaller(existingStates, caller)
        if (depth > 1) {
          return errResult(
            "unauthorized",
            `swarm.create error: depth cap exceeded; caller ${redactSessionID(caller)} would create a swarm at depth ${depth} (max 1).`,
          )
        }
        const id = await initSwarm(ctx, context?.sessionID, { nameHint: name, title: name, depth })
        return okResult({ swarmId: id, id, depth, stateDir: swarmDir(ctx, id) })
      } catch (e) {
        return errFrom(e, "swarm.create error: ")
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
      try {
        await assertPermission(ctx, context, "swarm_rename", [String(input?.swarmId || ""), String(input?.name || "")])
      } catch (e) {
        return errResult("unauthorized", `swarm.rename error: ${msg(e)}`)
      }
      try {
        const oldId = String(input.swarmId || "")
        const nameRaw = String(input.name || "")
        const callerSessionID = String(context?.sessionID || "")
        if (!nameRaw.trim()) return errResult("invalid_input", "swarm.rename error: name is required")
        const title = truncateTitle(nameRaw)
        const outcome = await withQueue(oldId, async () => {
          const state = await readState(ctx, oldId)
          if (callerSessionID !== String(state.coordinatorSessionID || "")) {
            return {
              ok: false as const,
              error: `swarm.rename error: coordinator only; caller is not the coordinator of ${oldId}.`,
            }
          }
          if (state.status === "closing") {
            return {
              ok: false as const,
              error: `swarm.rename error: swarm ${oldId} is closing; rename is not allowed while closing.`,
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
          const board = await readBoard(ctx, oldId, state)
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
          await copySwarmPosts(ctx, oldId, newIdValue)
          await storageRemove(ctx, `swarm/${oldId}/state`)
          await storageRemove(ctx, `swarm/${oldId}/board`)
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
        if (!outcome.ok) return errResult(errorCodeFor(outcome.error), outcome.error)
        return okResult({ oldId, swarmId: outcome.newId, newId: outcome.newId })
      } catch (e) {
        return errFrom(e, "swarm.rename error: ")
      }
    },
  })

  editor.add({
    name: "spawn",
    description: "Create a child session for a swarm member and post its briefing to the board. Optional dependsOn (member names) keeps the member blocked until each dep posts DONE; optional group enables @group addressing.",
    input: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        name: { type: "string" },
        agent: { type: "string" },
        model: {},
        brief: { type: "string" },
        dependsOn: { type: "array", items: { type: "string" } },
        group: { type: "string" },
      },
      required: ["swarmId", "name"],
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      try {
        await assertPermission(ctx, context, "swarm_spawn", [String(input?.swarmId || ""), String(input?.name || "")])
      } catch (e) {
        return errResult("unauthorized", `swarm.spawn error: ${msg(e)}`)
      }
      try {
        const swarmId = String(input.swarmId || "")
        const name = String(input.name || "").trim()
        if (!name) return errResult("invalid_input", "swarm.spawn error: name is required")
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
          return errResult(
            "invalid_input",
            `swarm.spawn error: agent "${agent}" is not allowed; use swarm-worker, swarm-verifier, or swarm-monitor.`,
          )
        }
        const requestedModel = input.model ?? null
        const callerSessionID = String(context?.sessionID || "")
        const groupValue =
          typeof input.group === "string" && input.group.trim()
            ? input.group.trim().replace(/^@/, "")
            : null
        let validatedDependsOn: string[] = cleanNameList(input.dependsOn)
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
              error:
                state.status === "closing"
                  ? `swarm.spawn error: Swarm ${swarmId} is closing; cannot spawn while closing.`
                  : `swarm.spawn error: Swarm ${swarmId} is ${state.status}; cannot spawn.`,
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
          const validation: any = normalizeDependsOn(state.members ?? {}, name, input.dependsOn)
          const depError: string | null =
            typeof validation === "string"
              ? validation
              : validation && validation.ok === false
                ? String(validation.error || "invalid dependsOn")
                : null
          if (depError) {
            return {
              ok: false as const,
              code: "invalid_input" as const,
              error: `swarm.spawn error: ${depError}`,
            }
          }
          validatedDependsOn =
            validation && validation.ok === true && Array.isArray(validation.dependsOn)
              ? cleanNameList(validation.dependsOn)
              : cleanNameList(input.dependsOn)
          const generation = existing ? Number(existing.generation || 0) + 1 : 1
          const previousGeneration = existing ? Number(existing.generation || 0) || 0 : 0
          state.members = state.members ?? {}
          const pendingSince = Date.now()
          const memberId = newMemberIdForState(state)
          const record: any = buildMemberRecord({
            memberId,
            group: groupValue,
            dependsOn: validatedDependsOn,
            sessionID: "",
            owner: callerSessionID,
            agent,
            requestedAgent,
            model: requestedModel,
            requestedModel,
            brief,
            pendingBrief: brief,
            status: "pending",
            generation,
            killed: false,
            pendingSince,
            lastSeenAt: pendingSince,
            lastPostSeq: 0,
            modelApplied: false,
            modelError: "",
          })
          record.memberId = record.memberId || memberId
          record.group = groupValue
          record.dependsOn = validatedDependsOn
          record.pendingBrief = String(record.pendingBrief ?? brief)
          record.status = "pending"
          state.members[name] = record
          await writeState(ctx, swarmId, state)
          return {
            ok: true as const,
            generation,
            previousGeneration,
            parentID: state.coordinatorSessionID || callerSessionID,
            memberId: record.memberId,
            group: groupValue,
            dependsOn: [...validatedDependsOn],
          }
        })
        if (!reserve.ok)
          return errResult((reserve as any).code || errorCodeFor(reserve.error), reserve.error)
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
          createArgs.parentID = reserve.parentID
          const created = (await ctx.session.create(createArgs as any)) as any
          sessionID = String(created?.id ?? created?.sessionID ?? "")
        } catch (e) {
          await markFailed(msg(e))
          return errFrom(e, "swarm.spawn error: ")
        }
        if (!sessionID) {
          await markFailed("session creation returned no id")
          return errResult("invalid_input", "swarm.spawn error: session creation returned no id")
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
            else if (state.status === "closing") reason = `Swarm ${swarmId} is closing; cannot spawn ${name} while closing.`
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
          member.agent = agent
          member.requestedAgent = requestedAgent
          member.model = requestedModel
          member.requestedModel = requestedModel
          member.brief = brief
          member.pendingBrief = String(member.pendingBrief ?? brief)
          member.group = groupValue
          member.dependsOn = [...validatedDependsOn]
          member.memberId = member.memberId || (reserve as any).memberId || null
          member.modelApplied = modelApplied
          member.modelError = modelError
          member.killed = false
          member.lastSeenAt = Date.now()
          member.lastPostSeq = 0
          delete member.cursor
          delete member.error
          // Generation replaced a failed record: the old generation DONE
          // must not satisfy deps or dedupe the new generation first DONE.
          // Clear before ensureDoneSeqs below so a board backfill cannot
          // resurrect the previous generation entry.
          if (Number(reserve.generation || 0) !== Number((reserve as any).previousGeneration || 0)) {
            clearDoneSeq(state, name)
          }
          let blocked = false
          let unsatisfied: string[] = []
          if (member.dependsOn.length > 0) {
            await ensureDoneSeqs(ctx, swarmId, state)
            unsatisfied = unsatisfiedDeps(state, undefined, name) || []
            blocked = unsatisfied.length > 0
          }
          member.status = blocked ? "blocked" : "running"
          state.cursors = state.cursors ?? {}
          state.cursors[sessionID] = 0
          await writeState(ctx, swarmId, state)
          return {
            ok: true as const,
            roster: rosterOf(state),
            generation: reserve.generation,
            blocked,
            memberId: member.memberId || null,
            group: member.group ?? null,
            dependsOn: [...member.dependsOn],
            unsatisfiedDeps: unsatisfied,
          }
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
          return errResult(errorCodeFor(finalize.reason), `${prefix}${finalize.reason}`)
        }
        // Brief delivery after finalize, in its own try/catch. A delivery
        // failure does not unregister the member.
        let briefDelivered = true
        let briefError = ""
        let briefDispatch: DispatchResult = { status: "failed", skipped: 0, coalesced: 0 }
        const spawnBlocked = !!finalize.blocked
        if (spawnBlocked) {
          briefDelivered = false
          briefDispatch = { status: "blocked", skipped: 0, coalesced: 0, skippedBlocked: 1 }
        } else {
          try {
            const raw = await dispatchWake(ctx, {
              swarmId,
              targetName: name,
              sessionID,
              generation: finalize.generation,
              kind: "brief",
              text: `${workerBrief(swarmId, name, brief, finalize.roster)} wakeId:${swarmId}/brief/${name}/${finalize.generation}`,
            })
            briefDispatch = parseDispatchResult(raw)
          } catch {}
        }
        if (briefDispatch.status === "failed") {
          briefDelivered = false
          briefError = "brief wake dispatch failed"
        } else if (briefDispatch.status === "blocked") {
          briefDelivered = false
          briefError = "blocked"
        }
        const detail: Record<string, any> = {
          name,
          sessionID,
          agent,
          briefDelivered,
          modelApplied,
          modelError,
          generation: finalize.generation,
          memberId: finalize.memberId ?? null,
          blocked: spawnBlocked || briefDispatch.status === "blocked",
          group: finalize.group ?? groupValue,
          dependsOn: finalize.dependsOn ?? [...validatedDependsOn],
        }
        if (briefError) detail.briefError = briefError
        if (detail.blocked) {
          detail.detail = "blocked"
          detail.reason = "blocked"
        }
        return okResult(detail)
      } catch (e) {
        return errFrom(e, "swarm.spawn error: ")
      }
    },
  })

  editor.add({
    name: "rebrief",
    description: "Re-wake a swarm member with its stored brief and the current roster. Delivery always steers.",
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
      try {
        await assertPermission(ctx, context, "swarm_rebrief", [String(input?.swarmId || ""), String(input?.name || "")])
      } catch (e) {
        return errResult("unauthorized", `swarm.rebrief error: ${msg(e)}`)
      }
      try {
        const swarmId = String(input.swarmId || "")
        const name = String(input.name || "").trim()
        if (!name) return errResult("invalid_input", "swarm.rebrief error: name is required")
        const state = await readState(ctx, swarmId)
        const member = state.members?.[name]
        if (!member) return errResult("not_found", `swarm.rebrief error: member ${name} not found in ${swarmId}.`)
        if (state.status === "closing") {
          return errResult("not_open", `swarm.rebrief error: swarm ${swarmId} is closing; rebrief is not allowed while closing.`)
        }
        const sessionID = String(member.sessionID || "")
        const unavailable =
          !sessionID ||
          !!member.killed ||
          member.status === "killed" ||
          member.status === "failed" ||
          member.status === "pending" ||
          member.status === "done"
        if (unavailable) {
          return okResult({ swarmId, name, sessionID, briefDelivered: false })
        }
        if (member.status === "blocked") {
          return okResult({
            swarmId,
            name,
            sessionID,
            briefDelivered: false,
            detail: "blocked",
            reason: "blocked",
            blocked: true,
          })
        }
        let briefDelivered = true
        let briefError = ""
        let briefDispatch: DispatchResult = { status: "failed", skipped: 0, coalesced: 0 }
        try {
          const raw = await dispatchWake(ctx, {
            swarmId,
            targetName: name,
            sessionID,
            generation: Number(member.generation || 0) || 0,
            kind: "brief",
            text: `${workerBrief(swarmId, name, String(member.brief || "").slice(0, 20000), rosterOf(state))} wakeId:${swarmId}/brief/${name}/${Number(member.generation || 0) || 0}`,
          })
          briefDispatch = parseDispatchResult(raw)
        } catch {}
        if (briefDispatch.status === "failed") {
          briefDelivered = false
          briefError = "brief wake dispatch failed"
        } else if (briefDispatch.status === "blocked") {
          briefDelivered = false
          briefError = "blocked"
        }
        const detail: Record<string, any> = { swarmId, name, sessionID, briefDelivered }
        if (briefError) detail.briefError = briefError
        if (briefDispatch.status === "blocked") {
          detail.detail = "blocked"
          detail.reason = "blocked"
          detail.blocked = true
        }
        return okResult(detail)
      } catch (e) {
        return errFrom(e, "swarm.rebrief error: ")
      }
    },
  })

  editor.add({
    name: "post",
    description: "Post to the swarm board. Mentions are the wake switch: mentioned targets are woken (always steered); a post with no mentions wakes nobody. Optional postId dedupes retries. A repeat DONE post from the same member in the same generation appends quietly with dedupedDone:true and wakes nobody. Posts are accepted while the swarm is closing (wakes then go only to the coordinator) and rejected once done.",
    input: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        text: { type: "string" },
        mentions: { type: "array", items: { type: "string" } },
        postId: { type: "string" },
      },
      required: ["swarmId", "text"],
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      try {
        await assertPermission(ctx, context, "swarm_post", [String(input?.swarmId || "")])
      } catch (e) {
        return errResult("unauthorized", `swarm.post error: ${msg(e)}`)
      }
      try {
        const swarmId = String(input.swarmId || "")
        const sender = String(context?.sessionID || "")
        const text = String(input.text ?? "")
        const postId = typeof input.postId === "string" && input.postId ? input.postId : ""
        // Commit inside the queue; mirror and wake dispatch happen after.
        const committed = await withQueue(swarmId, async () => {
          const state = await readState(ctx, swarmId)
          const closing = state.status === "closing"
          if (state.status !== "open" && !closing) {
            return {
              ok: false as const,
              code: "not_open" as const,
              error: `swarm.post error: swarm ${swarmId} is ${state.status}; cannot post to a non-open swarm.`,
            }
          }
          const from = senderName(state, sender)
          if (!from) {
            return {
              ok: false as const,
              code: "unauthorized" as const,
              error: `swarm.post error: ${redactSessionID(sender)} is not the coordinator or a member of ${swarmId}.`,
            }
          }
          if (text.length > 20000) {
            return {
              ok: false as const,
              code: "invalid_input" as const,
              error: `swarm.post error: text exceeds 20000 characters (${text.length}); post rejected.`,
            }
          }
          const mentions = parseMentions(text, input.mentions)
          await migrateLegacyIfPresent(ctx, swarmId, state)
          const board = await readBoard(ctx, swarmId, state)
          // Single store call resolves all tokens (union, deduped by
          // session; sender-only matches stay resolved, not unresolved).
          const resolveMentions = (list: string[]) => {
            const resolved: any = resolveMentionTargets(state, sender, list)
            const targets: WakeTarget[] = []
            let skippedBlocked = 0
            for (const target of resolved.targets ?? []) {
              const sid = String(target?.sessionID || "")
              if (!sid || sid === sender) continue
              const entry: WakeTarget = {
                name: String(target.name || ""),
                sessionID: sid,
                generation: Number(target.generation || 0) || 0,
                memberId: target.memberId ?? null,
                blocked: !!target.blocked,
                group: target.group ?? null,
              }
              if (entry.blocked) skippedBlocked += 1
              else targets.push(entry)
            }
            const unresolved = (resolved.unresolved ?? []).map((t: any) => String(t).replace(/^@/, ""))
            return { targets, unresolved, skippedBlocked }
          }
          if (postId) {
            if (!state.postIds || typeof state.postIds !== "object") state.postIds = {}
            const hit = state.postIds[postId]
            const hitSeq = typeof hit === "number" ? hit : Number((hit as any)?.seq)
            if (Number.isFinite(hitSeq) && hitSeq > 0) {
              const existingPost =
                board.find((p: any) => Number(p?.seq) === hitSeq) ??
                ({ seq: hitSeq, ts: 0, from, text, mentions, postId } as Record<string, any>)
              const existingMentions = Array.isArray(existingPost.mentions)
                ? existingPost.mentions.map((m: any) => String(m))
                : mentions
              const resolvedExisting = resolveMentions(existingMentions)
              return {
                ok: true as const,
                deduped: true,
                seq: hitSeq,
                from,
                post: existingPost,
                mentions: existingMentions,
                targets: [] as WakeTarget[],
                unresolved: resolvedExisting.unresolved,
                skippedBlocked: resolvedExisting.skippedBlocked,
                unlocks: [] as any[],
                closing,
              }
            }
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
                targets: [] as WakeTarget[],
                unresolved: resolved.unresolved,
                skippedBlocked: resolved.skippedBlocked,
                unlocks: [] as any[],
                closing,
              }
            }
          }
          backfillDoneSeqs(state, board)
          const senderMemberPre = memberBySession(state, sender)?.member
          const repeatDone = isRepeatDone(state, !!senderMemberPre, from, text)
          const seq = Math.max(Number(state.lastSeq || 0), boardMaxOf(board)) + 1
          const ts = Date.now()
          const post: Record<string, any> = { seq, ts, from, text, mentions }
          if (postId) post.postId = postId
          await putPost(ctx, swarmId, post)
          recordDonePost(state, post)
          state.lastSeq = seq
          state.lastPostAt = ts
          cursorOf(state, sender, seq)
          const senderMember = memberBySession(state, sender)?.member
          if (senderMember) {
            senderMember.lastSeenAt = ts
            senderMember.lastPostSeq = seq
            delete senderMember.cursor
          }
          if (postId) {
            if (!state.postIds || typeof state.postIds !== "object") state.postIds = {}
            state.postIds[postId] = seq
            const postIdKeys = Object.keys(state.postIds)
            for (let i = 0; i < postIdKeys.length - 512; i++) delete state.postIds[postIdKeys[i]]
          }
          const resolved = resolveMentions(mentions)
          const coordinatorSessionID = String(state.coordinatorSessionID || "")
          const targets = repeatDone
            ? []
            : closing
              ? resolved.targets.filter((t) => !!coordinatorSessionID && t.sessionID === coordinatorSessionID)
              : resolved.targets
          const unlocks: Array<{
            name: string
            sessionID: string
            generation: number
            memberId: string | null
            pendingBrief: string
            summaryLines: string[]
          }> = []
          for (const unlockable of (repeatDone ? [] : findUnlockable(state)) as any[]) {
            const unlockName = String(unlockable?.name || "")
            const unlockMember = unlockName ? state.members?.[unlockName] : undefined
            if (!unlockMember || unlockMember.status !== "blocked") continue
            unlockMember.status = "running"
            unlocks.push({
              name: unlockName,
              sessionID: String(unlockable.sessionID || unlockMember.sessionID || ""),
              generation: Number(unlockable.generation ?? unlockMember.generation ?? 0) || 0,
              memberId: unlockable.memberId ?? unlockMember.memberId ?? null,
              pendingBrief: String(
                unlockable.pendingBrief ?? unlockMember.pendingBrief ?? unlockMember.brief ?? "",
              ),
              summaryLines: Array.isArray(unlockable.summaryLines)
                ? unlockable.summaryLines.map((s: any) => String(s))
                : [],
            })
          }
          await writeState(ctx, swarmId, state)
          return {
            ok: true as const,
            deduped: false,
            dedupedDone: repeatDone,
            seq,
            from,
            post,
            mentions,
            targets,
            unresolved: resolved.unresolved,
            skippedBlocked: resolved.skippedBlocked,
            unlocks,
            closing,
          }
        })
        if (!committed.ok) return errResult((committed as any).code || errorCodeFor(committed.error), committed.error)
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
        let skipped = 0
        let coalesced = 0
        let skippedBlocked = Number((committed as any).skippedBlocked || 0) || 0
        const effectiveWake = !committed.deduped && !(committed as any).dedupedDone
        if (effectiveWake && committed.targets.length > 0) {
          const snapshotState = await readState(ctx, swarmId).catch(() => undefined)
          const outcomes = await Promise.all(
            committed.targets.map(async (target): Promise<DispatchResult> => {
              try {
                const raw = await dispatchWake(ctx, {
                  swarmId,
                  targetName: target.name,
                  sessionID: target.sessionID,
                  generation: target.generation ?? 0,
                  kind: "post",
                  text: formatWakeText(committed.post, target.name, swarmId, target.generation ?? 0),
                  seq,
                  post: committed.post,
                  snapshotState,
                })
                return parseDispatchResult(raw)
              } catch {
                return { status: "failed", skipped: 0, coalesced: 0 }
              }
            }),
          )
          committed.targets.forEach((target, i) => {
            const outcome = outcomes[i]
            if (outcome.skipped > 0) skipped += outcome.skipped
            else if (outcome.status === "skipped") skipped += 1
            if (outcome.coalesced > 0) coalesced += outcome.coalesced
            else if (outcome.status === "coalesced") coalesced += 1
            if ((outcome.skippedBlocked || 0) > 0) skippedBlocked += Number(outcome.skippedBlocked)
            else if (outcome.status === "blocked") skippedBlocked += 1
            if (outcome.status === "failed") failed.push(target.name)
            else if (outcome.status !== "skipped" && outcome.status !== "coalesced" && outcome.status !== "blocked")
              woken.push(target.name)
          })
        }
        const unlocked: string[] = []
        if (effectiveWake && Array.isArray((committed as any).unlocks)) {
          for (const unlock of (committed as any).unlocks as any[]) {
            unlocked.push(String(unlock.name))
            try {
              const summaryLines: string[] = Array.isArray(unlock.summaryLines)
                ? unlock.summaryLines.map((s: any) => String(s))
                : []
              await dispatchWake(ctx, {
                swarmId,
                targetName: String(unlock.name),
                sessionID: String(unlock.sessionID || ""),
                generation: Number(unlock.generation || 0) || 0,
                kind: "brief",
                text: `${unlock.pendingBrief}\n\nDependencies complete:\n${summaryLines.join("\n")}`,
              })
            } catch {}
          }
        }
        const result: Record<string, any> = {
          seq,
          woken,
          failed,
          mentions: committed.mentions,
          unresolved: committed.unresolved,
          mirrorError,
          skipped,
          coalesced,
          skippedBlocked,
          unlocked,
        }
        if (committed.deduped) result.deduped = true
        if ((committed as any).dedupedDone) result.dedupedDone = true
        if (postId) result.postId = postId
        return okResult(result)
      } catch (e) {
        return errFrom(e, "swarm.post error: ")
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
      try {
        await assertPermission(ctx, context, "swarm_kill", [String(input?.swarmId || ""), String(input?.name || "")])
      } catch (e) {
        return errResult("unauthorized", `swarm.kill error: ${msg(e)}`)
      }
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
          return outcome.error
            ? errResult(errorCodeFor(outcome.error), outcome.error)
            : errResult("not_found", `swarm.kill error: member ${name} not found in ${swarmId}.`)
        let interrupted = true
        try {
          if (!outcome.sessionID) throw new Error("member has no session")
          await ctx.session.interrupt({ sessionID: outcome.sessionID, resume: false } as any)
        } catch {
          interrupted = false
        }
        return okResult({ swarmId, name, sessionID: outcome.sessionID, killed: true, interrupted })
      } catch (e) {
        return errFrom(e, "swarm.kill error: ")
      }
    },
  })

  editor.add({
    name: "close",
    description: "Begin closing a swarm: members get a grace period to post final reports (default graceMs 120000), then the watchdog finalizes it done. Pass graceMs 0 to finish immediately. Does not remove sessions or files.",
    input: {
      type: "object",
      properties: { swarmId: { type: "string" }, graceMs: { type: "number" } },
      required: ["swarmId"],
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      try {
        await assertPermission(ctx, context, "swarm_close", [String(input?.swarmId || "")])
      } catch (e) {
        return errResult("unauthorized", `swarm.close error: ${msg(e)}`)
      }
      try {
        const swarmId = String(input.swarmId || "")
        const caller = String(context?.sessionID || "")
        const graceMs = clampGraceMs(input.graceMs)
        const outcome: any = await withQueue(swarmId, async () => {
          const state = await readState(ctx, swarmId)
          if (caller !== String(state.coordinatorSessionID || "")) {
            return {
              ok: false as const,
              error: `swarm.close error: coordinator only; caller is not the coordinator of ${swarmId}.`,
            }
          }
          if (state.status === "closing") {
            const until = Number(state.graceUntil || 0)
            return {
              ok: false as const,
              error: `swarm.close error: swarm ${swarmId} is already closing${
                until > 0 ? ` until ${new Date(until).toISOString()}` : ""
              }.`,
            }
          }
          if (state.status === "done") {
            return {
              ok: false as const,
              error: `swarm.close error: swarm ${swarmId} is already done; use swarm_reopen to reopen it.`,
            }
          }
          await migrateLegacyIfPresent(ctx, swarmId, state)
          const board = await readBoard(ctx, swarmId, state)
          const boardMax = boardMaxOf(board)
          const unreadMembers: string[] = []
          for (const [memberName, memberValue] of Object.entries(state.members ?? {})) {
            const member = (memberValue ?? {}) as any
            const sid = String(member.sessionID || "")
            if (!sid) continue
            const unread = Math.max(0, boardMax - cursorOf(state, sid, boardMax))
            if (unread > 0) unreadMembers.push(`${memberName} (${unread} unread)`)
          }
          const now = Date.now()
          if (graceMs === 0) {
            state.closedAt = now
            state.status = "done"
            delete state.graceUntil
            state.lastNudgeAt = now
            for (const member of Object.values(state.members ?? {}) as any[]) {
              if (member && !member.killed && member.status !== "killed") member.status = "done"
            }
            await writeState(ctx, swarmId, state)
            return { ok: true as const, status: "done" as const, graceMs, unreadMembers, targets: [] as WakeTarget[] }
          }
          // Pre-flip phase: capture live member targets and the unread
          // warning, but do not flip status yet. ../wake.ts dispatchWake
          // rejects member wakes while closing, so closing notices are
          // dispatched after this queue and only then is the flip queued.
          const targets: WakeTarget[] = []
          for (const [memberName, memberValue] of Object.entries(state.members ?? {})) {
            const member = (memberValue ?? {}) as any
            if (!isLiveMember(member)) continue
            targets.push({
              name: memberName,
              sessionID: String(member.sessionID || ""),
              generation: Number(member.generation || 0) || 0,
            })
          }
          await writeState(ctx, swarmId, state)
          return { ok: true as const, status: "preflip" as const, graceMs, unreadMembers, targets }
        })
        if (!outcome?.ok)
          return outcome?.error
            ? errResult(errorCodeFor(outcome.error), outcome.error)
            : errResult("invalid_input", `swarm.close error: could not close ${swarmId}.`)
        if (outcome.status === "preflip") {
          const graceSecs = Math.ceil(Number(outcome.graceMs || 0) / 1000)
          const closingText = `Swarm is closing. Post any final report now; grace ends in ${graceSecs}s.`
          for (const target of outcome.targets as WakeTarget[]) {
            try {
              await dispatchWake(ctx, {
                swarmId,
                targetName: target.name,
                sessionID: target.sessionID,
                generation: target.generation ?? 0,
                kind: "closing",
                text: closingText,
              })
            } catch {}
          }
          const flipped: any = await withQueue(swarmId, async () => {
            const state = await readState(ctx, swarmId)
            if (caller !== String(state.coordinatorSessionID || "")) {
              return {
                ok: false as const,
                error: `swarm.close error: coordinator only; caller is not the coordinator of ${swarmId}.`,
              }
            }
            if (state.status === "closing") {
              const until = Number(state.graceUntil || 0)
              return {
                ok: false as const,
                error: `swarm.close error: swarm ${swarmId} is already closing${
                  until > 0 ? ` until ${new Date(until).toISOString()}` : ""
                }.`,
              }
            }
            if (state.status === "done") {
              return {
                ok: false as const,
                error: `swarm.close error: swarm ${swarmId} is already done; use swarm_reopen to reopen it.`,
              }
            }
            const now = Date.now()
            state.status = "closing"
            state.closedAt = now
            state.graceUntil = now + graceMs
            await writeState(ctx, swarmId, state)
            return { ok: true as const, graceUntil: state.graceUntil }
          })
          if (!flipped?.ok)
            return flipped?.error
              ? errResult(errorCodeFor(flipped.error), flipped.error)
              : errResult("invalid_input", `swarm.close error: could not close ${swarmId}.`)
          return okResult({
            swarmId,
            status: "closing",
            graceMs: outcome.graceMs,
            graceUntil: new Date(Number(flipped.graceUntil)).toISOString(),
            unreadMembers: Array.isArray(outcome.unreadMembers) ? outcome.unreadMembers : [],
          })
        }
        let reportLine = ""
        try {
          const snap = await exportSnapshot(ctx, swarmId)
          reportLine = `Auto-export written to ${snap.path}`
        } catch (e) {
          reportLine = `Auto-export failed: ${msg(e)}`
        }
        return okResult({
          swarmId,
          status: "done",
          graceMs: outcome.graceMs,
          unreadMembers: Array.isArray(outcome.unreadMembers) ? outcome.unreadMembers : [],
          report: reportLine,
        })
      } catch (e) {
        return errFrom(e, "swarm.close error: ")
      }
    },
  })

  editor.add({
    name: "reopen",
    description: "Reopen a closing or done swarm: back to open, grace cleared, done members revive to running. Coordinator only.",
    input: {
      type: "object",
      properties: { swarmId: { type: "string" } },
      required: ["swarmId"],
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      try {
        await assertPermission(ctx, context, "swarm_reopen", [String(input?.swarmId || "")])
      } catch (e) {
        return errResult("unauthorized", `swarm.reopen error: ${msg(e)}`)
      }
      try {
        const swarmId = String(input.swarmId || "")
        const caller = String(context?.sessionID || "")
        const outcome: any = await withQueue(swarmId, async () => {
          const state = await readState(ctx, swarmId)
          if (caller !== String(state.coordinatorSessionID || "")) {
            return {
              ok: false as const,
              error: `swarm.reopen error: coordinator only; caller is not the coordinator of ${swarmId}.`,
            }
          }
          if (state.status !== "closing" && state.status !== "done") {
            return {
              ok: false as const,
              error: `swarm.reopen error: swarm ${swarmId} is ${state.status}; only a closing or done swarm can be reopened.`,
            }
          }
          const revivedMembers: string[] = []
          for (const [memberName, memberValue] of Object.entries(state.members ?? {})) {
            const member = (memberValue ?? {}) as any
            if (member && !member.killed && member.status === "done") {
              member.status = "running"
              revivedMembers.push(memberName)
            }
          }
          state.status = "open"
          delete state.graceUntil
          await writeState(ctx, swarmId, state)
          return {
            ok: true as const,
            status: "open" as const,
            revivedMembers,
            members: rosterOf(state),
          }
        })
        if (!outcome?.ok)
          return outcome?.error
            ? errResult(errorCodeFor(outcome.error), outcome.error)
            : errResult("invalid_input", `swarm.reopen error: could not reopen ${swarmId}.`)
        return okResult({
          swarmId,
          status: outcome.status,
          graceUntil: null,
          revivedMembers: outcome.revivedMembers,
          members: outcome.members,
        })
      } catch (e) {
        return errFrom(e, "swarm.reopen error: ")
      }
    },
  })

  editor.add({
    name: "adopt",
    description: "Adopt a swarm by setting the caller session as its coordinator.",
    input: {
      type: "object",
      properties: { swarmId: { type: "string" } },
      required: ["swarmId"],
      additionalProperties: false,
    },
    options: TOOL_OPTIONS,
    async execute(input: any, context: any) {
      try {
        await assertPermission(ctx, context, "swarm_adopt", [String(input?.swarmId || "")])
      } catch (e) {
        return errResult("unauthorized", `swarm.adopt error: ${msg(e)}`)
      }
      try {
        const swarmId = String(input.swarmId || "")
        const caller = String(context?.sessionID || "")
        if (!caller) return errResult("invalid_input", "swarm.adopt error: caller sessionID is required")
        const summary: any = await withQueue(swarmId, async () => {
          const state = await readState(ctx, swarmId)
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
        if (summary?.error) return errResult(errorCodeFor(String(summary.error)), String(summary.error))
        return okResult(summary)
      } catch (e) {
        return errFrom(e, "swarm.adopt error: ")
      }
    },
  })

}
