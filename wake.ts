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

// Wake delivery routes by target role. Coordinator targets keep the
// synthetic-first path: the model reads it as input, it is stored with type
// "synthetic" instead of "user", and it starts an idle agent (verified live:
// a synthetic-only wake restarted an idle swarm worker, which then posted to
// the board). Member targets get a normal queued prompt instead, so the wake
// appears as a regular user message in that member session. Delivery stays
// "queue" on both paths so a busy target finishes its current work before the
// wake lands. The synthetic path falls back to a queued prompt only when
// synthetic is not a function. A delivery throw is a failed wake; it
// propagates with no second attempt.
export async function wake(ctx: any, sessionID: string, text: string): Promise<void> {
  if (typeof ctx?.session?.synthetic === "function") {
    await ctx.session.synthetic({ sessionID, text, delivery: "queue" } as any)
    return
  }
  await ctx.session.prompt({ sessionID, text, delivery: "queue" } as any)
}

export async function wakeMember(ctx: any, sessionID: string, text: string): Promise<void> {
  await ctx.session.prompt({ sessionID, text, delivery: "queue" } as any)
}

export async function wakeRouted(
  ctx: any,
  sessionID: string,
  text: string,
  isCoordinator: boolean,
): Promise<void> {
  if (isCoordinator) {
    await wake(ctx, sessionID, text)
    return
  }
  await wakeMember(ctx, sessionID, text)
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
    let coordinatorSessionID = ""
    try {
      const liveState = await readState(ctx, swarmId)
      stillOpen = liveState?.status === "open"
      coordinatorSessionID = String(liveState?.coordinatorSessionID || "")
    } catch {
      stillOpen = false
    }
    if (!stillOpen) break
    const wakeText =
      `Swarm board: Post #${seq} from @${from} mentions you. ` +
      `Read new posts with swarm_board_read. ` +
      `wakeId:${swarmId}/${seq}/${target.name}/${target.generation ?? 0}`
    try {
      await wakeRouted(
        ctx,
        target.sessionID,
        wakeText,
        coordinatorSessionID !== "" && target.sessionID === coordinatorSessionID,
      )
      woken.push(target.name)
    } catch {
      failed.push(target.name)
    }
  }
  return { woken, failed }
}
