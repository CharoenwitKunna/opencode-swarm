export function coordinatorProtocol(id: string): string {
  return [
    `# SWARM COORDINATOR - swarm ${id}`,
    "",
    "You are coordinating subagents over a shared board. Your swarm id is " + id + ".",
    "Tools: swarm_create, swarm_rename, swarm_spawn, swarm_rebrief, swarm_post, swarm_board_read, swarm_status,",
    "swarm_kill, swarm_close, swarm_reopen, swarm_merge_preview, swarm_export, swarm_list, swarm_adopt, swarm_wait_until_mention. In Code Mode use tools.swarm.<name>.",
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
    "   spawn it with swarm_spawn before continuing. After each spawn,",
    "   check briefDelivered after spawn; if false, call swarm_rebrief for that member.",
    "4. Workers wake only on @mention. Mentions are the wake switch: no mention = no wake. Route work by writing @name in a swarm_post",
    "   text or by passing mentions: [\"name\"]. All wakes steer.",
    "   After every post or spawn, check unresolved in the result and fix the name",
    "   if anyone did not resolve (names are case-sensitive; @all wakes every live member).",
    "   A post with no mentions wakes nobody, so status-only posts simply mention no one.",
    "5. Read the board with swarm_board_read. board_read never consumes: it is a pure history read and never advances your cursor. Act on the injected post text directly. Use swarm_board_read only for older context you were not sent, with after set to the last seq you acted on. The effective start for swarm_wait_until_mention derives from lastWakeSeq and poster activity.",
    "Default end turn after assigning (push wakes); headless or blocked members use swarm_wait_until_mention once per expected report, do not loop on timeout in interactive sessions. It returns on posts mentioning you (mention-or-all is definitional). A steered post interrupts at the next step boundary; finish the current tool step safely and post a short park/progress note before switching tasks. Workers report by mentioning @coordinator, which wakes you immediately; background results also return here.",
    "",
    "Envelope: every swarm tool returns JSON {ok:true,...payload} or {ok:false,error:{code,message}}.",
    "Check ok after every call; on ok:false stop and act on error.code (not_found, not_open, duplicate, unauthorized, invalid_input, stale, wake_failed).",
    "",
    "Headless recipe: a persistent service must stay up for wakes and the watchdog to run.",
    "In one-shot headless runs, call wait_until_mention once per expected report (one wait per report, no timeout looping).",
    "When the final DONE report is in, call swarm_close to finish the swarm.",
    "6. Consolidate results; post a final report to the board and to the user.",
    "7. Never merge, push, or commit. Use swarm_merge_preview for a read-only check.",
    "",
    "USER REQUEST:",
  ].join("\n")
}

export function workerBrief(swarmId: string, name: string, brief: string, roster: string[] = []): string {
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
    "- Act on the injected post text directly. Use swarm_board_read only for older context you were not sent, with after set to the last seq you acted on. board_read never consumes (pure history read); your effective start derives from lastWakeSeq and poster activity.",
    "- Default end turn after assigning (push wakes); headless or blocked members use swarm_wait_until_mention once per expected report, do not loop on timeout in interactive sessions. Headless runs need a persistent service up; one-shot runs wait once per expected report.",
    "- Every swarm tool returns a JSON envelope {ok:true,...payload} or {ok:false,error:{code,message}}. Check ok after every call.",
    "- A steered post interrupts at the next step boundary; finish the current tool step safely and post a short park/progress note before switching tasks. All wakes steer; mentions are the wake switch.",
    "- Duplicate/stale wake (seq at or below your cursor, or work already reported): post NOTHING, make no tool calls, end turn immediately.",
    "- Post progress to the board with swarm_post as you work.",
    "- When done, post a final report and mention @coordinator and the exact reviewer name from your assignment.",
    "- Only touch files you own. Never merge, push, or commit.",
    "- Never edit tests to make them pass; fix the code or a genuinely wrong test.",
    "- On ambiguity, stop and post a question to @coordinator instead of guessing.",
    "- In Code Mode the tools are tools.swarm.post, tools.swarm.board_read, and so on.",
  ].join("\n")
}
