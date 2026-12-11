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
import { join } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

function defaultStateRoot(): string {
  return join(homedir(), ".config", "opencode", "swarms")
}
const DEFAULT_STALL_MS = 300000
const WATCHDOG_MS = 15000
const POLL_MS = 250
const MAX_WAIT_MS = 60000
const TOOL_OPTIONS = { namespace: "swarm", codemode: true } as any

// Per-swarm mutation queue: serializes storage mutations for one swarm while
// letting different swarms proceed in parallel. Wake dispatch and other
// session calls happen after the queue is released.
const mutationQueues = new Map<string, Promise<void>>()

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
function cursorOf(state: any, sessionID: string): number {
  if (!state || !sessionID) return 0
  if (!state.cursors || typeof state.cursors !== "object") state.cursors = {}
  const raw = state.cursors[sessionID]
  if (raw !== undefined && raw !== null && Number.isFinite(Number(raw))) return Number(raw)
  const member = memberBySession(state, sessionID)?.member
  if (member && member.cursor !== undefined && member.cursor !== null && Number.isFinite(Number(member.cursor))) {
    const migrated = Number(member.cursor)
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
  if (sessionID && sessionID === state?.coordinatorSessionID) return "coordinator"
  return memberBySession(state, sessionID)?.name
}

function resolveTarget(state: any, raw: string): { sessionID: string; killed: boolean } | undefined {
  const name = String(raw || "").replace(/^@/, "")
  if (name === "coordinator" || name === "swarm-coordinator") {
    return state?.coordinatorSessionID ? { sessionID: state.coordinatorSessionID, killed: false } : undefined
  }
  const m = state?.members?.[name]
  if (!m) return undefined
  const killed =
    !!m.killed || m.status === "killed" || m.status === "failed" || m.status === "pending" || m.status === "done"
  return { sessionID: m.sessionID, killed }
}

// Wake delivery: prefer a synthetic message. The model reads it as input, it
// is stored with type "synthetic" instead of "user", and it starts an idle
// agent (verified live: a synthetic-only wake restarted an idle swarm worker,
// which then posted to the board). Delivery stays "queue" so a busy member
// finishes its current work before the wake lands, same as the old prompt
// path. If ctx.session.synthetic is missing or throws, fall back to a queued
// prompt so a wake is never lost because of the delivery mechanism.
async function wake(ctx: any, sessionID: string, text: string): Promise<void> {
  if (typeof ctx?.session?.synthetic === "function") {
    try {
      await ctx.session.synthetic({ sessionID, text, delivery: "queue" } as any)
      return
    } catch {
      // Fall through to prompt delivery below.
    }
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

// ---------------------------------------------------------------------------
// protocol prompts
// ---------------------------------------------------------------------------

function coordinatorProtocol(id: string): string {
  return [
    `# SWARM COORDINATOR - swarm ${id}`,
    "",
    "You are coordinating subagents over a shared board. Your swarm id is " + id + ".",
    "Tools: swarm_create, swarm_rename, swarm_spawn, swarm_rebrief, swarm_post, swarm_board_read, swarm_status, swarm_wait,",
    "swarm_kill, swarm_close, swarm_merge_preview, swarm_export, swarm_list, swarm_adopt. In Code Mode use tools.swarm.<name>.",
    "",
    "Protocol:",
    "1. BEFORE spawning anyone, call swarm_rename (tools.swarm.rename) with a short",
    "   2-4 word lowercase hyphenated name YOU choose for this task (no secrets, no paths).",
    "   Use the returned id for everything after that.",
    "2. Spawn EVERY member with swarm_spawn(name, brief). Do not use the built-in",
    "   subagent tool for swarm members. Use swarm-worker by default,",
    "   swarm-verifier for read-only review, swarm-monitor for stall checks.",
    "3. Then call swarm_status and confirm every named worker and verifier",
    "   appears in members before posting assignments. If a name is missing,",
    "   spawn it with swarm_spawn before continuing.",
    "4. Workers wake only on @mention. Route work by writing @name in a swarm_post",
    "   text or by passing mentions: [\"name\"].",
    "   After every post or spawn, check unresolved in the result and fix the name",
    "   if anyone did not resolve (names are case-sensitive; @all wakes every live member).",
    "   For duplicate or status-only posts pass wake:false so nobody is re-woken.",
    "5. Read the board with swarm_board_read. Your cursor is tracked per session.",
    "6. Consolidate results; post a final report to the board and to the user.",
    "7. Never merge, push, or commit. Use swarm_merge_preview for a read-only check.",
    "",
    "USER REQUEST:",
  ].join("\n")
}

function workerBrief(swarmId: string, name: string, brief: string, roster: string[] = []): string {
  const rosterLines = ["- @coordinator"]
  for (const memberName of roster ?? []) {
    const clean = String(memberName || "").trim().replace(/^@/, "")
    if (!clean || clean === "coordinator" || clean === "swarm-coordinator") continue
    if (rosterLines.includes(`- @${clean}`)) continue
    rosterLines.push(`- @${clean}`)
  }
  return [
    `# SWARM WORKER - ${name} - swarm ${swarmId}`,
    "",
    String(brief || ""),
    "",
    "ROSTER (exact names, case-sensitive):",
    ...rosterLines,
    "",
    "BOARD PROTOCOL:",
    "- On wake, call swarm_board_read to fetch new posts. Your cursor is tracked.",
    "- Post progress to the board with swarm_post as you work.",
    "- When done, post a final report and mention @coordinator and the exact reviewer name from your assignment.",
    "- Only touch files you own. Never merge, push, or commit.",
    "- Never edit tests to make them pass; fix the code or a genuinely wrong test.",
    "- On ambiguity, stop and post a question to @coordinator instead of guessing.",
    "- In Code Mode the tools are tools.swarm.post, tools.swarm.board_read, and so on.",
  ].join("\n")
}

function rosterOf(state: any): string[] {
  return Object.keys(state?.members ?? {})
}

// ---------------------------------------------------------------------------
// watchdog
// ---------------------------------------------------------------------------

async function sweep(ctx: any, stallMs: number): Promise<void> {
  const result = await ctx.storage.scan({ prefix: "swarm/" })
  const now = Date.now()
  for (const entry of result?.entries ?? []) {
    if (!entry.key.endsWith("/state")) continue
    const id = entry.key.slice("swarm/".length, -"/state".length)
    let state: any
    try {
      state = await readState(ctx, id)
    } catch {
      continue
    }
    if (state?.status !== "open") continue
    // Stamp inside the per-swarm queue; dispatch the wake after releasing it.
    const target = await withQueue(id, async () => {
      const fresh = await readState(ctx, id)
      if (fresh?.status !== "open") return undefined
      const freshAnchor =
        Number(fresh.lastPostAt) > 0 ? Number(fresh.lastPostAt) : Date.parse(fresh.createdAt || "") || 0
      if (!freshAnchor || Date.now() - freshAnchor < stallMs) return undefined
      if (Number(fresh.lastNudgeAt || 0) >= freshAnchor) return undefined
      const resolved =
        resolveTarget(fresh, "monitor") ||
        resolveTarget(fresh, "swarm-monitor") ||
        resolveTarget(fresh, "coordinator")
      if (!resolved || resolved.killed || !resolved.sessionID) return undefined
      fresh.lastNudgeAt = Date.now()
      await writeState(ctx, id, fresh)
      return {
        sessionID: resolved.sessionID,
        idleMs: Math.round((Date.now() - freshAnchor) / 1000),
      }
    }).catch(() => undefined)
    if (!target) continue
    try {
      await wake(
        ctx,
        target.sessionID,
        `Swarm board: no activity in swarm ${id} for ${target.idleMs}s. ` +
          "Call swarm_status, identify the stalled member, and post one nudge. Do not do technical work.",
      )
    } catch {
      // A stale session must never break the watchdog for other swarms.
    }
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
            if (!nameRaw.trim()) return textResult("swarm.rename error: name is required")
            const title = truncateTitle(nameRaw)
            const outcome = await withQueue(oldId, async () => {
              const state = await readState(ctx, oldId)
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
            const requestedModel = input.model ?? null
            const callerSessionID = String(context?.sessionID || "")
            // Reserve: persist a pending record inside the queue before creating anything.
            const reserve = await withQueue(swarmId, async () => {
              const state = await readState(ctx, swarmId)
              if (state.status !== "open") {
                return { ok: false as const, error: `Swarm ${swarmId} is ${state.status}; cannot spawn.` }
              }
              const existing = state.members?.[name]
              if (existing && existing.status !== "failed") {
                return { ok: false as const, error: `Member ${name} already exists in ${swarmId}.` }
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
              const maxMembers = config(ctx).maxMembers
              const activeCount = Object.values(state.members ?? {}).filter(
                (m: any) => m?.status !== "failed",
              ).length
              if (!generationMatches || state.status !== "open" || activeCount > maxMembers) {
                let reason: string
                if (!generationMatches) reason = `member ${name} is no longer pending in ${swarmId}`
                else if (state.status !== "open") reason = `Swarm ${swarmId} is ${state.status}; cannot spawn ${name}.`
                else
                  reason = `swarm.spawn error: maxMembers limit (${maxMembers}) reached for ${swarmId}; cannot spawn ${name}.`
                if (generationMatches && member) {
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
              await wake(ctx, sessionID, workerBrief(swarmId, name, brief, finalize.roster))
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
                workerBrief(swarmId, name, String(member.brief || "").slice(0, 20000), rosterOf(state)),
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
                const targets: Array<{ name: string; sessionID: string }> = []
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
                      targets.push({ name: memberName, sessionID: sid })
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
                  targets.push({ name: mentionName, sessionID: target.sessionID })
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
                    targets: [] as Array<{ name: string; sessionID: string }>,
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
              const senderMember = memberBySession(state, sender)?.member
              if (senderMember) {
                senderMember.lastSeenAt = ts
                senderMember.lastPostSeq = seq
                delete senderMember.cursor
              }
              cursorOf(state, sender)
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
              const wakeText = `Swarm board: Post #${seq} from @${committed.from} mentions you. Read new posts with swarm_board_read.`
              for (const target of committed.targets) {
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
        description: "Read swarm board posts after a sequence number and advance the caller's cursor. peek:true reads without persisting.",
        input: {
          type: "object",
          properties: {
            swarmId: { type: "string" },
            after: { type: "number" },
            limit: { type: "number" },
            peek: { type: "boolean" },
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
            const rawLimit = Number.isFinite(input.limit) ? Number(input.limit) : 200
            const limit = Math.min(1000, Math.max(1, Math.floor(rawLimit)))
            const outcome = await withQueue(swarmId, async () => {
              const state = await readState(ctx, swarmId)
              const known = !!senderName(state, sender)
              const member = memberBySession(state, sender)
              const stored = cursorOf(state, sender)
              const board = await readBoard(ctx, swarmId)
              const latest = boardMaxOf(board)
              const afterRaw = Number.isFinite(input.after) ? Number(input.after) : stored
              const after = Math.min(Math.max(0, afterRaw), latest)
              const matching = board.filter((p: any) => Number(p.seq) > after)
              const posts = matching.slice(0, limit)
              const hasMore = matching.length > posts.length
              const lastReturned = posts.length ? Math.max(...posts.map((p: any) => Number(p.seq))) : null
              // An empty result never moves the cursor; a non-empty result
              // never moves it backwards.
              const computedCursor = lastReturned === null ? stored : Math.max(stored, lastReturned)
              const cursor = peek || !known ? stored : computedCursor
              const unread = board.filter((p: any) => Number(p.seq) > cursor).length
              if (!peek && known) {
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
            return textResult(JSON.stringify(outcome, null, 2))
          } catch (e) {
            return textResult(`swarm.board_read error: ${msg(e)}`)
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
            const state = await readState(ctx, input.swarmId)
            const board = await readBoard(ctx, input.swarmId)
            const boardMax = boardMaxOf(board)
            const lastSeq = Number(state.lastSeq || 0)
            const stallMs = config(ctx).stallMs
            const now = Date.now()
            const members: Record<string, any> = {}
            for (const [memberName, memberValue] of Object.entries(state.members ?? {})) {
              const memberObj = (memberValue ?? {}) as any
              const effectiveCursor = cursorOf(state, String(memberObj.sessionID || ""))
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
              } else if (lastSeenMs && now - lastSeenMs < 60000) derived = "working"
              else if (lastSeenMs && now - lastSeenMs < stallMs) derived = "idle"
              else derived = "blocked"
              members[memberName] = {
                sessionID: memberObj.sessionID || "",
                owner: memberObj.owner || "",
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
                  coordinatorSessionID: state.coordinatorSessionID,
                  members,
                  lastSeq,
                  lastPostAt: state.lastPostAt ? new Date(Number(state.lastPostAt)).toISOString() : null,
                  boardMax,
                  seqMismatch: boardMax !== lastSeq,
                  coordinatorCursor: cursorOf(state, String(state.coordinatorSessionID || "")),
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
        name: "wait",
        description: "Wait up to timeoutMs for new board posts after a sequence number.",
        input: {
          type: "object",
          properties: {
            swarmId: { type: "string" },
            after: { type: "number" },
            timeoutMs: { type: "number" },
          },
          required: ["swarmId"],
          additionalProperties: false,
        },
        options: TOOL_OPTIONS,
        async execute(input: any, context: any) {
          await assertPermission(ctx, context, "swarm_wait")
          try {
            const state = await readState(ctx, input.swarmId)
            const sender = String(context?.sessionID || "")
            const after = Number.isFinite(input.after) ? Number(input.after) : cursorOf(state, sender)
            // Stamp lastSeenAt on wait entry, inside the queue.
            await withQueue(String(input.swarmId || ""), async () => {
              const fresh = await readState(ctx, input.swarmId)
              const found = memberBySession(fresh, sender)
              if (found) {
                found.member.lastSeenAt = Date.now()
                delete found.member.cursor
                await writeState(ctx, input.swarmId, fresh)
              }
            }).catch(() => {})
            const timeout = Math.max(
              0,
              Math.min(MAX_WAIT_MS, Number.isFinite(input.timeoutMs) ? Number(input.timeoutMs) : 15000),
            )
            const start = Date.now()
            let board = await readBoard(ctx, input.swarmId)
            let posts = board.filter((p: any) => Number(p.seq) > after)
            while (!posts.length && Date.now() - start < timeout && !context?.signal?.aborted) {
              await new Promise((resolve) => setTimeout(resolve, POLL_MS))
              board = await readBoard(ctx, input.swarmId)
              posts = board.filter((p: any) => Number(p.seq) > after)
            }
            const latest = board.length ? Math.max(...board.map((p: any) => Number(p.seq))) : Number(state.lastSeq || 0)
            return textResult(JSON.stringify({ posts, latest, timedOut: !posts.length }, null, 2))
          } catch (e) {
            return textResult(`swarm.wait error: ${msg(e)}`)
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
            const outcome = await withQueue(swarmId, async () => {
              const state = await readState(ctx, swarmId)
              const member = state.members?.[name]
              if (!member) return { ok: false as const }
              member.killed = true
              member.status = "killed"
              delete member.cursor
              await writeState(ctx, swarmId, state)
              return { ok: true as const, sessionID: String(member.sessionID || "") }
            })
            if (!outcome.ok) return textResult(`swarm.kill error: member ${name} not found in ${swarmId}.`)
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
            await withQueue(swarmId, async () => {
              const state = await readState(ctx, swarmId)
              state.status = "done"
              state.lastNudgeAt = Date.now()
              for (const member of Object.values(state.members ?? {}) as any[]) {
                if (member && !member.killed && member.status !== "killed") member.status = "done"
              }
              await writeState(ctx, swarmId, state)
            })
            return textResult(`Swarm ${swarmId} marked done.`)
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
            const thisHash = projectHash(ctx)
            const out: Array<Record<string, any>> = []
            let after: any = undefined
            let guard = 0
            while (guard++ < 1000) {
              const args: Record<string, any> = { prefix: "swarm/", limit: 100 }
              if (after !== undefined) args.after = after
              const result: any = await ctx.storage.scan(args)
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
                out.push({
                  id: state.id || parsedId,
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
          properties: { swarmId: { type: "string" } },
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
            const summary = await withQueue(swarmId, async () => {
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
                coordinatorCursor: cursorOf(state, caller),
              }
            })
            return textResult(JSON.stringify(summary, null, 2))
          } catch (e) {
            return textResult(`swarm.adopt error: ${msg(e)}`)
          }
        },
      })

      editor.add({
        name: "merge_preview",
        description: "Read-only git preview: merge-tree (if branch given), status --short, and diff --stat. No merge, commit, or push.",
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
          const repo =
            typeof input?.repo === "string" && input.repo
              ? input.repo
              : typeof ctx?.location?.directory === "string"
                ? ctx.location.directory
                : "."
          const jobs: Array<{ label: string; args: string[] }> = [
            { label: "status", args: ["-C", repo, "status", "--short"] },
            { label: "diff", args: ["-C", repo, "diff", "--stat"] },
          ]
          if (typeof input?.branch === "string" && input.branch) {
            jobs.unshift({
              label: "merge-tree",
              args: ["-C", repo, "merge-tree", "--write-tree", "HEAD", input.branch],
            })
          }
          const out: string[] = []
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
            const state = await readState(ctx, input.swarmId)
            const board = await readBoard(ctx, input.swarmId)
            const members = Object.entries(state.members ?? {}).map(([name, m]: any) =>
              `| ${name} | ${m.sessionID} | ${m.agent || ""} | ${m.status || ""} | ${m.killed ? "killed" : "live"} |`,
            )
            const lines = [
              `# Swarm postmortem - ${state.id}`,
              "",
              `- Created: ${state.createdAt || ""}`,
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
            const dir = swarmDir(ctx, input.swarmId)
            await fs.mkdir(dir, { recursive: true })
            const path = join(dir, "report.md")
            await fs.writeFile(path, lines.join("\n"), "utf8")
            return textResult(`Postmortem written to ${path}`)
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
