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

export async function readBoard(ctx: any, id: string): Promise<any[]> {
  const value = await ctx.storage.get(`swarm/${id}/board`)
  return Array.isArray(value) ? (value as any[]) : []
}

export async function writeBoard(ctx: any, id: string, posts: any[]): Promise<void> {
  await ctx.storage.set(`swarm/${id}/board`, posts)
}

export async function mirrorPost(ctx: any, id: string, post: any): Promise<void> {
  const dir = swarmDir(ctx, id)
  await fs.mkdir(dir, { recursive: true })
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
  }
  await writeState(ctx, id, state)
  await writeBoard(ctx, id, [])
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
    const board = await readBoard(ctx, id)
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
    const dir = swarmDir(ctx, id)
    await fs.mkdir(dir, { recursive: true })
    const path = join(dir, "report.md")
    await fs.writeFile(path, lines.join("\n"), "utf8")
    return { ok: true as const, path }
  })
}
