# Guidebook

## What This Is
This project is a local AI helper that can:
- talk with you
- use tools
- save sessions
- remember old work
- create helper agents

Think of it like this:
- the main agent is the team leader
- subagents are helpers
- sessions are notebooks
- tools are hands

## How To Start
Run:

```bash
node agent.js
```

You will see:

```text
• Runtime | ready
›
```

Type after the `›`.

## What The Colors Mean
- White: your prompt and the model’s final answer
- Cyan: runtime messages like thinking, tools, status, subagents

## What Happens When It Thinks
While the model is working, it shows:
- `• preparing`
- `• thinking`
- `• cooking`

When it finishes, it shows:
- `• done`

## What Sessions Mean
A session is like one notebook for one conversation.

The agent saves your work in:

```text
.agent/sessions/
```

This helps because if you stop and come back later, the agent can continue.

## Session Commands

### `/session`
Shows the current session info.

### `/session list`
Shows saved sessions.

### `/session new`
Starts a fresh session.

### `/session resume <session-id>`
Loads an old session.

### `/session save`
Forces a save right now.

### `/session handoff`
Creates a small package another agent can use without reading the full history.

## Context Command

### `/context`
Shows how much memory the current prompt is using.

Think of it like checking how full your school bag is.

## Tools Command

### `/tools`
Shows all tools the agent can use.

Right now the important ones are:
- `read_file`
- `write_file`
- `run_command`
- `scrape_webpage`
- `spawn_subagent`
- `list_subagents`
- `wait_subagent`

## Agent Commands

### `/agents`
Shows all agents.

### `/agents tree`
Shows the parent-helper tree.

### `/agents show <agent-id>`
Shows details for one agent.

This is useful when the main agent made helper agents and you want to inspect them.

## What Subagents Are
A subagent is a helper agent.

The main agent can decide:
- do the work itself
- give a small job to one helper
- give jobs to multiple helpers

This is good for splitting work.

## How Subagent Concurrency Works
Subagents can run in the background.

That means:
- the main agent can start helper 1
- then start helper 2
- then wait for results later

This makes the system faster for split tasks.

The runtime tools for this are:
- `spawn_subagent`
- `list_subagents`
- `wait_subagent`

## What Memory Snapshots Are
When a session gets large, the agent makes a smaller memory summary.

Think of it like:
- big notebook = full transcript
- small cheat sheet = memory snapshot

This helps the model keep going without stuffing the full history into the prompt every time.

## What Handoff Means
A handoff package is a small summary for another agent.

It includes things like:
- what the task is
- what was already learned
- what files were touched
- what still needs to be done

This is better than sending the full conversation again.

## What Structured Tool Results Mean
When tools run, they now return a neat result shape.

That result says things like:
- did it work
- what came out
- was it trimmed
- what command or file was used

This helps the main agent understand tool results more clearly.

## What Config Means
The runtime is not hardcoded anymore.

You can change:
- model name
- API/base URL
- context size
- prompt limits

Use:
- `agent.config.json`
- or environment variables

There is an example file:

```text
agent.config.example.json
```

## Simple Mental Model
- `agent.js` = brain and conversation loop
- `tools.js` = hands
- `session-store.js` = notebook
- `agent-registry.js` = class attendance sheet for agents
- `subagent-orchestration.js` = rules for helpers
- `runtime-config.js` = settings page

## What Is Still Missing
These are not done yet:
- `/doctor`
- tests
- permission system
- stronger memory extraction

## Best Commands To Remember

```text
/context
/tools
/session
/session list
/session resume <id>
/session handoff
/agents
/agents tree
/agents show <id>
```
