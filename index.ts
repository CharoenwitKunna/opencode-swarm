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
import { coordinatorProtocol } from "./protocol.ts"
import { config, projectHash, swarmDir, truncateTitle, titleFromPrompt, newId, readState, writeState, readBoard, writeBoard, mirrorPost, initSwarm, withQueue, cursorOf, boardMaxOf, timeMsOf, isLiveMember, senderName, resolveTarget, memberBySession, redactSessionID, writeExportSnapshot, splitModel } from "./store.ts"
import { startWatchdog } from "./watchdog.ts"
import { assertPermission, msg, textResult, TOOL_OPTIONS } from "./tools-shared.ts"
import { registerWriteTools } from "./tools-write.ts"
import { registerReadTools } from "./tools-read.ts"



// Per-swarm mutation queue: serializes storage mutations for one swarm while
// letting different swarms proceed in parallel. Wake dispatch and other
// session calls happen after the queue is released.
























// Single cursor source, backed by state.cursors. A legacy member.cursor is
// migrated into state.cursors on first read; member.cursor is never written.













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
      registerWriteTools(ctx, editor)
      registerReadTools(ctx, editor)













    })

    return startWatchdog(ctx)
  },
})
