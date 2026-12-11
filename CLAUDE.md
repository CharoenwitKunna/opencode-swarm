@AGENTS.md

Claude-specific notes:

- This repo is an OpenCode V2 plugin, not a Claude Code plugin. Claude Code cannot load it. Treat it as reference architecture.
- If adapting these patterns into Claude Code subagents or agent teams, keep the dumb-down rules from AGENTS.md: mentions are the only wake switch, no polling loops, verifier gate before merge, no per-agent flags an agent might forget.
