/**
 * Wake delivery for opencode-swarm: mention parsing, member resolution
 * re-exports, full-text post wake formatting, hardened dispatch with
 * coalescing and a pending-wake outbox, and legacy wake wrappers.
 */

import { memberBySession, readBoard, readState, withQueue, writeState } from "./store.ts"

export { memberBySession, resolveTarget, senderName } from "./store.ts"

/** Plain @name tokens, ignoring the @ inside email-like strings. */
export function parseMentions(text: string, explicit: any): string[] {
  const out = new Set<string>()
  if (Array.isArray(explicit)) {
    for (const m of explicit) if (typeof m === "string" && m.trim()) out.add(m.trim().replace(/^@/, ""))
  }
  const re = /(^|[^\w.])@([A-Za-z0-9_.-]+)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(text || ""))) out.add(match[2].replace(/[.,;:!?]+$/, ""))
  return [...out]
}

export interface DispatchWakeOptions {
  swarmId?: string
  targetName?: string
  name?: string
  /** Nested target object used by some callers: { name, sessionID, generation }. */
  target?: any
  sessionID: string
  generation?: number
  text: string
  seq?: number
  kind?: string
  wakeId?: string
  /** Optional post sender for active-waiter filter checks (falls back to post.from, then board lookup by seq). */
  postFrom?: string
  /** Optional post mentions for active-waiter filter checks (falls back to post.mentions, then board lookup by seq). */
  postMentions?: string[]
  /** Optional full post object { seq, from, mentions, text } for active-waiter filter checks. */
  post?: any
  /** When true, deliver with "steer" instead of "queue" on both synthetic and prompt paths. Default false. */
  urgent?: boolean
  /** Internal: attempts value stored on the outbox entry when enqueued. */
  attempts?: number
  /** Internal: set false when the caller (watchdog retry) owns the outbox entry. */
  enqueueOnFailure?: boolean
  /** Internal routing override used by the legacy wrappers: role|synthetic-first|prompt. */
  route?: string
}

export interface DispatchWakeResult {
  delivered: boolean
  coalesced?: boolean
  /** True when delivery was skipped because the target is actively waiting (see registerActiveWaiter). */
  suppressed?: boolean
  reason?: string
  /** Mirror of the outcome for callers that switch on status: woken|coalesced|suppressed|failed|stale. */
  status?: string
  wakeId?: string
  error?: string
}

const WAKE_TIMEOUT_MS = 10000
export const WAKE_TEXT_CAP = 4000

export interface ActiveWaiterFilter {
  /** Optional sender allowlist. When set, suppression applies only to posts from these senders. */
  from?: string[]
}

function cleanWaiterName(value: any): string {
  return String(value || "").trim().replace(/^@/, "")
}

function normalizeFromFilter(list: any): string[] | undefined {
  if (!Array.isArray(list)) return undefined
  return list.map((entry: any) => cleanWaiterName(entry)).filter((entry: string) => !!entry)
}

/**
 * Active swarm_wait_until_mention waiters, keyed by `${swarmId}:${sessionID}`.
 * The wait tool registers on entry and unregisters in a finally block. While
 * a waiter is registered, dispatchWake skips post-kind delivery for that
 * session and swarm (the wait tool result itself delivers the post), so a
 * waiting member never also gets a duplicate injected wake for the same seq.
 * Brief wakes are never suppressed. When startSeq is given, suppression only
 * applies to posts with seq greater than startSeq (the waiter started before
 * that post); without startSeq, any registered waiter suppresses. When a
 * filter.from allowlist is given, suppression applies only to posts whose
 * sender is in the list (and which mention the target or all); other posts
 * dispatch normally.
 */
const activeWaiters = new Map<
  string,
  { sessionID: string; swarmId: string; startSeq?: number; fromFilter?: string[]; at: number }
>()

function waiterKey(sessionID: string, swarmId: string): string {
  return `${swarmId}:${sessionID}`
}

export function registerActiveWaiter(
  sessionID: string,
  swarmId: string,
  startSeq?: number | ActiveWaiterFilter,
  filter?: ActiveWaiterFilter,
): void {
  const sid = String(sessionID || "")
  const wid = String(swarmId || "")
  if (!sid || !wid) return
  let start: number | undefined = undefined
  let fromFilter: string[] | undefined = undefined
  if (startSeq && typeof startSeq === "object") {
    fromFilter = normalizeFromFilter((startSeq as ActiveWaiterFilter).from)
  } else if (startSeq !== undefined && startSeq !== null) {
    start = Number(startSeq) || 0
  }
  if (filter) {
    const extra = normalizeFromFilter(filter.from)
    if (extra !== undefined) fromFilter = extra
  }
  activeWaiters.set(waiterKey(sid, wid), {
    sessionID: sid,
    swarmId: wid,
    startSeq: start,
    fromFilter,
    at: Date.now(),
  })
}

function waiterMatchesPost(
  waiter: { fromFilter?: string[] },
  targetName: string,
  postFrom: string | undefined,
  postMentions: any[] | undefined,
): boolean {
  if (postMentions !== undefined) {
    const mentions = (postMentions || []).map((m: any) => cleanWaiterName(m))
    const named = targetName ? mentions.includes(targetName) : false
    if (!mentions.includes("all") && !named) return false
  }
  if (waiter.fromFilter !== undefined) {
    if (!postFrom) return false
    if (!waiter.fromFilter.includes(postFrom)) return false
  }
  return true
}

export function unregisterActiveWaiter(sessionID: string, swarmId: string): boolean {
  return activeWaiters.delete(waiterKey(String(sessionID || ""), String(swarmId || "")))
}

export function hasActiveWaiter(sessionID: string, swarmId: string): boolean {
  return activeWaiters.has(waiterKey(String(sessionID || ""), String(swarmId || "")))
}

/**
 * Format a post for injection into a wake. Post text is member-supplied, so
 * the header says so and the body is fenced and capped at 4000 chars. The
 * fence is lengthened past any backtick run inside the body. swarmId and
 * generation are optional extras so the plain formatWakeText(post, name)
 * call still produces a wakeId line from the post fields alone.
 */
export function formatWakeText(
  post: any,
  targetName: string | any,
  swarmId?: string,
  generation?: number | string,
): string {
  const seq = Number(post?.seq || 0) || 0
  const from = String(post?.from || "unknown")
  const raw = String(post?.text ?? "")
  const truncated = raw.length > WAKE_TEXT_CAP
  const body = truncated ? raw.slice(0, WAKE_TEXT_CAP) : raw
  let maxRun = 0
  for (const run of body.match(/`+/g) || []) maxRun = Math.max(maxRun, run.length)
  const fence = "`".repeat(Math.max(3, maxRun + 1))
  const sid = String(swarmId || post?.swarmId || "")
  const targetObj = targetName && typeof targetName === "object" ? targetName : undefined
  const tName =
    typeof targetName === "string" && targetName
      ? targetName
      : String(targetObj?.name || targetObj?.targetName || "member")
  const genValue = generation ?? targetObj?.generation
  const gen = genValue === undefined || genValue === null || genValue === "" ? "" : `/${genValue}`
  const wakeIdLine = sid
    ? `wakeId:${sid}/${seq}/${tName}${gen}`
    : `wakeId:${seq}/${tName}${gen}`
  const lines = [
    `Swarm board Post #${seq} from @${from} (member-supplied):`,
    fence,
    body,
    fence,
  ]
  if (truncated) {
    lines.push(`[truncated; read full via swarm_board_read after=${Math.max(0, seq - 1)}]`)
  }
  lines.push(wakeIdLine)
  return lines.join("\n")
}

function isCoordinatorName(name: string): boolean {
  return name === "coordinator" || name === "swarm-coordinator"
}

function memberKilled(member: any): boolean {
  if (!member) return true
  return (
    !!member.killed ||
    member.status === "killed" ||
    member.status === "failed" ||
    member.status === "pending" ||
    member.status === "done"
  )
}

function errorText(e: any): string {
  return e instanceof Error ? e.message : String(e ?? "")
}

// Wake delivery routes by target role. Coordinator targets keep the
// synthetic-first path: the model reads it as input, it is stored with type
// "synthetic" instead of "user", and it starts an idle agent (verified live:
// a synthetic-only wake restarted an idle swarm worker, which then posted to
// the board). Member targets get a normal queued prompt instead, so the wake
// appears as a regular user message in that member session. Delivery stays
// "queue" on both paths so a busy target finishes its current work before the
// wake lands, unless opts.urgent switches delivery to "steer" on both paths.
// The synthetic path falls back to a queued prompt only when
// synthetic is not a function.
async function sendWakeRaw(
  ctx: any,
  sessionID: string,
  text: string,
  route: string,
  isCoordinator: boolean,
  urgent: boolean,
): Promise<void> {
  const delivery = urgent ? "steer" : "queue"
  const useSynthetic =
    route === "synthetic-first" || (route === "role" && isCoordinator)
  if (route === "prompt") {
    await ctx.session.prompt({ sessionID, text, delivery } as any)
    return
  }
  if (useSynthetic && typeof ctx?.session?.synthetic === "function") {
    await ctx.session.synthetic({ sessionID, text, delivery } as any)
    return
  }
  await ctx.session.prompt({ sessionID, text, delivery } as any)
}

async function withWakeTimeout(send: Promise<any>): Promise<void> {
  let timer: any = undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`wake timeout after ${WAKE_TIMEOUT_MS}ms`)), WAKE_TIMEOUT_MS)
    timer?.unref?.()
  })
  // The losing branch of the race may settle later; keep its rejection handled.
  void Promise.resolve(send).catch(() => {})
  try {
    await Promise.race([send, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function recordLastWake(
  ctx: any,
  swarmId: string,
  sessionID: string,
  seq: number,
  wakeId: string,
): Promise<void> {
  await withQueue(swarmId, async () => {
    const fresh = await readState(ctx, swarmId)
    if (!fresh || typeof fresh !== "object") return
    if (!fresh.lastWakes || typeof fresh.lastWakes !== "object") fresh.lastWakes = {}
    fresh.lastWakes[sessionID] = { seq, wakeId, at: Date.now() }
    await writeState(ctx, swarmId, fresh)
  })
}

async function enqueuePendingWake(ctx: any, swarmId: string, entry: any): Promise<void> {
  await withQueue(swarmId, async () => {
    const fresh = await readState(ctx, swarmId)
    if (!fresh || typeof fresh !== "object") return
    if (!Array.isArray(fresh.pendingWakes)) fresh.pendingWakes = []
    const existing = entry?.wakeId
      ? fresh.pendingWakes.find((e: any) => e && e.wakeId === entry.wakeId)
      : undefined
    if (existing) {
      existing.lastAttemptAt = entry.lastAttemptAt
      await writeState(ctx, swarmId, fresh)
      return
    }
    fresh.pendingWakes.push(entry)
    await writeState(ctx, swarmId, fresh)
  })
}

/**
 * Hardened wake dispatch. Accepts any of
 * dispatchWake(ctx, { swarmId, targetName, sessionID, generation, text, seq, kind }),
 * dispatchWake(ctx, swarmId, { targetName, sessionID, generation, text, seq, kind }), or
 * dispatchWake(ctx, swarmId, target, payload) where target and payload carry
 * name/sessionID/generation (payload wins). A nested opts.target object and
 * opts.name are also honored as targetName fallbacks.
 * Brief wakes pass kind "brief" with the full brief text already formatted as
 * the body. Post wakes pass kind "post"; on retry the text is reconstructed
 * from the board by seq, so post entries carry no text in the outbox.
 * Other kinds (for example "watchdog") carry their text in the outbox entry.
 *
 * With a swarmId, state is fresh-read and the target is rechecked (exists,
 * not killed, generation matches when provided, swarm open or closing for
 * the coordinator) before any send. A mismatch returns
 * { delivered: false, reason: "stale" } and sends nothing. A seq at or below
 * state.lastWakes[sessionID].seq returns { delivered: true, coalesced: true }.
 * A post-kind wake for a session with an active waiter (registerActiveWaiter)
 * is skipped only when the post matches the waiter filter (mentions target or
 * all, and sender in filter.from when set; sender/mentions come from
 * opts.postFrom/postMentions, opts.post, or a board lookup by seq) and returns
 * { delivered: true, coalesced: true, suppressed: true, reason: "active-waiter",
 * status: "suppressed" }; non-matching posts dispatch normally. Brief wakes
 * are not suppressed.
 * Sends race a 10s timeout. On throw or timeout an outbox entry is appended
 * to state.pendingWakes (deduped by wakeId) and delivered:false is returned.
 */
export async function dispatchWake(
  ctx: any,
  swarmIdOrOpts: any,
  maybeTargetOrOpts?: any,
  maybePayload?: any,
): Promise<DispatchWakeResult> {
  let opts: DispatchWakeOptions
  if (typeof swarmIdOrOpts === "string") {
    // dispatchWake(ctx, swarmId, opts) and dispatchWake(ctx, swarmId, target, payload)
    const targetPart =
      maybeTargetOrOpts && typeof maybeTargetOrOpts === "object" ? maybeTargetOrOpts : {}
    const payloadPart = maybePayload && typeof maybePayload === "object" ? maybePayload : {}
    opts = { ...targetPart, ...payloadPart, swarmId: swarmIdOrOpts } as DispatchWakeOptions
  } else {
    opts = (swarmIdOrOpts || {}) as DispatchWakeOptions
  }
  const nestedTarget: any =
    opts.target && typeof opts.target === "object" ? opts.target : {}
  const swarmId = String(opts.swarmId || "")
  let targetName = String(
    opts.targetName || opts.name || nestedTarget.name || nestedTarget.targetName || "",
  )
    .trim()
    .replace(/^@/, "")
  const sessionID = String(opts.sessionID || nestedTarget.sessionID || "")
  const generationRaw = opts.generation ?? nestedTarget.generation
  const generation =
    generationRaw === undefined || generationRaw === null ? undefined : Number(generationRaw) || 0
  const seq = Number(opts.seq || 0) || 0
  const kind = String(opts.kind || (seq > 0 ? "post" : "brief"))
  const wakeId = String(
    opts.wakeId ||
      (swarmId
        ? `${swarmId}/${seq > 0 ? seq : kind}/${targetName || "member"}/${generation ?? 0}`
        : `${seq > 0 ? seq : kind}/${targetName || "member"}/${generation ?? 0}`),
  )
  let text = String(opts.text || "")
  const staleResult = (): DispatchWakeResult => ({
    delivered: false,
    reason: "stale",
    status: "stale",
    error: "stale wake target",
    wakeId,
  })

  if (!sessionID) return staleResult()

  let isCoordinator = isCoordinatorName(targetName)
  let state: any = undefined

  if (swarmId) {
    try {
      state = await readState(ctx, swarmId)
    } catch {
      return staleResult()
    }
    if (!state || typeof state !== "object") return staleResult()

    const coordinatorSessionID = String(state.coordinatorSessionID || "")
    let member: any = undefined
    let resolvedSessionID = ""
    if (targetName) {
      if (isCoordinator) {
        resolvedSessionID = coordinatorSessionID
      } else {
        member = state.members?.[targetName]
        if (!member) return staleResult()
        resolvedSessionID = String(member.sessionID || "")
      }
    } else if (coordinatorSessionID && sessionID === coordinatorSessionID) {
      isCoordinator = true
      resolvedSessionID = coordinatorSessionID
    } else {
      const found = memberBySession(state, sessionID)
      if (!found?.member) return staleResult()
      member = found.member
      if (!targetName) targetName = found.name
      resolvedSessionID = String(member.sessionID || "")
    }

    if (isCoordinator) {
      if (!coordinatorSessionID) return staleResult()
      if (generation !== undefined && generation !== 0) {
        return staleResult()
      }
      if (resolvedSessionID && resolvedSessionID !== sessionID) {
        return staleResult()
      }
    } else {
      if (!member || memberKilled(member)) return staleResult()
      if (generation !== undefined && (Number(member.generation || 0) || 0) !== generation) {
        return staleResult()
      }
      if (resolvedSessionID && resolvedSessionID !== sessionID) {
        return staleResult()
      }
    }

    const status = String(state.status || "")
    if (!(status === "open" || (status === "closing" && isCoordinator))) {
      return staleResult()
    }

    if (seq > 0) {
      const last = state.lastWakes?.[sessionID]
      if (last && (Number(last.seq || 0) || 0) >= seq) {
        return { delivered: true, coalesced: true, status: "coalesced", wakeId }
      }
    }

    // Active-waiter suppression: a target blocked in swarm_wait_until_mention
    // receives matching posts as that tool result, so skip the injected wake
    // for those posts only. A post matches when it mentions the target or all
    // (already true by target resolution; checked again when mentions are
    // known) and, when the waiter carries a from allowlist, its sender is in
    // that list. Non-matching posts dispatch normally below. Brief wakes
    // (kind brief) are never suppressed. On suppression lastWakes is recorded
    // so a later retry coalesces instead of re-delivering.
    let boardPost: any = undefined
    const loadBoardPost = async (): Promise<any> => {
      if (boardPost) return boardPost
      try {
        const board = await readBoard(ctx, swarmId)
        boardPost = (board || []).find((p: any) => Number(p?.seq) === seq)
      } catch {}
      return boardPost
    }
    if (kind === "post" && seq > 0) {
      const waiter = activeWaiters.get(waiterKey(sessionID, swarmId))
      if (waiter && (waiter.startSeq === undefined || waiter.startSeq < seq)) {
        let postFrom: string | undefined = opts.postFrom
          ? cleanWaiterName(opts.postFrom)
          : opts.post?.from
            ? cleanWaiterName(opts.post.from)
            : undefined
        let postMentions: any[] | undefined = Array.isArray(opts.postMentions)
          ? opts.postMentions
          : Array.isArray(opts.post?.mentions)
            ? opts.post.mentions
            : undefined
        if (waiter.fromFilter !== undefined && postFrom === undefined) {
          const loaded = await loadBoardPost()
          if (loaded) {
            postFrom = cleanWaiterName(loaded.from)
            if (postMentions === undefined && Array.isArray(loaded.mentions)) {
              postMentions = loaded.mentions
            }
          }
        }
        if (waiterMatchesPost(waiter, targetName, postFrom, postMentions)) {
          await recordLastWake(ctx, swarmId, sessionID, seq, wakeId).catch(() => {})
          return {
            delivered: true,
            coalesced: true,
            suppressed: true,
            reason: "active-waiter",
            status: "suppressed",
            wakeId,
          }
        }
      }
    }

    if (kind === "post" && !text) {
      const post = await loadBoardPost()
      if (!post) return staleResult()
      text = formatWakeText(post, targetName || "member", swarmId, generation)
    }
  }

  const route = String(opts.route || "role")
  try {
    await withWakeTimeout(sendWakeRaw(ctx, sessionID, text, route, isCoordinator, !!opts.urgent))
  } catch (e) {
    if (swarmId && opts.enqueueOnFailure !== false) {
      const entry: Record<string, any> = {
        wakeId,
        seq,
        targetName,
        sessionID,
        generation: generation ?? 0,
        kind,
        swarmId,
        attempts: Number(opts.attempts || 1) || 1,
        lastAttemptAt: Date.now(),
      }
      if (kind !== "post") entry.text = text
      await enqueuePendingWake(ctx, swarmId, entry).catch(() => {})
    }
    return { delivered: false, reason: "error", status: "failed", wakeId, error: errorText(e) }
  }

  if (swarmId) {
    await recordLastWake(ctx, swarmId, sessionID, seq, wakeId).catch(() => {})
  }
  return { delivered: true, status: "woken", wakeId }
}

// Legacy wrappers kept for existing callers. They have no swarmId, so they
// send directly (still under the 10s timeout) and throw on failure, exactly
// as the pre-dispatchWake helpers did. Callers that know the swarm should
// prefer dispatchWake and check result.delivered instead of try/catch.
export async function wake(ctx: any, sessionID: string, text: string): Promise<void> {
  const result = await dispatchWake(ctx, {
    sessionID,
    text,
    kind: "brief",
    route: "synthetic-first",
  } as DispatchWakeOptions)
  if (!result.delivered) throw new Error(result.error || "wake failed")
}

export async function wakeMember(ctx: any, sessionID: string, text: string): Promise<void> {
  const result = await dispatchWake(ctx, {
    sessionID,
    text,
    kind: "brief",
    route: "prompt",
  } as DispatchWakeOptions)
  if (!result.delivered) throw new Error(result.error || "wake failed")
}

export async function wakeRouted(
  ctx: any,
  sessionID: string,
  text: string,
  isCoordinator: boolean,
): Promise<void> {
  const result = await dispatchWake(ctx, {
    sessionID,
    text,
    kind: "brief",
    route: isCoordinator ? "synthetic-first" : "prompt",
  } as DispatchWakeOptions)
  if (!result.delivered) throw new Error(result.error || "wake failed")
}

export async function wakePostTargets(
  ctx: any,
  swarmId: string,
  targets: Array<{ name: string; sessionID: string; generation: number }>,
  seq: number,
  from: string,
  post?: any,
): Promise<{ woken: string[]; failed: string[] }> {
  const woken: string[] = []
  const failed: string[] = []
  let resolvedPost = post
  if (!resolvedPost) {
    try {
      const board = await readBoard(ctx, swarmId)
      resolvedPost = (board || []).find((p: any) => Number(p?.seq) === Number(seq))
    } catch {}
  }
  for (const target of targets || []) {
    const wakeText = resolvedPost
      ? formatWakeText(resolvedPost, target.name, swarmId, target.generation)
      : `Swarm board: Post #${seq} from @${from} mentions you. ` +
        `Read new posts with swarm_board_read. ` +
        `wakeId:${swarmId}/${seq}/${target.name}/${target.generation ?? 0}`
    const result = await dispatchWake(ctx, {
      swarmId,
      targetName: target.name,
      sessionID: target.sessionID,
      generation: target.generation,
      seq,
      kind: "post",
      text: wakeText,
    })
    if (result.delivered) woken.push(target.name)
    else failed.push(target.name)
  }
  return { woken, failed }
}
