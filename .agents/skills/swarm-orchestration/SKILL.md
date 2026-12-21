---
name: swarm-orchestration
description: >-
  Project swarm playbook defining the 4-agent roster (architect, implementer,
  reviewer, qa-tester), workflow phases, file ownership rules, and per-role
  model routing preferences. Use when running /swarm, /teamwork, or coordinating
  multiple agents on this project.
---

# Project Swarm Orchestration Playbook

Use this playbook when coordinating multi-agent work on `unoriginal-files`.

## Team Roster & Model Preferences

Update the **Preferred Model** column below (and the matching `model:` field in
each `.agents/agents/<role>.md` file) to pin specific models per role:

| Role | Agent File | Preferred Model | Workspace Mode (in `/swarm`) |
| :--- | :--- | :--- | :--- |
| **Planner / Architect** | `.agents/agents/architect.md` | `Claude Opus 5.5 (Medium)` | `inherit` (read-only planning) |
| **Implementer / Builder** | `.agents/agents/implementer.md` | `Gemini Helium (Medium)` | `share` (isolated working copy for parallel edits) |
| **Code Reviewer / Auditor** | `.agents/agents/reviewer.md` | `Gemini Neon (Medium)` | `inherit` (read-only diff review) |
| **QA / Tester** | `.agents/agents/qa-tester.md` | `Gemini Neon (Medium)` | `share` or `inherit` (runs builds/tests) |

> **Important (`/swarm` behavior):** Workers spawned with `swarm(action="add", ...)`
> start fresh and do **not** automatically load `.agents/agents/<role>.md`. The
> coordinator **must** explicitly pass the role's model, workspace mode, and
> role file in every worker's `brief`.

## Coordinator Briefing Rules (Preventing Role Mix-ups)

When spawning workers in `/swarm`, follow these rules strictly:

1. **Always bind each worker to its role file:** Start every `brief` with:
   > `First, read .agents/agents/<role>.md and strictly follow its Role, Responsibilities, and Guardrails.`
2. **Use exact roster names and models from the table above:**
   - Spawn `architect`, `implementer` (or `implementer-1`, `implementer-2` for parallel tracks), `reviewer`, and `qa-tester`.
   - Call `swarm(action="models")` first if unsure whether a model name is available. If a preferred model is unavailable, state the fallback explicitly on the board — **never swap models across roles**.
3. **Enforce hard role boundaries in every brief:**
   - **`architect`**: Planning and specs ONLY. **MUST NOT** create or edit application code or test files.
   - **`implementer`**: Production code ONLY for its explicitly assigned files/directories. **MUST NOT** review/approve its own work or edit outside its assigned paths.
   - **`reviewer`**: Read-only diff review and security/AWS audit ONLY. **MUST NOT** edit code or run destructive commands.
   - **`qa-tester`**: Test files and running builds/tests ONLY. **MUST NOT** modify production application code (report failures back to the coordinator for `implementer` to fix).
4. **Enforce phase gating:** Do not start `implementer` until `architect` posts the spec and file-ownership map. Do not mark work complete until both `qa-tester` and `reviewer` report back.

## Standard Execution Flow

1. **Plan (`architect`)**: Inspect the repo, design the solution, and assign
   disjoint file ownership per task.
2. **Build (`implementer`)**: Execute tasks in parallel when file ownership does
   not overlap. Use `workspace: "share"` in `/swarm` for concurrent authors.
3. **Verify in Parallel (`qa-tester` + `reviewer`)**:
   - `qa-tester` writes and executes tests and verifies the build.
   - `reviewer` audits diffs for bugs, security issues, and `AGENTS.md` compliance.
4. **Fix & Re-verify**: Route any blockers back to `implementer`, then re-run
   `qa-tester` and `reviewer` until approved.
