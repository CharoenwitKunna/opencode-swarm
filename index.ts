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
import * as protocol from "./protocol.ts"
import * as store from "./store.ts"
import { msg } from "./tools-shared.ts"
import { registerReadTools } from "./tools-read.ts"
import { registerWriteTools } from "./tools-write.ts"
import { startWatchdog } from "./watchdog.ts"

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
            const derivedTitle = store.titleFromPrompt(promptText)
            const id = await store.initSwarm(ctx, sessionID, { nameHint: derivedTitle, title: derivedTitle })
            const text = `${protocol.coordinatorProtocol(id)}\n\n${promptText}`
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
