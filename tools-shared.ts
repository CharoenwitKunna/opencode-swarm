/**
 * Shared tool helpers for opencode-swarm: tool options, result text,
 * error text and the permission assert wrapper. Leaf: no imports.
 */

export const TOOL_OPTIONS = { namespace: "swarm", codemode: true } as any

export function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

export function textResult(value: string): { content: string } {
  return { content: value }
}

export async function assertPermission(ctx: any, c: any, action: string): Promise<void> {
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
