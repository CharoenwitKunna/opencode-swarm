/**
 * Shared tool helpers for opencode-swarm: tool options, result text,
 * error text and the permission assert wrapper. Leaf: no imports.
 */

export const TOOL_OPTIONS = { namespace: "swarm", codemode: true } as any

export function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function textResult(value: string): { content: string } {
  return { content: value }
}

export function okResult(payload: Record<string, any> = {}): { content: string } {
  const obj = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : { value: payload }
  return textResult(JSON.stringify({ ok: true, ...obj }, null, 2))
}

export function errResult(code: string, message: string): { content: string } {
  return textResult(
    JSON.stringify({ ok: false, error: { code, message: String(message || "error") } }, null, 2),
  )
}

export function errorCodeFor(message: string): string {
  const m = String(message || "")
  if (/not found/i.test(m)) return "not_found"
  if (/already exists/i.test(m)) return "duplicate"
  if (/stale/i.test(m)) return "stale"
  if (/not the coordinator|coordinator only|not .* (?:or a )?(?:live )?member of|permission/i.test(m))
    return "unauthorized"
  if (
    /is closing|already closing|already done|non-open|cannot post to|cannot spawn|only a closing or done|is done;|is closing;/.test(
      m,
    )
  )
    return "not_open"
  if (/wake failed|wake dispatch failed|brief wake/i.test(m)) return "wake_failed"
  return "invalid_input"
}

export function errFrom(e: unknown, prefix = ""): { content: string } {
  const message = `${prefix}${msg(e)}`
  return errResult(errorCodeFor(message), message)
}

/**
 * Permission-plus-envelope wrapper for tool handlers: asserts the given
 * action/resources, then runs fn and wraps its payload with okResult.
 * An assert denial maps to code "unauthorized" (same as the hand-written
 * assert blocks in the tool files). Any other thrown error maps through
 * errorCodeFor. Returns the same { content } envelope object okResult and
 * errResult produce, so tool execute handlers can return it directly.
 */
export async function withPermission(
  ctx: any,
  context: any,
  action: string,
  resources: string[] | undefined,
  fn: () => Promise<any> | any,
): Promise<{ content: string }> {
  try {
    await assertPermission(ctx, context, action, resources)
  } catch (e) {
    return errResult("unauthorized", msg(e))
  }
  try {
    return okResult(await fn())
  } catch (e) {
    const message = msg(e)
    return errResult(errorCodeFor(message), message)
  }
}

export async function assertPermission(
  ctx: any,
  c: any,
  action: string,
  resources?: string[],
): Promise<void> {
  const list = (Array.isArray(resources) ? resources.map((r) => String(r || "")).filter(Boolean) : []).filter(
    (r) => r !== "*",
  )
  await ctx.permission.assert({
    sessionID: String(c?.sessionID ?? ""),
    agent: c?.agent,
    action,
    resources: list.length ? list : ["*"],
    source: {
      type: "tool",
      messageID: String(c?.messageID ?? ""),
      id: String(c?.id ?? ""),
    },
  } as any)
}
