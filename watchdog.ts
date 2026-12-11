/**
 * Watchdog for opencode-swarm: periodic stall sweep and pending timeouts.
 */

import { config, isLiveMember, readState, timeMsOf, withQueue, writeState } from "./store.ts"
import { wakeRouted } from "./wake.ts"

const WATCHDOG_MS = 15000
let sweepInFlight = false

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
      if (!outcome) continue
      for (const sid of outcome.toInterrupt ?? []) {
        try {
          if (typeof ctx?.session?.interrupt === "function") {
            await ctx.session.interrupt({ sessionID: sid, resume: false } as any)
          }
        } catch {}
      }
      if (!outcome.target) continue
      const wakeText =
        `Swarm board: no activity in swarm ${id} for ${outcome.target.idleMs}s. ` +
        `Call swarm_status, identify the stalled member, and post one nudge. Do not do technical work. ` +
        `wakeId:${id}/watchdog/${outcome.target.name}/${outcome.target.generation}`
      try {
        await wakeRouted(
          ctx,
          outcome.target.sessionID,
          wakeText,
          outcome.target.name === "coordinator",
        )
      } catch {
        // Failed wake: leave lastNudgeAt unstamped so the next sweep retries.
        continue
      }
      await withQueue(id, async () => {
        const fresh = await readState(ctx, id)
        if (fresh?.status === "open") {
          fresh.lastNudgeAt = Date.now()
          await writeState(ctx, id, fresh)
        }
      }).catch(() => {})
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
