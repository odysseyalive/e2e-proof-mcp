---
name: project-convert
description: Move a project off the old playwright-mcp server name. Use when a project's agents, settings, CLAUDE.md, AGENTS.md or skills still name mcp__playwright-mcp tools, or when asked to convert or update a project to e2e-proof-mcp.
---

# Convert a project to e2e-proof-mcp

1. The machine's own cut-over comes first: the e2e-proof-mcp installer removes the user-scope playwright-mcp registration, which this tool cannot see. If it has not run, say so before going on.
2. Call the `project_convert` tool with no mode (plan). Pass `project` only when the project is not this session's.
3. Show the user the table it returns exactly as returned, with any "BLOCKS APPLY", "Review by hand" or "Skipped" lines.
4. Ask whether to apply it. Apply only on an explicit yes: call `project_convert` with `mode: "apply"` and the plan id from that table.
5. If apply refuses because the project changed, run the plan again and show the new table. Never apply a plan the user has not seen.
6. Nothing is committed. Tell the user which files changed and where each backup is, and let them commit.
7. A deny or ask rule keeps its old name and gains the new one beside it; that is intended, not a leftover.
8. If the project has a `.claude/workforce/` folder, suggest recording the change through that project's `/workforce amend`.
