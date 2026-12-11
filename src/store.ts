/**
 * Durable swarm state for opencode-swarm: config, ids, storage keys,
 * board mirror, cursors and the export snapshot writer.
 * Node imports only.
 */

import { createHash, randomBytes } from "node:crypto"
import { promises as fs } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

function defaultStateRoot(): string {
  return join(homedir(), ".config", "opencode", "swarms")
}
const DEFAULT_STALL_MS = 300000

// Per-swarm mutation queue: serializes storage mutations for one swarm while
// letting different swarms proceed in parallel.
const mutationQueues = new Map<string, Promise<void>>()
export function withQueue<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const key = String(id || "")
  const prev = mutationQueues.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const tail: Promise<void> = next.then(
    () => undefined,
    () => undefined,
  )
  mutationQueues.set(key, tail)
  void tail.then(() => {
    if (mutationQueues.get(key) === tail) mutationQueues.delete(key)
  })
  return next
}

export function config(ctx: any): { stateRoot: string; stallMs: number; maxMembers: number } {
  const opts = (ctx?.options ?? {}) as Record<string, any>
  const root = typeof opts.stateRoot === "string" && opts.stateRoot ? opts.stateRoot : defaultStateRoot()
  const stall = Number.isFinite(opts.stallMs) ? Number(opts.stallMs) : DEFAULT_STALL_MS
  const maxMembers = Number.isFinite(opts.maxMembers) ? Math.floor(Number(opts.maxMembers)) : 32
  return { stateRoot: root, stallMs: Math.max(1000, stall), maxMembers: Math.max(0, maxMembers) }
}

export function projectHash(ctx: any): string {
  const directory = typeof ctx?.location?.directory === "string" ? ctx.location.directory : ""
  return createHash("sha256").update(directory).digest("hex").slice(0, 12)
}

export function swarmDir(ctx: any, id: string): string {
  return join(config(ctx).stateRoot, projectHash(ctx), id)
}

function slugify(input: unknown): string {
  const raw = String(input ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
  const clipped = raw.slice(0, 24).replace(/-+$/, "")
  return clipped || "swarm"
}

export function newId(nameHint?: string): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, "0")
  const ymd = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const hms = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `sw-${ymd}-${hms}-${slugify(nameHint)}-${randomBytes(8).toString("hex")}`
}

export function titleFromPrompt(text: unknown): string {
  const collapsed = String(text ?? "").replace(/\s+/g, " ").trim()
  if (!collapsed) return ""
  return collapsed.split(" ").slice(0, 8).join(" ").slice(0, 200)
}

export function truncateTitle(input: unknown): string {
  return String(input ?? "").slice(0, 200)
}

export function splitModel(ref: string): any {
  const i = ref.indexOf("/")
  return i > 0 ? { providerID: ref.slice(0, i), id: ref.slice(i + 1) } : { providerID: "opencode", id: ref }
}

export function redactSessionID(sessionID: unknown): string {
  const sid = String(sessionID || "")
  if (!sid) return ""
  return `${sid.slice(0, 12)}...`
}

export async function readState(ctx: any, id: string): Promise<any> {
  if (!id || typeof id !== "string") throw new Error("swarmId is required")
  if (!/^sw-[a-z0-9-]+$/.test(id)) {
    throw new Error(
      `Invalid swarmId "${id}". Expected an id like sw-<yyyymmdd>-<hhmmss>-<slug>-<16hex> (old sw- ids also pass).`,
    )
  }
  const value = await ctx.storage.get(`swarm/${id}/state`)
  if (!value || typeof value !== "object") {
    throw new Error(`Swarm "${id}" not found. Create one with swarm_create or /swarm first.`)
  }
  return value as any
}

export async function writeState(ctx: any, id: string, state: any): Promise<void> {
  await ctx.storage.set(`swarm/${id}/state`, state)
}

// Transaction helper: queue, read, run fn(state), always write state back
// to the swarmId argument after fn returns normally, return fn result.
// If fn throws or rejects, nothing is written and the error propagates.
// Board access inside fn is the caller's explicit readBoard call only.
export async function withState<T>(ctx: any, swarmId: string, fn: (state: any) => Promise<T> | T): Promise<T> {
  return withQueue(swarmId, async () => {
    const state = await readState(ctx, swarmId)
    const result = await fn(state)
    await writeState(ctx, swarmId, state)
    return result
  })
}

function postKey(id: string, seq: number): string {
  return `swarm/${id}/post/${String(Math.floor(Number(seq) || 0)).padStart(10, "0")}`
}

export function boardMax(state: any): number {
  if (typeof state === "number" && Number.isFinite(state)) return Math.max(0, Math.floor(state))
  const lastSeq = Number(state?.lastSeq || 0)
  return Number.isFinite(lastSeq) && lastSeq > 0 ? Math.floor(lastSeq) : 0
}

export async function storageRemove(ctx: any, key: string): Promise<void> {
  if (typeof ctx?.storage?.remove === "function") await ctx.storage.remove(key)
  else if (typeof ctx?.storage?.delete === "function") await ctx.storage.delete(key)
  else await ctx.storage.set(key, null)
}

function scanEntries(result: any): any[] {
  return Array.isArray(result) ? result : (result?.entries ?? result?.items ?? result?.rows ?? [])
}

function scanNext(result: any, after: any): any {
  let next: any = result?.next ?? result?.cursor ?? result?.nextCursor ?? result?.after
  if (next && typeof next === "object") next = next.after ?? next.cursor ?? next.next ?? undefined
  if (!next || next === after) return undefined
  return next
}

export async function scanAll(ctx: any, prefix: string, opts?: { onError?: () => void }): Promise<any[]> {
  const out: any[] = []
  let after: any = undefined
  let guard = 0
  while (guard++ < 1000) {
    const args: Record<string, any> = { prefix, limit: 100 }
    if (after !== undefined) args.after = after
    let result: any
    try {
      result = await ctx.storage.scan(args)
    } catch {
      opts?.onError?.()
      break
    }
    for (const entry of scanEntries(result)) out.push(entry)
    const next = scanNext(result, after)
    if (next === undefined) break
    after = next
  }
  return out
}

function sortPosts(posts: any[]): any[] {
  return [...posts].sort((a, b) => Number(a?.seq || 0) - Number(b?.seq || 0))
}

function scanEntryValue(entry: any): any {
  if (entry && typeof entry === "object") {
    if (entry.value && typeof entry.value === "object") return entry.value
    if (entry.post && typeof entry.post === "object") return entry.post
    if (Number.isFinite(Number(entry.seq))) return entry
  }
  return undefined
}

function seqFromPostKey(key: string): number {
  const match = /\/post\/(\d+)$/.exec(key || "")
  return match ? Number(match[1]) : NaN
}

function backfillPostIds(stateObj: any, posts: any[]): void {
  if (!stateObj || typeof stateObj !== "object") return
  if (!stateObj.postIds || typeof stateObj.postIds !== "object" || Array.isArray(stateObj.postIds)) {
    stateObj.postIds = {}
  }
  for (const post of posts ?? []) {
    if (post?.postId) stateObj.postIds[String(post.postId)] = Number(post.seq)
  }
}

export async function putPost(ctx: any, id: string, post: any): Promise<any> {
  const seq = Number(post?.seq)
  if (!Number.isFinite(seq)) throw new Error("putPost requires a post with a numeric seq")
  await ctx.storage.set(postKey(id, seq), post)
  return post
}

export async function readBoard(ctx: any, id: string, state?: any, afterSeq?: number): Promise<any[]> {
  const legacy = await ctx.storage.get(`swarm/${id}/board`)
  if (Array.isArray(legacy) && legacy.length > 0) {
    return sortPosts(legacy as any[])
  }
  const after =
    afterSeq !== undefined && afterSeq !== null && Number.isFinite(Number(afterSeq))
      ? Math.max(0, Math.floor(Number(afterSeq)))
      : undefined
  if (after !== undefined && state && Number.isFinite(Number(state.lastSeq))) {
    const maxSeq = Math.floor(Number(state.lastSeq))
    if (after >= maxSeq) return []
    const ranged: any[] = []
    for (let seq = after + 1; seq <= maxSeq; seq++) {
      let value: any
      try {
        value = await ctx.storage.get(postKey(id, seq))
      } catch {
        value = undefined
      }
      if (value && typeof value === "object") {
        ranged.push({ ...value, seq: Number.isFinite(Number(value.seq)) ? Number(value.seq) : seq })
      }
    }
    return sortPosts(ranged)
  }
  // No legacy board, or an empty legacy board left by init or rename: read
  // per-post keys so new posts are not hidden behind an empty board key.
  const posts: any[] = []
  const seenSeqs = new Set<number>()
  const pushPost = (value: any, key: string) => {
    if (!value || typeof value !== "object") return
    const seq = Number.isFinite(Number(value.seq)) ? Number(value.seq) : seqFromPostKey(key)
    if (Number.isFinite(seq)) {
      if (seenSeqs.has(seq)) return
      seenSeqs.add(seq)
      posts.push({ ...value, seq })
    } else {
      posts.push(value)
    }
  }
  if (typeof ctx?.storage?.scan === "function") {
    const prefix = `swarm/${id}/post/`
    const entries = await scanAll(ctx, prefix)
    for (const entry of entries) {
      const key = typeof entry?.key === "string" ? entry.key : ""
      if (key && !key.startsWith(prefix)) continue
      let value = scanEntryValue(entry)
      if ((!value || typeof value !== "object") && key) {
        try {
          value = await ctx.storage.get(key)
        } catch {
          value = undefined
        }
      }
      pushPost(value, key)
    }
  } else if (state && Number.isFinite(Number(state.lastSeq))) {
    const maxSeq = Math.floor(Number(state.lastSeq))
    for (let seq = (after ?? 0) + 1; seq <= maxSeq; seq++) {
      let value: any
      try {
        value = await ctx.storage.get(postKey(id, seq))
      } catch {
        value = undefined
      }
      pushPost(value, postKey(id, seq))
    }
  }
  return after === undefined
    ? sortPosts(posts)
    : sortPosts(posts.filter((p: any) => Number.isFinite(Number(p?.seq)) && Number(p.seq) > after))
}

export async function migrateLegacyBoard(ctx: any, id: string, state?: any): Promise<any[]> {
  const legacy = await ctx.storage.get(`swarm/${id}/board`)
  const statePassed = !!(state && typeof state === "object")
  let currentState: any = statePassed ? state : undefined
  const loadStateIfNeeded = async () => {
    if (currentState) return currentState
    try {
      currentState = await readState(ctx, id)
    } catch {
      currentState = undefined
    }
    return currentState
  }
  if (!Array.isArray(legacy)) {
    const posts = await readBoard(ctx, id, currentState)
    if (!statePassed) await loadStateIfNeeded()
    backfillPostIds(currentState, posts)
    if (!statePassed && currentState) {
      try {
        await writeState(ctx, id, currentState)
      } catch {}
    }
    return posts
  }
  const originalLegacy = legacy as any[]
  const posts = sortPosts(originalLegacy)
  for (let i = 0; i < posts.length; i++) {
    const post = posts[i]
    const seq = Number.isFinite(Number(post?.seq)) ? Number(post.seq) : i + 1
    posts[i] = { ...post, seq }
    await putPost(ctx, id, posts[i])
  }
  await ctx.storage.set(`swarm/${id}/board.legacy`, originalLegacy)
  await storageRemove(ctx, `swarm/${id}/board`)
  if (!statePassed) await loadStateIfNeeded()
  backfillPostIds(currentState, posts)
  if (!statePassed && currentState) {
    try {
      await writeState(ctx, id, currentState)
    } catch {}
  }
  if (posts.length === 0) {
    const scanned = await readBoard(ctx, id, currentState)
    if (scanned.length > 0) {
      backfillPostIds(currentState, scanned)
      if (!statePassed && currentState) {
        try {
          await writeState(ctx, id, currentState)
        } catch {}
      }
      return scanned
    }
  }
  return posts
}

export async function copySwarmPosts(ctx: any, oldId: string, newId: string): Promise<number> {
  let copied = 0
  const prefix = `swarm/${oldId}/post/`
  if (typeof ctx?.storage?.scan === "function") {
    const entries = await scanAll(ctx, prefix)
    for (const entry of entries) {
      const key = typeof entry?.key === "string" ? entry.key : ""
      if (key && !key.startsWith(prefix)) continue
      let value = scanEntryValue(entry)
      if ((!value || typeof value !== "object") && key) {
        try {
          value = await ctx.storage.get(key)
        } catch {
          value = undefined
        }
      }
      if (!value || typeof value !== "object") continue
      const suffix = key ? key.slice(prefix.length) : String(Math.floor(Number(value.seq) || 0)).padStart(10, "0")
      if (!suffix) continue
      await ctx.storage.set(`swarm/${newId}/post/${suffix}`, value)
      copied++
    }
  } else {
    let oldState: any
    try {
      oldState = await readState(ctx, oldId)
    } catch {}
    const posts = await readBoard(ctx, oldId, oldState)
    for (const post of posts) {
      if (!Number.isFinite(Number(post?.seq))) continue
      await putPost(ctx, newId, post)
      copied++
    }
  }
  for (const suffix of ["board", "board.legacy"]) {
    try {
      const value = await ctx.storage.get(`swarm/${oldId}/${suffix}`)
      if (value !== undefined && value !== null) {
        await ctx.storage.set(`swarm/${newId}/${suffix}`, value)
      }
    } catch {}
  }
  return copied
}

const ensuredMirrorDirs = new Set<string>()

export async function mirrorPost(ctx: any, id: string, post: any): Promise<void> {
  const dir = swarmDir(ctx, id)
  if (!ensuredMirrorDirs.has(dir)) {
    await fs.mkdir(dir, { recursive: true })
    ensuredMirrorDirs.add(dir)
  }
  await fs.appendFile(join(dir, "board.jsonl"), JSON.stringify(post) + "\n", "utf8")
}

export async function initSwarm(
  ctx: any,
  sessionID: string,
  opts?: { nameHint?: string; title?: string; depth?: number },
): Promise<string> {
  const title = truncateTitle(opts?.title ?? opts?.nameHint ?? "")
  const id = newId(opts?.nameHint ?? title)
  const now = Date.now()
  const depthRaw = Number(opts?.depth ?? 0)
  const state = {
    id,
    title,
    depth: Number.isFinite(depthRaw) && depthRaw > 0 ? Math.floor(depthRaw) : 0,
    status: "open",
    createdAt: new Date(now).toISOString(),
    coordinatorSessionID: String(sessionID || ""),
    lastSeq: 0,
    lastPostAt: now,
    lastNudgeAt: 0,
    projectHash: projectHash(ctx),
    members: {},
    cursors: {},
    postIds: {},
    doneSeqs: {},
  }
  await writeState(ctx, id, state)
  const dir = swarmDir(ctx, id)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(join(dir, "board.jsonl"), "", "utf8")
  return id
}

export function memberBySession(state: any, sessionID: string): { name: string; member: any } | undefined {
  if (!sessionID) return undefined
  for (const [name, member] of Object.entries(state?.members ?? {})) {
    if ((member as any)?.sessionID === sessionID) return { name, member: member as any }
  }
  return undefined
}

export function cursorOf(state: any, sessionID: string, boardMax?: number): number {
  if (!state || !sessionID) return 0
  if (!state.cursors || typeof state.cursors !== "object") state.cursors = {}
  const clamp = (value: number): number => {
    let clamped = Math.max(0, value)
    if (boardMax !== undefined && Number.isFinite(Number(boardMax))) {
      clamped = Math.min(clamped, Math.max(0, Number(boardMax)))
    }
    return clamped
  }
  const raw = state.cursors[sessionID]
  if (raw !== undefined && raw !== null && Number.isFinite(Number(raw))) {
    const clamped = clamp(Number(raw))
    if (clamped !== Number(raw)) state.cursors[sessionID] = clamped
    return clamped
  }
  const member = memberBySession(state, sessionID)?.member
  if (member && member.cursor !== undefined && member.cursor !== null && Number.isFinite(Number(member.cursor))) {
    const migrated = clamp(Number(member.cursor))
    state.cursors[sessionID] = migrated
    delete member.cursor
    return migrated
  }
  return 0
}

export function boardMaxOf(board: any[]): number {
  let max = 0
  for (const p of board ?? []) {
    const seq = Number(p?.seq)
    if (Number.isFinite(seq) && seq > max) max = seq
  }
  return max
}

export function lastWakeSeqOf(state: any, memberName: string, sessionID: string): number {
  const lastWakes = state?.lastWakes
  if (!lastWakes || typeof lastWakes !== "object") return 0
  for (const candidate of [memberName, sessionID]) {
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

export function effectiveStartSeq(state: any, sessionID: string, memberName?: string, maxSeq?: number): number {
  return Math.max(cursorOf(state, sessionID, maxSeq), lastWakeSeqOf(state, memberName || "", sessionID))
}

export function derivedMemberState(member: any, nowMs: number, stallMs: number): string {
  const storedStatus = String(member?.status || "")
  if (member?.killed || storedStatus === "killed") return "killed"
  if (storedStatus === "done" || storedStatus === "failed" || storedStatus === "pending" || storedStatus === "blocked")
    return storedStatus
  const lastSeenMs = timeMsOf(member?.lastSeenAt)
  const age = lastSeenMs ? Math.max(0, nowMs - lastSeenMs) : Number.POSITIVE_INFINITY
  if (age >= stallMs) return "stalled"
  if (age < 60000) return "working"
  return "idle"
}

export function timeMsOf(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const asNum = Number(value)
    if (Number.isFinite(asNum) && /^-?\d+(\.\d+)?$/.test(value.trim())) return asNum
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

export function isLiveMember(member: any): boolean {
  if (!member || !member.sessionID) return false
  if (member.killed) return false
  return member.status !== "killed" && member.status !== "failed" && member.status !== "pending" && member.status !== "done"
}

// Depth cap for swarm_create (scratch nesting): only live membership in a
// non-done swarm counts. A caller who is a live member of any open or
// closing swarm creates the next level down at the deepest such swarm
// depth + 1. Coordinating a swarm alone adds nothing: a caller who is
// only a coordinator (of any number of swarms) and a member nowhere starts
// a sibling top-level swarm at depth 0. A missing depth reads as 0. Pure
// over plain state objects so it can be stub-checked without storage.
export function createDepthForCaller(states: any[], callerSessionID: string): number {
  const caller = String(callerSessionID || "")
  if (!caller) return 0
  let deepest = -1
  for (const state of states ?? []) {
    if (!state || typeof state !== "object") continue
    if (String(state.status || "") === "done") continue
    let asLiveMember = false
    for (const member of Object.values(state.members ?? {}) as any[]) {
      if (member?.sessionID && String(member.sessionID) === caller && isLiveMember(member)) {
        asLiveMember = true
        break
      }
    }
    if (!asLiveMember) continue
    const raw = Number(state.depth ?? 0)
    const depth = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
    if (depth > deepest) deepest = depth
  }
  return deepest < 0 ? 0 : deepest + 1
}

// Single caller resolution. Coordinator check first, then member record.
// A live member is not killed and status is not killed, failed, done,
// pending or blocked. A non-live member record still returns the record
// and its memberId with role "none" and name null, so record-based
// checks (verifier, own post) can use member while sender checks use
// name or role. No record at all returns null name, memberId and member.
export function resolveCaller(
  state: any,
  sessionID: string,
): { role: "coordinator" | "member" | "none"; name: string | null; memberId: string | null; member: any } {
  const sid = String(sessionID || "")
  if (sid && sid === String(state?.coordinatorSessionID || "")) {
    return { role: "coordinator", name: "coordinator", memberId: null, member: null }
  }
  const found = sid ? memberBySession(state, sid) : undefined
  if (!found?.member) return { role: "none", name: null, memberId: null, member: null }
  const member = found.member
  const memberId = member.memberId ? String(member.memberId) : null
  if (
    member.killed ||
    member.status === "killed" ||
    member.status === "failed" ||
    member.status === "done" ||
    member.status === "pending" ||
    member.status === "blocked"
  ) {
    return { role: "none", name: null, memberId, member }
  }
  return { role: "member", name: found.name, memberId, member }
}

export function senderName(state: any, sessionID: string): string | undefined {
  return resolveCaller(state, sessionID).name ?? undefined
}

export function newMemberId(): string {
  return "m-" + randomBytes(4).toString("hex")
}

export function newMemberIdForState(state: any): string {
  const taken = new Set<string>()
  for (const member of Object.values(state?.members ?? {}) as any[]) {
    if (member?.memberId) taken.add(String(member.memberId))
  }
  let id = newMemberId()
  while (taken.has(id)) id = newMemberId()
  return id
}

export function cleanMemberName(value: unknown): string {
  return String(value ?? "").trim().replace(/^@/, "").trim()
}

function membersMapOf(input: any): Record<string, any> {
  if (!input || typeof input !== "object") return {}
  if (
    input.members &&
    typeof input.members === "object" &&
    ("coordinatorSessionID" in input || "lastSeq" in input || "status" in input)
  ) {
    return input.members
  }
  return input
}

export function normalizeDependsOn(membersInput: any, selfName: string, raw: unknown): { ok: true; dependsOn: string[] } | { ok: false; error: string } {
  const members = membersMapOf(membersInput)
  if (raw === undefined || raw === null) return { ok: true, dependsOn: [] }
  if (!Array.isArray(raw)) return { ok: false, error: "dependsOn must be an array of member names" }
  const deps: string[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (typeof entry !== "string") return { ok: false, error: "dependsOn entries must be member name strings" }
    const dep = cleanMemberName(entry)
    if (!dep) return { ok: false, error: "dependsOn entries must be non-empty member names" }
    if (seen.has(dep)) return { ok: false, error: `dependsOn contains duplicate member "${dep}"` }
    seen.add(dep)
    deps.push(dep)
  }
  const self = cleanMemberName(selfName)
  for (const dep of deps) {
    if (dep === self) return { ok: false, error: `dependsOn cannot include self "${self}"` }
    if (!(dep in members)) {
      return { ok: false, error: `dependsOn references unknown member "${dep}"` }
    }
  }
  if (wouldCreateCycle(members, self, deps)) {
    return { ok: false, error: `dependsOn would create a cycle involving "${self}"` }
  }
  return { ok: true, dependsOn: deps }
}

export function wouldCreateCycle(membersInput: any, selfName: string, dependsOn: string[]): boolean {
  const members = membersMapOf(membersInput)
  const graph = new Map<string, string[]>()
  for (const [name, memberValue] of Object.entries(members ?? {})) {
    const member = memberValue as any
    const edges = Array.isArray(member?.dependsOn)
      ? member.dependsOn.map((d: any) => cleanMemberName(d)).filter((d: string) => !!d)
      : []
    graph.set(name, edges)
  }
  graph.set(cleanMemberName(selfName), [...dependsOn])
  const color = new Map<string, number>()
  const visit = (node: string): boolean => {
    const state = color.get(node) || 0
    if (state === 1) return true
    if (state === 2) return false
    color.set(node, 1)
    for (const next of graph.get(node) ?? []) {
      if (visit(next)) return true
    }
    color.set(node, 2)
    return false
  }
  for (const node of graph.keys()) {
    if (visit(node)) return true
  }
  return false
}

export function isDoneText(text: unknown): boolean {
  return /^(@\S+\s+)*DONE\b/i.test(String(text ?? "").trim())
}

// Earliest DONE seq per member, persisted in state.doneSeqs so dependency
// checks are O(1) per dep instead of a board scan. Maintained in the post
// queue write (recordDonePost) and backfilled once from the board for
// pre-existing swarms (backfillDoneSeqs / ensureDoneSeqs).
export function hasDoneSeqs(state: any): boolean {
  return !!state && typeof state.doneSeqs === "object" && state.doneSeqs !== null && !Array.isArray(state.doneSeqs)
}

export function computeDoneSeqs(posts: any[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const p of posts ?? []) {
    const from = cleanMemberName(p?.from)
    if (!from || !isDoneText(p?.text)) continue
    const seq = Number(p?.seq)
    if (!Number.isFinite(seq)) continue
    if (out[from] === undefined || seq < out[from]) out[from] = seq
  }
  return out
}

export function recordDonePost(state: any, post: any): void {
  if (!hasDoneSeqs(state)) state.doneSeqs = {}
  const from = cleanMemberName(post?.from)
  const seq = Number(post?.seq)
  if (!from || !Number.isFinite(seq) || !isDoneText(post?.text)) return
  const current = state.doneSeqs[from]
  if (typeof current !== "number" || seq < current) state.doneSeqs[from] = seq
}

export function hasRecordedDone(state: any, name: unknown): boolean {
  const key = cleanMemberName(name)
  if (!key || !hasDoneSeqs(state)) return false
  const seq = state.doneSeqs[key]
  return typeof seq === "number" && Number.isFinite(seq)
}

// Repeat DONE predicate for the post queue: a member (not the coordinator)
// posting DONE-start text when a DONE seq is already recorded for its name.
// doneSeqs is keyed by name only, so generation scoping comes from clearing
// the entry when a failed member is replaced at a new generation (spawn
// finalize); the first DONE of a new generation therefore never matches.
export function isRepeatDone(state: any, senderIsMember: boolean, name: unknown, text: unknown): boolean {
  return !!senderIsMember && isDoneText(text) && hasRecordedDone(state, name)
}

export function clearDoneSeq(state: any, name: unknown): void {
  if (!state || typeof state !== "object") return
  // Seed the map when absent so a later board backfill cannot resurrect
  // the cleared entry from board history.
  if (!hasDoneSeqs(state)) state.doneSeqs = {}
  const key = cleanMemberName(name)
  if (key) delete state.doneSeqs[key]
}

export function backfillDoneSeqs(state: any, posts: any[]): boolean {
  if (!state || typeof state !== "object" || hasDoneSeqs(state)) return false
  state.doneSeqs = computeDoneSeqs(posts)
  return true
}

export async function ensureDoneSeqs(ctx: any, id: string, state: any): Promise<boolean> {
  if (!state || typeof state !== "object" || hasDoneSeqs(state)) return false
  return backfillDoneSeqs(state, await readBoard(ctx, id, state))
}

export function depSatisfaction(
  state: any,
  board: any[],
  depName: string,
): { satisfied: boolean; seq: number; snippet: string; viaStatus: boolean } {
  const dep = cleanMemberName(depName)
  let donePost: any
  for (const p of board ?? []) {
    if (cleanMemberName(p?.from) !== dep || !isDoneText(p?.text)) continue
    if (!donePost || Number(p?.seq || 0) < Number(donePost?.seq || 0)) donePost = p
  }
  if (donePost) {
    return {
      satisfied: true,
      seq: Number(donePost.seq) || 0,
      snippet: String(donePost.text ?? "").slice(0, 120),
      viaStatus: false,
    }
  }
  const member = state?.members?.[dep]
  if (member && member.status === "done") {
    return { satisfied: true, seq: Number(member.lastPostSeq || 0) || 0, snippet: "", viaStatus: true }
  }
  return { satisfied: false, seq: 0, snippet: "", viaStatus: false }
}

function depCheckFromMap(
  state: any,
  dep: string,
): { satisfied: boolean; seq: number; snippet: string; viaStatus: boolean } {
  const doneSeq = hasDoneSeqs(state) ? state.doneSeqs[dep] : undefined
  if (typeof doneSeq === "number" && Number.isFinite(doneSeq)) {
    return { satisfied: true, seq: doneSeq, snippet: "", viaStatus: false }
  }
  const member = state?.members?.[dep]
  if (member && member.status === "done") {
    return { satisfied: true, seq: Number(member.lastPostSeq || 0) || 0, snippet: "", viaStatus: true }
  }
  return { satisfied: false, seq: 0, snippet: "", viaStatus: false }
}

// Hot path: once doneSeqs is backfilled the map is authoritative (O(1) per
// dep, no board scan). The board scan remains only as a legacy fallback for
// callers that pass a board without a map on state.
function depCheck(
  state: any,
  board: any[] | undefined,
  dep: string,
): { satisfied: boolean; seq: number; snippet: string; viaStatus: boolean } {
  if (hasDoneSeqs(state)) return depCheckFromMap(state, dep)
  if (Array.isArray(board)) return depSatisfaction(state, board, dep)
  return depCheckFromMap(state, dep)
}

export function poolPrefixPattern(tokenRaw: unknown): RegExp | null {
  const token = cleanMemberName(tokenRaw)
  if (!token.endsWith("-*")) return null
  const prefix = token.slice(0, -1)
  if (!prefix) return null
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`^${escaped}\\d+$`)
}

export function mentionTokenMatchesMember(tokenRaw: unknown, memberName: string, member: any): boolean {
  const token = cleanMemberName(tokenRaw)
  if (!token) return false
  const name = cleanMemberName(memberName)
  if (token === name) return true
  if (member?.memberId && token === String(member.memberId)) return true
  if (member?.group && token === String(member.group)) return true
  const pattern = poolPrefixPattern(token)
  if (pattern && pattern.test(name)) return true
  return false
}

// Board read visibility: a caller sees the full post text only when it is
// the coordinator, a swarm-verifier member, the post author, or a member
// the post mentions (name, memberId, group, prefix token, or all). Every
// other post is shaped into a one-line digest by shapeBoardReadPost.
export function boardReadSeesFullPost(state: any, sessionID: string, post: any): boolean {
  const sid = String(sessionID || "")
  if (!sid || !state || !post || typeof post !== "object") return false
  if (sid === String(state.coordinatorSessionID || "")) return true
  const found = memberBySession(state, sid)
  if (!found?.member) return false
  if (String(found.member.agent || "") === "swarm-verifier") return true
  if (cleanMemberName(post.from) === cleanMemberName(found.name)) return true
  const mentions = Array.isArray(post.mentions) ? post.mentions : []
  for (const rawToken of mentions) {
    const token = cleanMemberName(rawToken)
    if (!token) continue
    if (token === "all") return true
    if (mentionTokenMatchesMember(token, found.name, found.member)) return true
  }
  return false
}

export function boardDigestPreview(text: unknown, contains?: string): string {
  const raw = String(text ?? "")
  const needle = typeof contains === "string" ? contains : ""
  if (needle) {
    const idx = raw.indexOf(needle)
    if (idx >= 0) {
      const start = Math.max(0, idx - 60)
      return raw.slice(start, start + 120).replace(/\r\n|\r|\n/g, " ")
    }
  }
  return raw.slice(0, 120).replace(/\r\n|\r|\n/g, " ")
}

export function shapeBoardReadPost(state: any, sessionID: string, post: any, contains?: string): any {
  if (boardReadSeesFullPost(state, sessionID, post)) return post
  const rawText = String(post?.text ?? "")
  const { text: _omittedText, ...rest } = post ?? {}
  return { ...rest, preview: boardDigestPreview(rawText, contains), digest: true, chars: rawText.length }
}

export type ResolvedMentionTarget = {
  name: string
  sessionID: string
  generation: number
  blocked: boolean
  memberId: string | null
  group: string | null
}

function mentionCandidate(state: any, memberName: string, member: any): ResolvedMentionTarget | undefined {
  if (!member) return undefined
  const sessionID = String(member.sessionID || "")
  if (!sessionID) return undefined
  if (
    member.killed ||
    member.status === "killed" ||
    member.status === "failed" ||
    member.status === "pending" ||
    member.status === "done"
  ) {
    return undefined
  }
  return {
    name: memberName,
    sessionID,
    generation: Number(member.generation || 0) || 0,
    blocked: member.status === "blocked",
    memberId: member.memberId || null,
    group: member.group ?? null,
  }
}

export function resolveMentionTargets(
  state: any,
  senderSessionID: any,
  mentions: any,
): { targets: ResolvedMentionTarget[]; unresolved: string[] } {
  if (Array.isArray(senderSessionID) && typeof mentions === "string") {
    const swapped = senderSessionID
    senderSessionID = mentions
    mentions = swapped
  }
  if (typeof mentions === "string") mentions = [mentions]
  if (!Array.isArray(mentions)) mentions = []
  const targets: ResolvedMentionTarget[] = []
  const seenSessions = new Set<string>()
  const unresolved: string[] = []
  const sender = String(senderSessionID || "")
  const members = state?.members ?? {}
  // One pass over members builds the memberId/group indexes every token
  // reuses, instead of rescanning all members per token type.
  const memberEntries = Object.entries(members) as Array<[string, any]>
  const byMemberId = new Map<string, string[]>()
  const byGroup = new Map<string, string[]>()
  for (const [memberName, member] of memberEntries) {
    if (member?.memberId) {
      const key = String(member.memberId)
      const list = byMemberId.get(key)
      if (list) list.push(memberName)
      else byMemberId.set(key, [memberName])
    }
    if (member?.group && isLiveMember(member)) {
      const key = String(member.group)
      const list = byGroup.get(key)
      if (list) list.push(memberName)
      else byGroup.set(key, [memberName])
    }
  }
  const pushTarget = (candidate: ResolvedMentionTarget | undefined) => {
    if (!candidate) return false
    if (candidate.sessionID === sender) return false
    if (seenSessions.has(candidate.sessionID)) return false
    seenSessions.add(candidate.sessionID)
    targets.push(candidate)
    return true
  }
  for (const rawToken of mentions ?? []) {
    const token = cleanMemberName(rawToken)
    if (!token) continue
    if (token === "all") {
      for (const [memberName, member] of memberEntries) {
        if (!isLiveMember(member)) continue
        pushTarget(mentionCandidate(state, memberName, member))
      }
      continue
    }
    if (token === "coordinator" || token === "swarm-coordinator") {
      const coordinatorSessionID = String(state?.coordinatorSessionID || "")
      if (!coordinatorSessionID) {
        unresolved.push(token)
        continue
      }
      if (coordinatorSessionID !== sender && !seenSessions.has(coordinatorSessionID)) {
        seenSessions.add(coordinatorSessionID)
        targets.push({
          name: "coordinator",
          sessionID: coordinatorSessionID,
          generation: 0,
          blocked: false,
          memberId: null,
          group: null,
        })
      }
      continue
    }
    let matchedAny = false
    let killedOnly = true
    const consider = (candidate: ResolvedMentionTarget | undefined, matched: boolean) => {
      if (matched) matchedAny = true
      if (candidate) {
        killedOnly = false
        pushTarget(candidate)
      }
    }
    const byName = members[token]
    if (byName) consider(mentionCandidate(state, token, byName), true)
    for (const memberName of byMemberId.get(token) ?? []) {
      if (memberName !== token) consider(mentionCandidate(state, memberName, members[memberName]), true)
    }
    for (const memberName of byGroup.get(token) ?? []) {
      consider(mentionCandidate(state, memberName, members[memberName]), true)
    }
    const poolPattern = poolPrefixPattern(token)
    if (poolPattern) {
      for (const [memberName, member] of memberEntries) {
        if (!poolPattern.test(memberName)) continue
        if (!isLiveMember(member)) continue
        consider(mentionCandidate(state, memberName, member), true)
      }
    }
    if (!matchedAny || killedOnly) unresolved.push(token)
  }
  return { targets, unresolved }
}

export function buildMemberRecord(...args: any[]): any {
  let opts: Record<string, any> = {}
  for (const arg of args) {
    if (!arg || typeof arg !== "object" || Array.isArray(arg)) continue
    if ("members" in arg && ("coordinatorSessionID" in arg || "lastSeq" in arg)) continue
    opts = { ...opts, ...arg }
  }
  const brief = String(opts.brief ?? "").slice(0, 20000)
  const now = Number(opts.pendingSince || opts.lastSeenAt || Date.now()) || Date.now()
  return {
    sessionID: String(opts.sessionID || ""),
    owner: String(opts.owner || ""),
    agent: String(opts.agent || ""),
    requestedAgent: String(opts.requestedAgent || ""),
    model: opts.model ?? null,
    requestedModel: opts.requestedModel ?? opts.model ?? null,
    brief,
    pendingBrief: String(opts.pendingBrief ?? brief),
    dependsOn: Array.isArray(opts.dependsOn) ? opts.dependsOn.map((d: any) => cleanMemberName(d)).filter((d: string) => !!d) : [],
    group: typeof opts.group === "string" && opts.group.trim() ? opts.group.trim() : null,
    memberId: typeof opts.memberId === "string" && opts.memberId ? opts.memberId : null,
    status: String(opts.status || "pending"),
    generation: Number(opts.generation || 0) || 1,
    killed: !!opts.killed,
    pendingSince: now,
    lastSeenAt: now,
    lastPostSeq: Number(opts.lastPostSeq || 0) || 0,
    modelApplied: !!opts.modelApplied,
    modelError: String(opts.modelError || ""),
  }
}

export function unsatisfiedDeps(state: any, board: any[] | undefined, depsOrMember: any): string[] {
  let deps: string[] = []
  if (Array.isArray(depsOrMember)) {
    deps = depsOrMember.map((d: any) => cleanMemberName(d)).filter((d: string) => !!d)
  } else if (typeof depsOrMember === "string") {
    const member = state?.members?.[cleanMemberName(depsOrMember)]
    deps = Array.isArray(member?.dependsOn) ? member.dependsOn.map((d: any) => cleanMemberName(d)).filter((d: string) => !!d) : []
  } else if (depsOrMember && typeof depsOrMember === "object") {
    deps = Array.isArray(depsOrMember.dependsOn)
      ? depsOrMember.dependsOn.map((d: any) => cleanMemberName(d)).filter((d: string) => !!d)
      : []
  }
  return deps.filter((dep: string) => !depCheck(state, board, dep).satisfied)
}

export type UnlockableMember = {
  name: string
  sessionID: string
  generation: number
  dependsOn: string[]
  pendingBrief: string
  summaryLines: string[]
  checks: Array<{ dep: string; satisfied: boolean; seq: number; snippet: string; viaStatus: boolean }>
  text: string
}

export function findUnlockable(state: any, board?: any[]): UnlockableMember[] {
  const out: UnlockableMember[] = []
  for (const [memberName, memberValue] of Object.entries(state?.members ?? {})) {
    const member = memberValue as any
    if (!member || member.status !== "blocked") continue
    const deps = Array.isArray(member.dependsOn)
      ? member.dependsOn.map((d: any) => cleanMemberName(d)).filter((d: string) => !!d)
      : []
    if (deps.length === 0) continue
    const checks = deps.map((dep: string) => ({ dep, ...depCheck(state, board, dep) }))
    if (!checks.every((c: any) => c.satisfied)) continue
    const summaryLines = checks.map((c: any) => `@${c.dep} DONE at seq ${c.seq}: ${c.snippet}`)
    const pendingBrief = String(member.pendingBrief ?? member.brief ?? "")
    out.push({
      name: memberName,
      sessionID: String(member.sessionID || ""),
      generation: Number(member.generation || 0) || 0,
      dependsOn: deps,
      pendingBrief,
      summaryLines,
      checks,
      text: `${pendingBrief}\n\nDependencies complete:\n${summaryLines.join("\n")}`,
    })
  }
  return out
}

function collectionCount(value: any): number {
  if (Array.isArray(value)) return value.length
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.floor(value))
  if (value && typeof value === "object") return Object.keys(value).length
  return 0
}

// Status attention reasons for one member, replicating the former inline
// status logic exactly, in order: deadlock, blockedBy, unread,
// pendingWakes, wakeFailures, stalled. stallMs comes from config(ctx),
// now is Date.now(), boardMax is boardMax(state), and blockedBy uses
// unsatisfiedDeps with no board (doneSeqs map or member status path).
// The stalled tag is the inline age check: age at or over stallMs, with
// no lastSeenAt counting as infinite age, regardless of stored status.
export function attentionReasons(ctx: any, state: any, name: unknown): string[] {
  const memberName = cleanMemberName(name)
  const memberObj = (state?.members?.[memberName] ?? {}) as any
  if (!memberName || !state?.members?.[memberName]) return []
  const stallMs = config(ctx).stallMs
  const now = Date.now()
  const boardMaxValue = boardMax(state)
  const effectiveCursor = cursorOf(state, String(memberObj.sessionID || ""), boardMaxValue)
  const lastSeenMs = timeMsOf(memberObj.lastSeenAt)
  const storedStatus = String(memberObj.status || "")
  const dependsOn: string[] = Array.isArray(memberObj.dependsOn)
    ? memberObj.dependsOn.map((d: any) => String(d).trim().replace(/^@/, "")).filter(Boolean)
    : []
  const depBlocked = storedStatus === "blocked"
  const blockedBy: string[] = unsatisfiedDeps(state, undefined, memberName)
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
  const reasons: string[] = []
  if (deadlock) reasons.push("deadlock")
  if (blockedBy.length > 0) reasons.push("blockedBy")
  if (unreadCount > 0) reasons.push("unread")
  if (collectionCount(state.pendingWakes) > 0) reasons.push("pendingWakes")
  if (collectionCount(state.wakeFailures) > 0) reasons.push("wakeFailures")
  if (ageForStall >= stallMs) reasons.push("stalled")
  return reasons
}

function buildExportMarkdown(state: any, board: any[]): string {
  const members = Object.entries(state.members ?? {}).map(([name, memberValue]: any) => {
    const m = (memberValue ?? {}) as any
    const live = !!m && !m.killed && (m.status === "running" || m.status === "pending")
    return `| ${name} | ${redactSessionID(m?.sessionID)} | ${m?.agent || ""} | ${m?.status || ""} | ${live ? "live" : "not live"} |`
  })
  const lines = [
    `# Swarm postmortem - ${state.id}`,
    "",
    `- Created: ${state.createdAt || ""}`,
    `- exportedAt: ${new Date().toISOString()}`,
    `- Status: ${state.status || ""}`,
    `- Last post: ${Number(state.lastSeq || 0)} at ${
      state.lastPostAt ? new Date(Number(state.lastPostAt)).toISOString() : "never"
    }`,
    `- Project hash: ${state.projectHash || ""}`,
    "",
    "## Members",
    "",
    "| Name | Session | Agent | Status | Live |",
    "| --- | --- | --- | --- | --- |",
    ...members,
    "",
    "## Board",
    "",
    ...board.map(
      (p: any) =>
        `### #${p.seq} ${p.from} ${new Date(Number(p.ts)).toISOString()}` +
        `${p.mentions?.length ? ` (mentions: ${p.mentions.map((m: string) => "@" + m).join(", ")})` : ""}\n\n${p.text}\n`,
    ),
  ]
  return lines.join("\n")
}

async function writeExportFile(
  ctx: any,
  id: string,
  state: any,
  board: any[],
): Promise<{ path: string; markdown: string }> {
  const markdown = buildExportMarkdown(state, board)
  const dir = swarmDir(ctx, id)
  await fs.mkdir(dir, { recursive: true })
  const path = join(dir, "report.md")
  await fs.writeFile(path, markdown, "utf8")
  return { path, markdown }
}

export async function exportSnapshot(ctx: any, id: string): Promise<{ path: string; markdown: string }> {
  return withQueue(id, async () => {
    const state = await readState(ctx, id)
    const board = await readBoard(ctx, id, state)
    return writeExportFile(ctx, id, state, board)
  })
}

export async function finalizeClose(ctx: any, id: string, state?: any): Promise<boolean> {
  const now = Date.now()
  if (!state || typeof state !== "object") state = await readState(ctx, id)
  if (state?.status !== "closing") return false
  const graceRaw = state.graceUntil ?? state.closeGraceUntil ?? state.closingUntil ?? state.graceEndsAt ?? 0
  const graceUntil = timeMsOf(graceRaw)
  if (now < graceUntil) return false
  state.status = "done"
  for (const member of Object.values(state.members ?? {}) as any[]) {
    if (member && !member.killed && member.status !== "killed") member.status = "done"
  }
  await writeState(ctx, id, state)
  return true
}
