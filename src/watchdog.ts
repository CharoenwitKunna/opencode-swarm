/**
 * Watchdog for opencode-swarm: periodic stall sweep, pending-wake outbox
 * retry, closing-swarm finalize, and pending timeouts.
 */

import { config, exportSnapshot, finalizeClose, isLiveMember, readState, scanAll, timeMsOf, withQueue, withState, writeState } from "./store.ts"
import { dispatchWake, wakeMemberByName } from "./wake.ts"

const WATCHDOG_MS = 15000
const WAKE_MAX_ATTEMPTS = 5
let sweepInFlight = false

// Session activity tracking from the OpenCode event stream. Live probe
// (server 2.5.1, /api/event) envelopes carry top level id, created (ms),
// type, durable and data; these execution events carry data.sessionID.
// session.idle is in the client event union but was not emitted in the
// probe runs; execution.succeeded was the terminal event observed.
// Direct session.shell calls only emit session.shell.*, so they are not
// part of this set. An agent shell tool emits execution/tool/step events.
export interface SessionActivity {
  running: Set<string>
  lastAt: Map<string, number>
}

export const ACTIVITY_START_TYPES = [
  "session.execution.started",
  "session.tool.called",
  "session.step.started",
] as const

export const ACTIVITY_END_TYPES = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
] as const

export const ACTIVITY_EVENT_TYPES: string[] = [...ACTIVITY_START_TYPES, ...ACTIVITY_END_TYPES]

const ACTIVITY_START_SET = new Set<string>(ACTIVITY_START_TYPES)
const ACTIVITY_END_SET = new Set<string>(ACTIVITY_END_TYPES)

export function newSessionActivity(): SessionActivity {
  return { running: new Set<string>(), lastAt: new Map<string, number>() }
}

export function sessionIDOfEvent(event: any): string {
  const data = event?.data
  const candidates = [
    data?.sessionID,
    data?.sessionId,
    event?.sessionID,
    event?.sessionId,
    typeof data?.session === "object" ? data.session?.id : undefined,
  ]
  for (const candidate of candidates) {
    const sid = String(candidate || "")
    if (sid) return sid
  }
  return ""
}

// Apply one event to the activity maps. Start events mark the session
// running and refresh lastAt. End events remove it from running and keep
// the last start timestamp unchanged: refreshing lastAt at execution end
// would extend suppression by a full stall window after work finishes,
// delaying the post-work stall nudge to end+stallMs plus sweep phase
// (Phase B live regression: execution ended anchor+39.6s, detection
// slipped to anchor+60s under the refresh-on-end behavior). Unknown
// types are ignored. Returns true when a session id was applied.
export function applyActivityEvent(activity: SessionActivity, event: any, now: number = Date.now()): boolean {
  if (!activity || !event || typeof event !== "object") return false
  const type = String(event.type || "")
  const isStart = ACTIVITY_START_SET.has(type)
  const isEnd = ACTIVITY_END_SET.has(type)
  if (!isStart && !isEnd) return false
  const sid = sessionIDOfEvent(event)
  if (!sid) return false
  if (!activity.running) activity.running = new Set<string>()
  if (!activity.lastAt) activity.lastAt = new Map<string, number>()
  if (isStart) {
    const created = Number(event.created)
    const at = Number.isFinite(created) && created > 0 ? created : now
    activity.lastAt.set(sid, at)
    activity.running.add(sid)
  } else {
    activity.running.delete(sid)
  }
  return true
}

function activityIsRunning(activity: any, sid: string): boolean {
  const running = activity?.running
  if (!running) return false
  if (typeof running.has === "function") return running.has(sid)
  if (Array.isArray(running)) return running.includes(sid)
  if (typeof running === "object") return sid in running
  return false
}

function activityLastAt(activity: any, sid: string): number {
  const lastAt = activity?.lastAt
  if (!lastAt) return 0
  const value = typeof lastAt.get === "function" ? lastAt.get(sid) : lastAt[sid]
  const num = Number(value)
  return Number.isFinite(num) ? num : 0
}

// Live for stall purposes: has a session, not killed, not done (brief
// definition). This is intentionally looser than isLiveMember, which also
// excludes pending and failed records; pending timeout handling in sweep
// is unchanged and runs before this predicate is consulted.
function isLiveForStall(member: any): boolean {
  if (!member || !member.sessionID) return false
  if (member.killed) return false
  const status = String(member.status || "")
  return status !== "killed" && status !== "done"
}

// Pure stall predicate. Board quiet uses the existing anchor logic
// (lastPostAt, else createdAt) and the lastNudgeAt guard. On top of that,
// every live member must be inactive: not in the running set and with no
// activity timestamp inside stallMs. With no live members, or with no
// activity data at all (events never arrived), this reduces to the
// existing board-quiet behavior.
export function shouldNudgeStall(state: any, now: number, activity: any, stallMs: number): boolean {
  if (!state || typeof state !== "object") return false
  const status = String(state.status || "open")
  if (status !== "open") return false
  const tsNow = Number(now)
  const stall = Number(stallMs)
  if (!Number.isFinite(tsNow) || !Number.isFinite(stall) || stall < 0) return false
  const anchor =
    Number(state.lastPostAt) > 0 ? Number(state.lastPostAt) : timeMsOf(state.createdAt) || Date.parse(state.createdAt || "") || 0
  if (!anchor || tsNow - anchor < stall) return false
  if (Number(state.lastNudgeAt || 0) >= anchor) return false
  for (const member of Object.values(state.members ?? {}) as any[]) {
    if (!isLiveForStall(member)) continue
    const sid = String(member.sessionID)
    if (activityIsRunning(activity, sid)) return false
    const last = activityLastAt(activity, sid)
    if (last && tsNow - last < stall) return false
  }
  return true
}

function unwrapData(value: any): any {
  if (value && typeof value === "object" && "data" in value) return value.data
  return value
}

// Best effort seed of the running set at startup, before any events can
// arrive. ctx.session.active is not in the plugin SessionDomain pick, so
// it is only used when present at runtime. The list fallback uses fields
// observed live on SessionInfo: no status field, but time.busy marks the
// last execution start and time.idle the last finish, so busy after idle
// means running. Failures are ignored.
async function seedActivity(ctx: any, activity: SessionActivity): Promise<void> {
  const sess = ctx?.session
  if (!sess) return
  const markRunning = (sid: string, at: number) => {
    if (!sid) return
    activity.running.add(sid)
    const prev = activity.lastAt.get(sid) || 0
    activity.lastAt.set(sid, Math.max(prev, at || Date.now()))
  }
  try {
    if (typeof sess.active === "function") {
      const res = unwrapData(await sess.active())
      if (res && typeof res === "object" && !Array.isArray(res)) {
        for (const [sid, entry] of Object.entries(res as Record<string, any>)) {
          const type = typeof entry === "string" ? entry : String(entry?.type || "")
          if (type === "running" || type === "busy") markRunning(sid, Date.now())
        }
        return
      }
    }
  } catch {}
  try {
    if (typeof sess.list !== "function") return
    let res: any
    try {
      res = await sess.list({ limit: 200 } as any)
    } catch {
      res = await sess.list()
    }
    const entries = unwrapData(res)
    const list = Array.isArray(entries) ? entries : Array.isArray(entries?.data) ? entries.data : []
    for (const entry of list as any[]) {
      const sid = String(entry?.id || entry?.sessionID || "")
      if (!sid) continue
      const status = entry?.status
      const statusType = typeof status === "string" ? status : String(status?.type || "")
      const busy = Number(entry?.time?.busy)
      const idle = Number(entry?.time?.idle)
      const byStatus = statusType === "running" || statusType === "busy"
      const byTime = Number.isFinite(busy) && busy > 0 && (!Number.isFinite(idle) || idle <= 0 || busy > idle)
      if (byStatus || byTime) {
        const at = Number(entry?.time?.updated) || (Number.isFinite(busy) ? busy : 0) || Date.now()
        markRunning(sid, at)
      }
    }
  } catch {}
}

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
// queue (dispatchWake takes the queue itself for its writes); the snapshot
// read stays a pure read on withQueue+readState, and only the entry
// update runs inside withState. Delivered or coalesced entries are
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
    await withState(ctx, id, (fresh: any) => {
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
    }).catch(() => {})
  }
}

// Closing finalize. finalizeClose runs inside withState with write:false;
// finalizeClose writes the flipped state itself, so that single write stays
// the only one. The snapshot export is best-effort and runs after the queue
// releases.
async function finalizeClosing(ctx: any, id: string): Promise<boolean> {
  let finalized = false
  try {
    await withState(ctx, id, async (state: any) => {
      if (!state || state.status !== "closing") return
      if (await finalizeClose(ctx, id, state)) {
        finalized = true
        return
      }
      try {
        const after = await readState(ctx, id)
        if (after && after.status !== "closing") finalized = true
      } catch {}
    }, { write: false })
  } catch {
    finalized = false
  }
  if (finalized) {
    try {
      await exportSnapshot(ctx, id)
    } catch {}
  }
  return finalized
}

async function sweep(ctx: any, stallMs: number, activity: SessionActivity): Promise<void> {
  if (sweepInFlight) return
  sweepInFlight = true
  try {
    const ids: string[] = []
    const seenIds = new Set<string>()
    for (const entry of await scanAll(ctx, "swarm/")) {
      const key = typeof entry?.key === "string" ? entry.key : ""
      if (!key.endsWith("/state")) continue
      const id = key.slice("swarm/".length, -"/state".length)
      if (!seenIds.has(id)) {
        seenIds.add(id)
        ids.push(id)
      }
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
        if (shouldNudgeStall(fresh, tsNow, activity, stallMs)) {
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
        if (toInterrupt.length || target) return { toInterrupt, target, state: fresh }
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
        // Dispatch-time log: separates detection time from steer delivery
        // time in live runs (delivery lands at the target step boundary).
        console.log(
          `[opencode-swarm] watchdog stall detected swarm=${id} target=${outcome.target.name} idleMs=${outcome.target.idleMs} at=${Date.now()}`,
        )
        const wakeText =
          `Swarm board: no activity in swarm ${id} for ${outcome.target.idleMs}s. ` +
          `Call swarm_status, identify the stalled member, and post one nudge. Do not do technical work. ` +
          `wakeId:${id}/watchdog/${outcome.target.name}/${outcome.target.generation}`
        let nudgeResult: any = undefined
        try {
          // Both monitor and coordinator resolve by name via wakeMemberByName
          // from the detection snapshot; coordinator generation is 0 inside.
          nudgeResult = await wakeMemberByName(ctx, outcome.state, outcome.target.name, "watchdog", wakeText, 0)
        } catch {
          nudgeResult = { delivered: false }
        }
        // Stamp lastNudgeAt only after a successful wake, so a failed nudge
        // is retried next sweep (the wake queued its outbox entry inside
        // dispatchWake).
        if (nudgeResult?.delivered) {
          await withState(ctx, id, (fresh: any) => {
            if (fresh?.status === "open") fresh.lastNudgeAt = Date.now()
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
  const activity = newSessionActivity()
  const controller = new AbortController()
  let subscriptionLogged = false
  let subscriptionErrorLogged = false
  const runSubscription = async (): Promise<void> => {
    try {
      if (typeof ctx?.event?.subscribe !== "function") {
        if (!subscriptionErrorLogged) {
          subscriptionErrorLogged = true
          console.error("[opencode-swarm] watchdog activity subscription unavailable; using board activity only")
        }
        return
      }
      const stream = ctx.event.subscribe({ types: [...ACTIVITY_EVENT_TYPES], signal: controller.signal } as any)
      for await (const event of stream as AsyncIterable<any>) {
        if (controller.signal.aborted) break
        let applied = false
        try {
          applied = applyActivityEvent(activity, event)
        } catch {}
        // Log once, on the first matching activity event (not on the
        // server.connected handshake), so a silently wrong type name
        // stays visible as a missing log line.
        if (applied && !subscriptionLogged) {
          subscriptionLogged = true
          console.log(
            `[opencode-swarm] watchdog activity subscription active: ${ACTIVITY_EVENT_TYPES.join(",")}`,
          )
        }
      }
    } catch (e: any) {
      if (!controller.signal.aborted && !subscriptionErrorLogged) {
        subscriptionErrorLogged = true
        console.error(
          "[opencode-swarm] watchdog activity subscription failed; using board activity only:",
          String(e?.message || e || ""),
        )
      }
    }
  }
  void runSubscription().catch(() => {})
  void seedActivity(ctx, activity).catch(() => {})
  const timer = setInterval(() => {
    sweep(ctx, config(ctx).stallMs, activity).catch(() => {})
  }, WATCHDOG_MS)
  ;(timer as any).unref?.()
  return async () => {
    clearInterval(timer)
    controller.abort()
  }
}
