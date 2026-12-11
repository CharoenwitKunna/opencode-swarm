/**
 * Wake delivery for opencode-swarm: mention parsing, member resolution
 * re-exports, synthetic wake and the post wake dispatch loop.
 */

import { readState } from "./store.ts"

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

// Wake delivery: prefer a synthetic message. The model reads it as input, it
// is stored with type "synthetic" instead of "user", and it starts an idle
// agent (verified live: a synthetic-only wake restarted an idle swarm worker,
// which then posted to the board). Delivery stays "queue" so a busy member
// finishes its current work before the wake lands, same as the old prompt
// path. Fall back to a queued prompt only when synthetic is not a function.
// A synthetic throw is a failed wake; it propagates with no second attempt.
export async function wake(ctx: any, sessionID: string, text: string): Promise<void> {
  if (typeof ctx?.session?.synthetic === "function") {
    await ctx.session.synthetic({ sessionID, text, delivery: "queue" } as any)
    return
  }
  await ctx.session.prompt({ sessionID, text, delivery: "queue" } as any)
}

export async function wakePostTargets(
  ctx: any,
  swarmId: string,
  targets: Array<{ name: string; sessionID: string; generation: number }>,
  seq: number,
  from: string,
): Promise<{ woken: string[]; failed: string[] }> {
  const woken: string[] = []
  const failed: string[] = []
  for (const target of targets) {
    let stillOpen = false
    try {
      const liveState = await readState(ctx, swarmId)
      stillOpen = liveState?.status === "open"
    } catch {
      stillOpen = false
    }
    if (!stillOpen) break
    const wakeText =
      `Swarm board: Post #${seq} from @${from} mentions you. ` +
      `Read new posts with swarm_board_read. ` +
      `wakeId:${swarmId}/${seq}/${target.name}/${target.generation ?? 0}`
    try {
      await wake(ctx, target.sessionID, wakeText)
      woken.push(target.name)
    } catch {
      failed.push(target.name)
    }
  }
  return { woken, failed }
}
