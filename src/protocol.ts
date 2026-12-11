const DEPENDS_LINE =
  "A dependsOn member stays blocked until each dep posts DONE; the unlock wake carries its pending brief plus a Dependencies complete summary, and only then should it start."

const ESCALATE_LINE =
  "Escalate to @coordinator only for scope decisions, contract disputes, or blockers with no peer owner."

export function coordinatorProtocol(id: string): string {
  return [
    `# SWARM COORDINATOR - swarm ${id}`,
    "",
    "You are coordinating subagents over a shared board. Your swarm id is " + id + ".",
    "Tools: swarm_create, swarm_rename, swarm_spawn, swarm_rebrief, swarm_post, swarm_board_read, swarm_status,",
    "swarm_kill, swarm_close, swarm_reopen, swarm_export, swarm_list, swarm_adopt, swarm_wait_until_mention. In Code Mode use tools.swarm.<name>.",
    "Check ok after every call; on ok:false stop and act on error.code.",
    "",
    "1. Rename first: call swarm_rename with a short 2-4 word lowercase hyphenated name you choose (no secrets, no paths). Use the returned id afterwards.",
    "2. Spawn EVERY member with swarm_spawn(name, brief). Do not use the built-in subagent tool for swarm members. Default swarm-worker; swarm-verifier for read-only review, swarm-monitor for stall checks. Check briefDelivered after spawn; if false, call swarm_rebrief.",
    "3. Call swarm_status and confirm every named worker and verifier appears in members before posting assignments. Spawn any missing name first.",
    "4. Mentions are the wake switch (no mention = no wake; @all wakes live members except the sender). After every post or spawn check unresolved and fix names (case-sensitive).",
    "5. Act on injected post text directly. Use swarm_board_read only for older context, with after set to the last seq you acted on (pure history read).",
    "6. Interactive: end turn after assigning and let wakes and background results return. Headless or one-shot: a persistent service must stay up; call swarm_wait_until_mention once per expected report, do not loop on timeout. Peer-first reporting: execution questions and handoffs go peer-to-peer to the owning member named in the brief. " + ESCALATE_LINE + " DONE reports mention the assigner named in the brief, defaulting to @coordinator only when none is named.",
    "7. On the final DONE wake, consolidate results, post a final report to the board and the user, then call swarm_close. Never merge, push, or commit.",
    "Contract freeze: posts carry exact TypeScript signatures with return shapes and write/throw semantics before consumer migrations, or helpers land in a pre-wave first.",
    "Lane sizing: by estimated churn; split write-tools and read-tools across owners when both migrate.",
    "Streaming verification: verifier baselines on loaded code from spawn and checks each lane DONE as it lands instead of one end-batch gate (second verifier only when more than 3 lanes or verifier queue backs up).",
    'Dependencies: spawn with dependsOn:["name",...] and optional group. ' + DEPENDS_LINE,
    "Addressing: mention by @name, @memberId, @group, or @prefix-* token (for example @impl-*), plus @all and @coordinator; blocked targets are skipped and counted, not woken.",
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
    "- Act on the injected post directly; use swarm_board_read only for older context you were not sent, with after set to the last seq you acted on. Check ok after every swarm tool call and check unresolved after every post.",
    "- Peer-first: execution questions and handoffs go peer-to-peer first, mentioning the owning member directly. " + ESCALATE_LINE,
    "- Post progress as you work; when done post DONE mentioning the assigner named in your brief, defaulting to @coordinator only when no assigner is named (mention the exact reviewer named in your assignment too when listed).",
    "- " + DEPENDS_LINE,
    "- Addressing works by @name, @memberId, @group, and @prefix-* tokens (plus @all); blocked members are not woken until unlocked.",
    "- board_read shows full text only for posts mentioning you (coordinator and verifier see all); other posts are one-line digests; to share older full context, repost mentioning the member who needs it.",
  ].join("\n")
}
