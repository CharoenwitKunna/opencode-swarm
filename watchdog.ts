/**
 * Watchdog for opencode-swarm: periodic stall sweep, pending-wake outbox
 * retry, closing-swarm finalize, and pending timeouts.
 */

import * as store from "./store.ts"
import { config, isLiveMember, readState, timeMsOf, withQueue, writeState } from "./store.ts"
import { dispatchWake } from "./wake.ts"

const WATCHDOG_MS = 15000
const WAKE_MAX_ATTEMPTS = 5
let sweepInFlight = false

function pendingEntryMatches(entry: any, snapshot: any): boolean {
  if (!entry || !snapshot) return false
  if (snapshot.wakeId && entry.wakeId) return entry.wakeId === snapshot.wakeId
  return (
    entry.sessionID === snapshot.sessionID &&
    Number(entry.seq || 0) === Number(snapshot.seq || 0) &&
    String(entry.kind || "") === String(snapshot.kind || "")
  )
}

// Retry every pending wake once per sweep. Dispatch happens outside the
// queue (dispatchWake takes the queue itself for its writes); only the
// entry update runs inside withQueue. Delivered or coalesced entries are
// removed. Failures increment attempts; at WAKE_MAX_ATTEMPTS the entry is
// dropped and state.wakeFailures is incremented.
async function processPendingWakes(ctx: any, id: string): Promise<void> {
  let snapshot: any[] = []
  try {
    snapshot = await withQueue(id, async () => {
      const fresh = await readState(ctx, id)
      if (!fresh || (fresh.status !== "open" && fresh.status !== "closing")) return [] as any[]
      return Array.isArray(fresh.pendingWakes)
        ? fresh.pendingWakes.map((entry: any) => ({ ...(entry || {}) }))
        : []
    })
  } catch {
    return
  }
  for (const entry of snapshot || []) {
    let result: any = undefined
    try {
      result = await dispatchWake(ctx, {
        swarmId: id,
        targetName: String(entry.targetName || ""),
        sessionID: String(entry.sessionID || ""),
        generation: entry.generation,
        seq: Number(entry.seq || 0) || 0,
        kind: String(entry.kind || "post"),
        text: String(entry.text || ""),
        wakeId: entry.wakeId ? String(entry.wakeId) : undefined,
        enqueueOnFailure: false,
      })
    } catch {
      result = { delivered: false }
    }
    const delivered = !!result?.delivered
    await withQueue(id, async () => {
      const fresh = await readState(ctx, id)
      if (!fresh || !Array.isArray(fresh.pendingWakes)) return
      const index = fresh.pendingWakes.findIndex((e: any) => pendingEntryMatches(e, entry))
      if (index < 0) return
      if (delivered) {
        fresh.pendingWakes.splice(index, 1)
      } else {
        const current = fresh.pendingWakes[index]
        current.attempts = (Number(current.attempts || 0) || 0) + 1
        current.lastAttemptAt = Date.now()
        if (current.attempts >= WAKE_MAX_ATTEMPTS) {
          fresh.pendingWakes.splice(index, 1)
          fresh.wakeFailures = (Number(fresh.wakeFailures || 0) || 0) + 1
        }
      }
      await writeState(ctx, id, fresh)
    }).catch(() => {})
  }
}

// Closing finalize. store.finalizeClose and store.exportSnapshot are looked
// up by their spec names at call time (with writeExportSnapshot as the
// fallback export name) so this file does not depend on import-time binding
// while the store side lands. finalizeClose runs inside withQueue; the
// snapshot export is best-effort and runs after the queue releases.
async function finalizeClosing(ctx: any, id: string): Promise<boolean> {
  let finalized = false
  try {
    finalized = await withQueue(id, async () => {
      const fresh = await readState(ctx, id)
      if (!fresh || fresh.status !== "closing") return false
      const finalizeClose = (store as any).finalizeClose
      if (typeof finalizeClose !== "function") return false
      const result = await finalizeClose(ctx, id, fresh)
      if (result === true || result?.finalized === true || result?.ok === true) return true
      try {
        const after = await readState(ctx, id)
        return !!after && after.status !== "closing"
      } catch {
        return false
      }
    })
  } catch {
    finalized = false
  }
  if (finalized) {
    try {
      const exportSnapshot = (store as any).exportSnapshot ?? (store as any).writeExportSnapshot
      if (typeof exportSnapshot === "function") await exportSnapshot(ctx, id)
    } catch {}
  }
  return finalized
}

export async function sweep(ctx: any, stallMs: number): Promise<void> {
  if (sweepInFlight) return
  sweepInFlight = true
  try {
    const ids: string[] = []
    const seenIds = new Set<string>()
    let after: any = undefined
    let guard = 0
    while (guard++ < 1000) {
      let result: any
      try {
        const args: Record<string, any> = { prefix: "swarm/", limit: 100 }
        if (after !== undefined) args.after = after
        result = await ctx.storage.scan(args)
      } catch {
        break
      }
      const entries: any[] = Array.isArray(result) ? result : (result?.entries ?? result?.items ?? [])
      for (const entry of entries) {
        const key = typeof entry?.key === "string" ? entry.key : ""
        if (!key.endsWith("/state")) continue
        const id = key.slice("swarm/".length, -"/state".length)
        if (!seenIds.has(id)) {
          seenIds.add(id)
          ids.push(id)
        }
      }
      let next: any = result?.next ?? result?.cursor ?? result?.nextCursor ?? result?.after
      if (next && typeof next === "object") next = next.after ?? next.cursor ?? next.next ?? undefined
      if (!next || next === after) break
      after = next
    }
    for (const id of ids) {
      // Detect pending timeouts and any stall target inside the per-swarm
      // queue. Stamp lastNudgeAt only after a successful wake below.
      const outcome: any = await withQueue(id, async () => {
        const fresh = await readState(ctx, id)
        if (fresh?.status !== "open") return undefined
        const tsNow = Date.now()
        const toInterrupt: string[] = []
        let mutated = false
        for (const member of Object.values(fresh.members ?? {}) as any[]) {
          if (!member || member.status !== "pending") continue
          const since = Number(member.pendingSince || 0) || timeMsOf(member.lastSeenAt)
          if (since && tsNow - since > 120000) {
            member.status = "failed"
            member.error = "pending timeout: pending for over 120s"
            if (member.sessionID) toInterrupt.push(String(member.sessionID))
            mutated = true
          }
        }
        const anchor =
          Number(fresh.lastPostAt) > 0 ? Number(fresh.lastPostAt) : Date.parse(fresh.createdAt || "") || 0
        let target: any = undefined
        if (anchor && tsNow - anchor >= stallMs && !(Number(fresh.lastNudgeAt || 0) >= anchor)) {
          const idleMs = Math.max(0, Math.round((tsNow - anchor) / 1000))
          const monitorMember = fresh.members?.monitor
          if (monitorMember && isLiveMember(monitorMember)) {
            target = {
              sessionID: String(monitorMember.sessionID),
              name: "monitor",
              generation: Number(monitorMember.generation || 0) || 0,
              idleMs,
            }
          } else if (fresh.coordinatorSessionID) {
            target = {
              sessionID: String(fresh.coordinatorSessionID),
              name: "coordinator",
              generation: 0,
              idleMs,
            }
          }
        }
        if (mutated) await writeState(ctx, id, fresh)
        if (toInterrupt.length || target) return { toInterrupt, target }
        return undefined
      }).catch(() => undefined)
      for (const sid of outcome?.toInterrupt ?? []) {
        try {
          if (typeof ctx?.session?.interrupt === "function") {
            await ctx.session.interrupt({ sessionID: sid, resume: false } as any)
          }
        } catch {}
      }
      if (outcome?.target) {
        const wakeText =
          `Swarm board: no activity in swarm ${id} for ${outcome.target.idleMs}s. ` +
          `Call swarm_status, identify the stalled member, and post one nudge. Do not do technical work. ` +
          `wakeId:${id}/watchdog/${outcome.target.name}/${outcome.target.generation}`
        let nudgeResult: any = undefined
        try {
          nudgeResult = await dispatchWake(ctx, {
            swarmId: id,
            targetName: outcome.target.name,
            sessionID: outcome.target.sessionID,
            generation: outcome.target.generation,
            seq: 0,
            kind: "watchdog",
            text: wakeText,
            urgent: true,
          })
        } catch {
          nudgeResult = { delivered: false }
        }
        if (!nudgeResult?.delivered) {
          // Failed wake: leave lastNudgeAt unstamped so the next sweep retries.
          // dispatchWake has queued the outbox entry for pending-wake retry.
        } else {
          await withQueue(id, async () => {
            const fresh = await readState(ctx, id)
            if (fresh?.status === "open") {
              fresh.lastNudgeAt = Date.now()
              await writeState(ctx, id, fresh)
            }
          }).catch(() => {})
        }
      }
      // After the stall logic: retry queued wakes, then finalize closings.
      await processPendingWakes(ctx, id).catch(() => {})
      await finalizeClosing(ctx, id).catch(() => {})
    }
  } finally {
    sweepInFlight = false
  }
}

export function startWatchdog(ctx: any): () => Promise<void> {
  const timer = setInterval(() => {
    sweep(ctx, config(ctx).stallMs).catch(() => {})
  }, WATCHDOG_MS)
  ;(timer as any).unref?.()
  return async () => {
    clearInterval(timer)
  }
}
