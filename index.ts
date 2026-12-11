/**
 * opencode-swarm - OpenCode V2 board-based subagent coordination.
 *
 * Registers a native /swarm command and a namespaced, Code-Mode enabled tool
 * set (swarm_post, swarm_board_read, ...). Mentions are parsed by the plugin,
 * not left to the model: a post wakes every mentioned live member with a
 * queued synthetic message so the mention lands after that member's current
 * work without appearing as a user turn in its transcript.
 *
 * State lives in ctx.storage under swarm/<id>/state and swarm/<id>/board.
 * A readable JSONL mirror is written under stateRoot/<projectHash>/<id>/.
 */

import { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { promises as fs } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { coordinatorProtocol, workerBrief } from "./protocol.ts"

const execFileAsync = promisify(execFile)

function defaultStateRoot(): string {
  return join(homedir(), ".config", "opencode", "swarms")
}
const DEFAULT_STALL_MS = 300000
const WATCHDOG_MS = 15000
const TOOL_OPTIONS = { namespace: "swarm", codemode: true } as any

// Per-swarm mutation queue: serializes storage mutations for one swarm while
// letting different swarms proceed in parallel. Wake dispatch and other
// session calls happen after the queue is released.
const mutationQueues = new Map<string, Promise<void>>()
let sweepInFlight = false

function withQueue<T>(id: string, fn: () => Promise<T>): Promise<T> {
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

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function textResult(value: string): { content: string } {
  return { content: value }
}

function redactSessionID(sessionID: unknown): string {
  const sid = String(sessionID || "")
  if (!sid) return ""
  return `${sid.slice(0, 12)}...`
}

function config(ctx: any): { stateRoot: string; stallMs: number; maxMembers: number } {
  const opts = (ctx?.options ?? {}) as Record<string, any>
  const root = typeof opts.stateRoot === "string" && opts.stateRoot ? opts.stateRoot : defaultStateRoot()
  const stall = Number.isFinite(opts.stallMs) ? Number(opts.stallMs) : DEFAULT_STALL_MS
  const maxMembers = Number.isFinite(opts.maxMembers) ? Math.floor(Number(opts.maxMembers)) : 32
  return { stateRoot: root, stallMs: Math.max(1000, stall), maxMembers: Math.max(0, maxMembers) }
}

function projectHash(ctx: any): string {
  const directory = typeof ctx?.location?.directory === "string" ? ctx.location.directory : ""
  return createHash("sha256").update(directory).digest("hex").slice(0, 12)
}

function swarmDir(ctx: any, id: string): string {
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

function newId(nameHint?: string): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, "0")
  const ymd = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const hms = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `sw-${ymd}-${hms}-${slugify(nameHint)}-${randomBytes(8).toString("hex")}`
}

function titleFromPrompt(text: unknown): string {
  const collapsed = String(text ?? "").replace(/\s+/g, " ").trim()
  if (!collapsed) return ""
  return collapsed.split(" ").slice(0, 8).join(" ").slice(0, 200)
}

function truncateTitle(input: unknown): string {
  return String(input ?? "").slice(0, 200)
}

function splitModel(ref: string): any {
  const i = ref.indexOf("/")
  return i > 0 ? { providerID: ref.slice(0, i), id: ref.slice(i + 1) } : { providerID: "opencode", id: ref }
}

/** Plain @name tokens, ignoring the @ inside email-like strings. */
function parseMentions(text: string, explicit: any): string[] {
  const out = new Set<string>()
  if (Array.isArray(explicit)) {
    for (const m of explicit) if (typeof m === "string" && m.trim()) out.add(m.trim().replace(/^@/, ""))
  }
  const re = /(^|[^\w.])@([A-Za-z0-9_.-]+)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(text || ""))) out.add(match[2].replace(/[.,;:!?]+$/, ""))
  return [...out]
}

// ---------------------------------------------------------------------------
// durable state
// ---------------------------------------------------------------------------

async function readState(ctx: any, id: string): Promise<any> {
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

async function writeState(ctx: any, id: string, state: any): Promise<void> {
  await ctx.storage.set(`swarm/${id}/state`, state)
}

async function readBoard(ctx: any, id: string): Promise<any[]> {
  const value = await ctx.storage.get(`swarm/${id}/board`)
  return Array.isArray(value) ? (value as any[]) : []
}

async function writeBoard(ctx: any, id: string, posts: any[]): Promise<void> {
  await ctx.storage.set(`swarm/${id}/board`, posts)
}

async function mirrorPost(ctx: any, id: string, post: any): Promise<void> {
  const dir = swarmDir(ctx, id)
  await fs.mkdir(dir, { recursive: true })
  await fs.appendFile(join(dir, "board.jsonl"), JSON.stringify(post) + "\n", "utf8")
}

async function initSwarm(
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

// ---------------------------------------------------------------------------
// board resolution
// ---------------------------------------------------------------------------

function memberBySession(state: any, sessionID: string): { name: string; member: any } | undefined {
  if (!sessionID) return undefined
  for (const [name, member] of Object.entries(state?.members ?? {})) {
    if ((member as any)?.sessionID === sessionID) return { name, member: member as any }
  }
  return undefined
}

// Single cursor source, backed by state.cursors. A legacy member.cursor is
// migrated into state.cursors on first read; member.cursor is never written.
function cursorOf(state: any, sessionID: string, boardMax?: number): number {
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

function boardMaxOf(board: any[]): number {
  let max = 0
  for (const p of board ?? []) {
    const seq = Number(p?.seq)
    if (Number.isFinite(seq) && seq > max) max = seq
  }
  return max
}

function timeMsOf(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const asNum = Number(value)
    if (Number.isFinite(asNum) && /^-?\d+(\.\d+)?$/.test(value.trim())) return asNum
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

function isLiveMember(member: any): boolean {
  if (!member || !member.sessionID) return false
  if (member.killed) return false
  return member.status !== "killed" && member.status !== "failed" && member.status !== "pending" && member.status !== "done"
}

function senderName(state: any, sessionID: string): string | undefined {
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

function resolveTarget(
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

// Wake delivery: prefer a synthetic message. The model reads it as input, it
// is stored with type "synthetic" instead of "user", and it starts an idle
// agent (verified live: a synthetic-only wake restarted an idle swarm worker,
// which then posted to the board). Delivery stays "queue" so a busy member
// finishes its current work before the wake lands, same as the old prompt
// path. Fall back to a queued prompt only when synthetic is not a function.
// A synthetic throw is a failed wake; it propagates with no second attempt.
async function wake(ctx: any, sessionID: string, text: string): Promise<void> {
  if (typeof ctx?.session?.synthetic === "function") {
    await ctx.session.synthetic({ sessionID, text, delivery: "queue" } as any)
    return
  }
  await ctx.session.prompt({ sessionID, text, delivery: "queue" } as any)
}

async function assertPermission(ctx: any, c: any, action: string): Promise<void> {
  await ctx.permission.assert({
    sessionID: String(c?.sessionID ?? ""),
    agent: c?.agent,
    action,
    resources: ["*"],
    source: {
      type: "tool",
      messageID: String(c?.messageID ?? ""),
      id: String(c?.id ?? ""),
    },
  } as any)
}

function rosterOf(state: any): string[] {
  return Object.keys(state?.members ?? {})
}

async function writeExportSnapshot(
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

// ---------------------------------------------------------------------------
// watchdog
// ---------------------------------------------------------------------------

async function sweep(ctx: any, stallMs: number): Promise<void> {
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
        await wake(ctx, outcome.target.sessionID, wakeText)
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

// ---------------------------------------------------------------------------
// plugin
// ---------------------------------------------------------------------------

export default Plugin.define({
  id: "opencode-swarm",
  async setup(ctx: any) {
    await ctx.command.transform((editor: any) => {
      editor.add({
        name: "swarm",
        description: "Coordinate a swarm of subagents over a shared board with wake-on-mention.",
        async execute({ sessionID, prompt, delivery }: any) {
          try {
            const promptText = String(prompt?.text ?? "")
            const derivedTitle = titleFromPrompt(promptText)
            const id = await initSwarm(ctx, sessionID, { nameHint: derivedTitle, title: derivedTitle })
            const text = `${coordinatorProtocol(id)}\n\n${promptText}`
            await ctx.session.prompt({
              sessionID,
              text,
              files: prompt?.files,
              agents: prompt?.agents,
              skills: prompt?.skills,
              delivery,
            } as any)
          } catch (e) {
            // Log only. A second prompt submission would duplicate the request.
            console.error("[opencode-swarm] /swarm command failed:", msg(e))
          }
        },
      })
    })

    await ctx.tool.transform((editor: any) => {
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
              const created = (await ctx.session.create({
                parentID: reserve.parentID,
                agent,
                title: `swarm/${name}`,
                metadata: { swarmId, name },
              } as any)) as any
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
              await wake(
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
              await wake(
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
              for (const target of committed.targets) {
                let stillOpen = false
                try {
                  const liveState = await readState(ctx, swarmId)
                  stillOpen = liveState?.status === "open"
                } catch {
                  stillOpen = false
                }
                if (!stillOpen) break
                const wakeText =
                  `Swarm board: Post #${seq} from @${committed.from} mentions you. ` +
                  `Read new posts with swarm_board_read. ` +
                  `wakeId:${swarmId}/${seq}/${target.name}/${target.generation ?? 0}`
                try {
                  await wake(ctx, target.sessionID, wakeText)
                  woken.push(target.name)
                } catch {
                  failed.push(target.name)
                }
              }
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
        name: "board_read",
        description:
          "Read swarm board posts after a sequence number and advance the caller's cursor. peek:true reads without persisting. countOnly:true returns {count, latest, unread, cursor} with no posts and never advances or persists the cursor.",
        input: {
          type: "object",
          properties: {
            swarmId: { type: "string" },
            after: { type: "number" },
            limit: { type: "number" },
            peek: { type: "boolean" },
            countOnly: { type: "boolean" },
          },
          required: ["swarmId"],
          additionalProperties: false,
        },
        options: TOOL_OPTIONS,
        async execute(input: any, context: any) {
          await assertPermission(ctx, context, "swarm_board_read")
          try {
            const swarmId = String(input.swarmId || "")
            const sender = String(context?.sessionID || "")
            const peek = input.peek === true
            const countOnly = input.countOnly === true
            const rawLimit = Number.isFinite(input.limit) ? Number(input.limit) : 200
            const limit = Math.min(1000, Math.max(1, Math.floor(rawLimit)))
            const outcome: any = await withQueue(swarmId, async () => {
              const state = await readState(ctx, swarmId)
              const board = await readBoard(ctx, swarmId)
              const latest = boardMaxOf(board)
              const callerName = senderName(state, sender)
              if (!callerName) {
                return {
                  error: `swarm.board_read error: ${sender} is not the coordinator or a live member of ${swarmId}.`,
                }
              }
              const member = memberBySession(state, sender)
              const stored = cursorOf(state, sender, latest)
              if (countOnly) {
                const unreadCount = board.filter((p: any) => Number(p.seq) > stored).length
                return { count: board.length, latest, unread: unreadCount, cursor: stored }
              }
              const afterRaw = Number.isFinite(input.after) ? Number(input.after) : stored
              const after = Math.min(Math.max(0, afterRaw), latest)
              const matching = board.filter((p: any) => Number(p.seq) > after)
              const posts = matching.slice(0, limit)
              const hasMore = matching.length > posts.length
              const lastReturned = posts.length ? Math.max(...posts.map((p: any) => Number(p.seq))) : null
              // An empty result never moves the cursor backwards, but a
              // non-peek empty read still persists the clamped (repaired)
              // cursor. A non-empty result never moves it backwards.
              const computedCursor = lastReturned === null ? stored : Math.max(stored, lastReturned)
              const cursor = peek ? stored : computedCursor
              const unread = board.filter((p: any) => Number(p.seq) > cursor).length
              if (!peek) {
                state.cursors = state.cursors ?? {}
                state.cursors[sender] = computedCursor
                if (member) {
                  member.member.lastSeenAt = Date.now()
                  delete member.member.cursor
                }
                await writeState(ctx, swarmId, state)
              }
              return { posts, hasMore, latest, after, cursor, unread }
            })
            if (outcome?.error) return textResult(String(outcome.error))
            return textResult(JSON.stringify(outcome, null, 2))
          } catch (e) {
            return textResult(`swarm.board_read error: ${msg(e)}`)
          }
        },
      })

      editor.add({
        name: "wait",
        description:
          "Wait until board posts mentioning the caller appear, then return them. Does not advance the caller's cursor.",
        input: {
          type: "object",
          properties: {
            swarmId: { type: "string" },
            after: { type: "number" },
            timeoutMs: { type: "number" },
            mentionsMe: { type: "boolean" },
            from: { type: "string" },
            limit: { type: "number" },
          },
          required: ["swarmId"],
          additionalProperties: false,
        },
        options: TOOL_OPTIONS,
        async execute(input: any, context: any) {
          await assertPermission(ctx, context, "swarm_wait")
          try {
            const swarmId = String(input.swarmId || "")
            const caller = String(context?.sessionID || "")
            const timeoutMs = Number.isFinite(input.timeoutMs)
              ? Math.min(600000, Math.max(0, Math.floor(Number(input.timeoutMs))))
              : 60000
            const mentionsMe = input.mentionsMe !== false
            const fromFilter =
              typeof input.from === "string" ? input.from.trim().replace(/^@/, "") : ""
            const limit = Number.isFinite(input.limit)
              ? Math.min(1000, Math.max(1, Math.floor(Number(input.limit))))
              : 50
            const started = Date.now()
            let first = true
            while (true) {
              let state: any
              let board: any[] = []
              try {
                state = await readState(ctx, swarmId)
                board = await readBoard(ctx, swarmId)
              } catch (e) {
                if (first) return textResult(`swarm.wait error: ${msg(e)}`)
                return textResult(
                  JSON.stringify({ posts: [], latest: 0, timedOut: false, aborted: true }, null, 2),
                )
              }
              first = false
              const latest = boardMaxOf(board)
              const callerName = senderName(state, caller)
              if (!callerName) {
                return textResult(
                  `swarm.wait error: ${caller} is not the coordinator or a live member of ${swarmId}.`,
                )
              }
              const afterVal = Number.isFinite(input.after)
                ? Number(input.after)
                : cursorOf(state, caller, latest)
              let filtered = board.filter((p: any) => Number(p.seq) > afterVal)
              if (mentionsMe) {
                filtered = filtered.filter(
                  (p: any) =>
                    Array.isArray(p.mentions) &&
                    p.mentions.map((m: any) => String(m).replace(/^@/, "")).includes(callerName),
                )
              }
              if (fromFilter) {
                filtered = filtered.filter((p: any) => String(p.from || "") === fromFilter)
              }
              filtered = filtered.slice(0, limit)
              if (filtered.length) {
                return textResult(
                  JSON.stringify({ posts: filtered, latest, timedOut: false, aborted: false }, null, 2),
                )
              }
              if (state?.status !== "open") {
                return textResult(
                  JSON.stringify({ posts: [], latest, timedOut: false, aborted: true }, null, 2),
                )
              }
              if (Date.now() - started >= timeoutMs) {
                return textResult(
                  JSON.stringify({ posts: [], latest, timedOut: true, aborted: false }, null, 2),
                )
              }
              await new Promise((resolvePromise) => setTimeout(resolvePromise, 250))
            }
          } catch (e) {
            return textResult(`swarm.wait error: ${msg(e)}`)
          }
        },
      })

      editor.add({
        name: "status",
        description: "Return swarm state, registered members, last sequence number, and last post time.",
        input: {
          type: "object",
          properties: { swarmId: { type: "string" } },
          required: ["swarmId"],
          additionalProperties: false,
        },
        options: TOOL_OPTIONS,
        async execute(input: any, context: any) {
          await assertPermission(ctx, context, "swarm_status")
          try {
            const caller = String(context?.sessionID || "")
            const state = await readState(ctx, input.swarmId)
            if (!senderName(state, caller)) {
              return textResult(
                `swarm.status error: ${caller} is not the coordinator or a live member of ${String(input.swarmId || "")}.`,
              )
            }
            const board = await readBoard(ctx, input.swarmId)
            const boardMax = boardMaxOf(board)
            const lastSeq = Number(state.lastSeq || 0)
            const stallMs = config(ctx).stallMs
            const now = Date.now()
            const members: Record<string, any> = {}
            for (const [memberName, memberValue] of Object.entries(state.members ?? {})) {
              const memberObj = (memberValue ?? {}) as any
              const effectiveCursor = cursorOf(state, String(memberObj.sessionID || ""), boardMax)
              const lastSeenMs = timeMsOf(memberObj.lastSeenAt)
              const storedStatus = String(memberObj.status || "")
              let derived: string
              if (memberObj.killed || storedStatus === "killed") derived = "killed"
              else if (
                storedStatus === "done" ||
                storedStatus === "failed" ||
                storedStatus === "pending"
              ) {
                derived = storedStatus
              } else {
                const age = lastSeenMs ? Math.max(0, now - lastSeenMs) : Number.POSITIVE_INFINITY
                if (age >= stallMs) derived = "blocked"
                else if (age < 60000) derived = "working"
                else derived = "idle"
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
                unread: Math.max(0, boardMax - effectiveCursor),
                lastSeenAt: lastSeenMs ? new Date(lastSeenMs).toISOString() : null,
                lastPostSeq: Number(memberObj.lastPostSeq || 0),
                modelApplied: !!memberObj.modelApplied,
                modelError: String(memberObj.modelError || ""),
              }
            }
            return textResult(
              JSON.stringify(
                {
                  id: state.id,
                  title: state.title || "",
                  status: state.status,
                  projectHash: state.projectHash,
                  coordinatorSessionID: redactSessionID(state.coordinatorSessionID),
                  members,
                  lastSeq,
                  lastPostAt: state.lastPostAt ? new Date(Number(state.lastPostAt)).toISOString() : null,
                  boardMax,
                  seqMismatch: boardMax !== lastSeq,
                  coordinatorCursor: cursorOf(state, String(state.coordinatorSessionID || ""), boardMax),
                  stateDir: swarmDir(ctx, input.swarmId),
                },
                null,
                2,
              ),
            )
          } catch (e) {
            return textResult(`swarm.status error: ${msg(e)}`)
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
        name: "list",
        description: "List swarms for this project (state entries under swarm/), newest scan pagination handled internally.",
        input: {
          type: "object",
          properties: { status: { type: "string" } },
          additionalProperties: false,
        },
        options: TOOL_OPTIONS,
        async execute(input: any, context: any) {
          await assertPermission(ctx, context, "swarm_list")
          try {
            const wantedStatus = typeof input?.status === "string" && input.status ? input.status : ""
            const rawDir = typeof ctx?.location?.directory === "string" ? ctx.location.directory : ""
            const thisHash = projectHash(ctx)
            if (!rawDir || !thisHash) return textResult("[]")
            const out: Array<Record<string, any>> = []
            const seenIds = new Set<string>()
            let truncated = false
            let after: any = undefined
            let guard = 0
            while (guard++ < 1000) {
              const args: Record<string, any> = { prefix: "swarm/", limit: 100 }
              if (after !== undefined) args.after = after
              let result: any
              try {
                result = await ctx.storage.scan(args)
              } catch {
                truncated = true
                break
              }
              const entries: any[] = Array.isArray(result) ? result : (result?.entries ?? result?.items ?? [])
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
              let next: any = result?.next ?? result?.cursor ?? result?.nextCursor ?? result?.after
              if (next && typeof next === "object") next = next.after ?? next.cursor ?? next.next ?? undefined
              if (!next || next === after) break
              after = next
            }
            if (truncated) return textResult(JSON.stringify({ entries: out, truncated: true }, null, 2))
            return textResult(JSON.stringify(out, null, 2))
          } catch (e) {
            return textResult(`swarm.list error: ${msg(e)}`)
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

      editor.add({
        name: "merge_preview",
        description:
          "Git preview: status --short, diff --stat, and merge-tree --write-tree if branch given. --write-tree writes tree objects to the object database; working tree untouched. No merge, commit, or push.",
        input: {
          type: "object",
          properties: {
            repo: { type: "string" },
            branch: { type: "string" },
          },
          additionalProperties: false,
        },
        options: TOOL_OPTIONS,
        async execute(input: any, context: any) {
          await assertPermission(ctx, context, "swarm_merge_preview")
          const rawRepo = typeof input?.repo === "string" ? input.repo : ""
          const rawBranch = typeof input?.branch === "string" ? input.branch : ""
          if (rawRepo.trim().startsWith("-")) {
            return textResult(`swarm.merge_preview error: repo must not start with "-".`)
          }
          if (rawBranch.trim().startsWith("-")) {
            return textResult(`swarm.merge_preview error: branch must not start with "-".`)
          }
          const baseDir =
            typeof ctx?.location?.directory === "string" && ctx.location.directory
              ? ctx.location.directory
              : "."
          const resolvedBase = resolve(baseDir)
          const repo = resolve(resolvedBase, rawRepo || ".")
          const relToBase = relative(resolvedBase, repo)
          const insideBase =
            relToBase === "" ||
            (relToBase !== ".." && !relToBase.startsWith(`..${sep}`) && !isAbsolute(relToBase))
          if (!insideBase) {
            return textResult(
              `swarm.merge_preview error: repo "${repo}" is outside the project directory "${resolvedBase}".`,
            )
          }
          const gitPrefix = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.pager=cat"]
          const jobs: Array<{ label: string; args: string[] }> = [
            { label: "status", args: [...gitPrefix, "-C", repo, "status", "--short"] },
            { label: "diff", args: [...gitPrefix, "-C", repo, "diff", "--stat"] },
          ]
          if (rawBranch) {
            jobs.unshift({
              label: "merge-tree",
              args: [...gitPrefix, "-C", repo, "merge-tree", "--write-tree", "HEAD", rawBranch],
            })
          }
          const out: string[] = [
            "merge-preview: merge-tree --write-tree writes tree objects to the object database; working tree untouched. status and diff are read-only.",
          ]
          for (const job of jobs) {
            try {
              const { stdout, stderr } = await execFileAsync("git", job.args, {
                timeout: 30000,
                maxBuffer: 10 * 1024 * 1024,
              })
              out.push(`## ${job.label}\n${stdout}${stderr ? `\n(stderr) ${stderr}` : ""}`)
            } catch (e: any) {
              out.push(
                `## ${job.label} (exit ${e?.code ?? "?"})\n${e?.stdout ?? ""}${e?.stderr ?? ""}\nerror: ${msg(e)}`,
              )
            }
          }
          return textResult(out.join("\n\n"))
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
          await assertPermission(ctx, context, "swarm_export")
          try {
            const caller = String(context?.sessionID || "")
            const snap = await writeExportSnapshot(ctx, String(input.swarmId || ""), {
              coordinatorSessionID: caller,
            })
            if (!snap.ok) return textResult(snap.error)
            return textResult(`Postmortem written to ${snap.path}`)
          } catch (e) {
            return textResult(`swarm.export error: ${msg(e)}`)
          }
        },
      })
    })

    const timer = setInterval(() => {
      sweep(ctx, config(ctx).stallMs).catch(() => {})
    }, WATCHDOG_MS)
    ;(timer as any).unref?.()

    return async () => {
      clearInterval(timer)
    }
  },
})
