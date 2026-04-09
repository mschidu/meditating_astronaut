# Plan: Improve `agent.js` Using Ideas From `claw-code`

## Goal
Upgrade the current `agent.js` from a minimal REPL with tool calls into a more reliable agent harness. The main lesson from `claw-code` is not "rewrite in Rust"; it is "treat the agent like a product surface with sessions, controls, diagnostics, and operational discipline."

## Current state in this repo
- `agent.js` is a single-process chat loop with in-memory history.
- `tools.js` exposes raw local tools with limited policy and no structured permission model.
- There is no persistent session store, no config layer, no auth/provider abstraction, no health check, and no formal test harness.

## What `claw-code` does better

### 1. It has an operator surface, not just a prompt loop
`claw-code` exposes a real CLI with commands like `prompt`, `status`, `sandbox`, `agents`, `mcp`, `skills`, plus slash commands such as `/doctor`, `/status`, `/cost`, `/config`, `/session`, `/model`, `/permissions`, and `/export`.

For your repo, this means the biggest gap is operational control. Right now the only interface is "type prompt, get answer." That is too thin once the agent starts using tools, multiple providers, or persistent context.

### 2. It separates runtime concerns
`claw-code` clearly separates:
- provider/auth routing
- permission modes
- session persistence
- config resolution
- runtime diagnostics
- tool execution
- verification/parity harnesses

Your current version mixes everything into `agent.js` and `tools.js`. That is fine for learning, but it becomes fragile quickly.

### 3. It treats permissions as a first-class system
`claw-code` has explicit permission modes like `read-only`, `workspace-write`, and `danger-full-access`, plus permission enforcement and bash validation.

Your current `run_command` tool is effectively unconstrained. That is the highest-risk part of the design. Even for a personal agent, this should be formalized.

### 4. It treats sessions as durable artifacts
`claw-code` persists sessions under `.claw/sessions/` and supports resume flows.

Your `agent.js` loses all state on restart and keeps all live state in one mutable array. That limits usefulness and makes debugging harder.

### 5. It has diagnostics and reproducibility
The `/doctor` concept and the parity harness are high-value ideas. They reduce guesswork and make failures explainable.

Your current repo has no standard preflight check and no deterministic test flow for multi-tool turns.

## What to borrow first

### Priority 1: Add an actual runtime shell around the agent
Add local commands beyond `/context`:
- `/doctor`
- `/status`
- `/session`
- `/model`
- `/permissions`
- `/export`

Why first:
- This gives you observability immediately.
- It makes the agent debuggable without changing core model logic.
- It brings your REPL closer to a real harness.

### Priority 2: Add permission modes
Introduce a permission model for tools:
- `read-only`
- `workspace-write`
- `full-access`

Then classify tools:
- `read_file`, `scrape_webpage` -> read
- `write_file` -> write
- `run_command` -> conditional, with policy checks

Why first:
- This is the biggest safety improvement.
- It also makes future automation less risky.
- It gives you a clean way to decide when the agent must ask vs when it should act.

### Priority 3: Add persistent sessions
Store conversation state on disk in a project folder such as `.agent/sessions/`.

Session features to copy from `claw-code` conceptually:
- auto-save after each turn
- `resume latest`
- named sessions
- export/import transcript

Why first:
- This improves continuity more than any prompt tweak.
- It makes context management measurable across runs.

### Priority 4: Add config and provider abstraction
Move hardcoded values out of `agent.js`:
- base URL
- API key source
- model name
- context limit
- permission mode
- enabled tools

Config resolution should be layered:
- global config
- project config
- local override
- CLI/env override

Why first:
- Your current `baseURL: "http://localhost:8080/v1"` and `model: "gemma"` are too rigid.
- This makes the agent usable across local LLMs and hosted providers.

### Priority 5: Add a `doctor` preflight
`/doctor` should check:
- provider connectivity
- model availability
- writable paths
- Python bridge health
- Scrapling availability
- tool registry integrity
- context limit assumptions

Why first:
- It prevents opaque runtime failures.
- It is the most practical idea to borrow directly from `claw-code`.

### Priority 6: Replace ad hoc tooling with structured tool governance
Borrow the `claw-code` mindset, not its exact code:
- tool metadata with risk level
- allowed/blocked tools by mode
- explicit descriptions of side effects
- argument validation
- normalized error objects

Your current tool execution is still too raw. The agent should receive structured results like:
- `ok`
- `stdout`
- `stderr`
- `truncated`
- `exit_code`
- `risk_level`

### Priority 7: Add a lightweight parity/test harness
You do not need the full Rust parity harness, but you do need deterministic scenario tests for:
- no-tool answer
- single-tool turn
- multi-tool turn
- failed command
- permission denied
- truncated output
- session resume

Why first:
- Agent regressions are usually behavioral, not type errors.
- This gives you confidence when changing prompts or tools.

## What not to copy directly

### Multi-agent orchestration
`claw-code`’s philosophy is heavily about parallel agents, planning loops, and external coordination. That is useful later, but it is not the first upgrade for this repo.

Your current harness is still missing basics: sessions, permissions, config, diagnostics. Solve those before adding multiple agents.

### Rust-specific architecture
The value is the harness design, not the language. Rewriting `agent.js` in Rust now would be wasted motion.

## Recommended implementation order
1. Runtime commands: `/doctor`, `/status`, `/permissions`, `/model`, `/session`, `/export`
2. Permission modes and tool policy
3. Persistent on-disk sessions
4. Config files and env-based provider/model routing
5. Structured tool results and error schema
6. Deterministic harness tests
7. Optional: multi-agent/task orchestration

## Bottom line
To make the most out of `claw-code`, copy its harness discipline:
- explicit operations
- explicit permissions
- explicit sessions
- explicit diagnostics
- explicit config
- explicit testing

Do not copy its complexity all at once. For this repo, the highest-leverage move is turning `agent.js` from a chat loop into a small but disciplined local agent runtime.

## Progress Status

### Completed
- [x] Runtime shell basics
  - Implemented `/context`
  - Implemented `/session`
  - Implemented `/tools`
  - Implemented `/agents`
- [x] Persistent sessions
  - Auto-save after turns
  - Session list/new/resume/save
  - Session memory snapshots
- [x] Config and provider abstraction
  - Runtime config loader
  - File + env overrides
  - Model/provider/context settings moved out of hardcoded constants
- [x] Structured tool results
  - Normalized tool output schema in `tools.js`
- [x] Multi-agent orchestration foundation
  - Subagent spawn policy
  - Subagent result contract
  - Agent/session registry
  - Handoff package producer and consumer
  - Background subagent concurrency via `spawn_subagent`, `list_subagents`, `wait_subagent`
- [x] Context management foundation
  - Context meter
  - Session memory injection on resume
  - Automatic compaction near context pressure

### Not Completed
- [ ] Permission modes and tool policy
- [ ] `/doctor` preflight diagnostics
- [ ] Deterministic harness tests
- [ ] Full parity-style verification harness

## What Can Be Improved Next

### 1. `/doctor`
Add a real runtime diagnostic command to check:
- provider connectivity
- model availability
- config validity
- session store health
- Scrapling bridge health
- tool registry health

### 2. Better parent orchestration strategy
The runtime can spawn and wait on subagents, but the parent still depends on model judgment for coordination. Improve:
- when to fan out
- when to wait
- when to merge
- when to stop spawning

### 3. Better memory extraction
The memory schema is richer now, but still heuristic. Improve:
- stronger durable facts
- clearer decisions
- better unresolved-question extraction
- artifact summaries

### 4. More runtime commands
Still worth adding:
- `/doctor`
- `/model`
- `/status`
- `/export`

### 5. Tests
Add scenario tests for:
- config loading
- session save/resume
- compaction
- structured tool results
- subagent spawn/list/wait
- handoff correctness
