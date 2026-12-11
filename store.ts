/**
 * Durable swarm state for opencode-swarm: config, ids, storage keys,
 * board mirror, cursors and the export snapshot writer.
 * Node imports only.
 */

import { createHash, randomBytes } from "node:crypto"
import { promises as fs } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export function defaultStateRoot(): string {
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

export function slugify(input: unknown): string {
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

export function postKey(id: string, seq: number): string {
  return `swarm/${id}/post/${String(Math.floor(Number(seq) || 0)).padStart(10, "0")}`
}

export function boardMax(state: any): number {
  if (typeof state === "number" && Number.isFinite(state)) return Math.max(0, Math.floor(state))
  const lastSeq = Number(state?.lastSeq || 0)
  return Number.isFinite(lastSeq) && lastSeq > 0 ? Math.floor(lastSeq) : 0
}

async function storageRemove(ctx: any, key: string): Promise<void> {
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

async function scanAll(ctx: any, prefix: string): Promise<any[]> {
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
  opts?: { nameHint?: string; title?: string },
): Promise<string> {
  const title = truncateTitle(opts?.title ?? opts?.nameHint ?? "")
  const id = newId(opts?.nameHint ?? title)
  const now = Date.now()
  const state = {
    id,
    title,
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

export function senderName(state: any, sessionID: string): string | undefined {
  if (!sessionID) return undefined
  if (sessionID === state?.coordinatorSessionID) return "coordinator"
  const found = memberBySession(state, sessionID)
  if (!found?.member) return undefined
  const member = found.member
  if (
    member.killed ||
    member.status === "killed" ||
    member.status === "failed" ||
    member.status === "done" ||
    member.status === "pending"
  ) {
    return undefined
  }
  return found.name
}

export function resolveTarget(
  state: any,
  raw: string,
): { sessionID: string; killed: boolean; generation: number } | undefined {
  const name = String(raw || "").replace(/^@/, "")
  if (name === "coordinator" || name === "swarm-coordinator") {
    return state?.coordinatorSessionID
      ? { sessionID: state.coordinatorSessionID, killed: false, generation: 0 }
      : undefined
  }
  const m = state?.members?.[name]
  if (!m) return undefined
  const killed =
    !!m.killed || m.status === "killed" || m.status === "failed" || m.status === "pending" || m.status === "done"
  return { sessionID: m.sessionID, killed, generation: Number(m.generation || 0) || 0 }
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

export async function exportSnapshot(
  ctx: any,
  id: string,
  opts?: { coordinatorSessionID?: string; state?: any; board?: any[] },
): Promise<{ path: string; markdown: string }> {
  if (opts?.state && typeof opts.state === "object") {
    if (
      opts.coordinatorSessionID !== undefined &&
      String(opts.coordinatorSessionID || "") !== String(opts.state.coordinatorSessionID || "")
    ) {
      throw new Error(`swarm.export error: coordinator only; caller is not the coordinator of ${id}.`)
    }
    const board = Array.isArray(opts.board) ? opts.board : await readBoard(ctx, id, opts.state)
    return writeExportFile(ctx, id, opts.state, board)
  }
  return withQueue(id, async () => {
    const state = await readState(ctx, id)
    if (
      opts?.coordinatorSessionID !== undefined &&
      String(opts.coordinatorSessionID || "") !== String(state.coordinatorSessionID || "")
    ) {
      throw new Error(`swarm.export error: coordinator only; caller is not the coordinator of ${id}.`)
    }
    const board = await readBoard(ctx, id, state)
    return writeExportFile(ctx, id, state, board)
  })
}

export async function finalizeClose(ctx: any, id: string, stateOrNow?: any): Promise<boolean> {
  let now = Date.now()
  let state: any
  if (typeof stateOrNow === "number" && Number.isFinite(stateOrNow)) now = stateOrNow
  else if (stateOrNow && typeof stateOrNow === "object") state = stateOrNow
  if (!state) state = await readState(ctx, id)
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

export async function writeExportSnapshot(
  ctx: any,
  id: string,
  opts?: { coordinatorSessionID?: string },
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  return withQueue(id, async () => {
    const state = await readState(ctx, id)
    if (
      opts?.coordinatorSessionID !== undefined &&
      String(opts.coordinatorSessionID || "") !== String(state.coordinatorSessionID || "")
    ) {
      return {
        ok: false as const,
        error: `swarm.export error: coordinator only; caller is not the coordinator of ${id}.`,
      }
    }
    const board = await readBoard(ctx, id, state)
    const { path } = await writeExportFile(ctx, id, state, board)
    return { ok: true as const, path }
  })
}
