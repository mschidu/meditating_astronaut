import OpenAI from "openai";
import readline from "readline";
import { executeTool,getToolSummaries,tools } from "./tools.js"; 
import {
  attachSessionToAgent,
  getAgent,
  listAgents,
  listChildAgents,
  registerAgent,
  updateAgent,
} from "./agent-registry.js";
import {
  buildHandoffPackage,
  buildMemorySnapshot,
  createSession,
  listSessions,
  loadSession,
  saveSession,
} from "./session-store.js";
import {
  buildSubagentMessages,
  createAgentId,
  enforceSpawnPolicy,
  normalizeSubagentResult,
  validateSpawnRequest,
} from "./subagent-orchestration.js";
import { loadRuntimeConfig } from "./runtime-config.js";

const runtimeConfig = loadRuntimeConfig();
const MODEL_NAME = runtimeConfig.model.name;
const MODEL_BASE_URL = runtimeConfig.provider.baseURL;
const MODEL_API_KEY = runtimeConfig.provider.apiKey;
const client = new OpenAI({
  baseURL: MODEL_BASE_URL,
  apiKey: MODEL_API_KEY,
});

const MODEL_CONTEXT_TOKENS = runtimeConfig.model.contextWindowTokens;
const ESTIMATED_CHARS_PER_TOKEN = runtimeConfig.model.estimatedCharsPerToken;
const MAX_TOOL_RESULT_CHARS = runtimeConfig.prompt.maxToolResultChars;
const MAX_MESSAGE_CHARS = runtimeConfig.prompt.maxMessageChars;
const MAX_HISTORY_MESSAGES = runtimeConfig.prompt.maxHistoryMessages;
const COMPACT_HISTORY_MESSAGES = runtimeConfig.prompt.compactHistoryMessages;
const RESERVED_COMPLETION_TOKENS = runtimeConfig.prompt.reservedCompletionTokens;
const MAX_PROMPT_TOKENS = MODEL_CONTEXT_TOKENS - RESERVED_COMPLETION_TOKENS;
const COMPACTION_TRIGGER_RATIO = runtimeConfig.prompt.compactionTriggerRatio;
const MAIN_AGENT_ID = "agent-main";
const PROGRESS_STATES = ["preparing", "thinking", "cooking"];
const RESULT_PREVIEW_CHARS = 240;
const ANSI_RESET = "\x1b[0m";
const ANSI_CYAN = "\x1b[36m";
const ANSI_WHITE = "\x1b[37m";

function cyan(text) {
  return `${ANSI_CYAN}${text}${ANSI_RESET}`;
}

function white(text) {
  return `${ANSI_WHITE}${text}${ANSI_RESET}`;
}

function parseToolResult(rawValue) {
  try {
    const parsed = JSON.parse(String(rawValue));
    if (parsed && typeof parsed === "object" && "tool" in parsed && "ok" in parsed) {
      return parsed;
    }
  } catch {
    // Fall through to legacy/raw display.
  }

  return {
    ok: true,
    tool: "unknown",
    stdout: String(rawValue ?? ""),
    stderr: "",
    exit_code: 0,
    truncated: false,
    omitted_chars: 0,
    meta: {},
  };
}

function truncateText(value, maxChars) {
  const text = String(value ?? "");
  if (text.length <= maxChars) {
    return text;
  }

  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n[truncated ${omitted} characters]`;
}

function hasUsefulSessionMemory(memory) {
  return Boolean(
    memory &&
      (
        memory.session_summary ||
        memory.current_task ||
        (Array.isArray(memory.recent_tool_activity) && memory.recent_tool_activity.length > 0) ||
        (Array.isArray(memory.files_touched) && memory.files_touched.length > 0)
      )
  );
}

function buildSessionMemoryMessage(memory) {
  if (!hasUsefulSessionMemory(memory)) {
    return null;
  }

  const lines = [
    "Session memory snapshot from a previous or compacted run.",
    "Use this as background state. Prefer it over guessing, but let newer user messages override it.",
  ];

  if (memory.session_summary) {
    lines.push(`Summary: ${memory.session_summary}`);
  }

  if (memory.current_task) {
    lines.push(`Current task: ${memory.current_task}`);
  }

  if (memory.latest_assistant_response) {
    lines.push(`Latest assistant response: ${memory.latest_assistant_response}`);
  }

  if (Array.isArray(memory.open_tasks) && memory.open_tasks.length > 0) {
    lines.push(`Open tasks: ${memory.open_tasks.join(" | ")}`);
  }

  if (Array.isArray(memory.files_touched) && memory.files_touched.length > 0) {
    lines.push(`Files touched: ${memory.files_touched.join(", ")}`);
  }

  if (Array.isArray(memory.recent_tool_activity) && memory.recent_tool_activity.length > 0) {
    lines.push(
      `Recent tool activity: ${memory.recent_tool_activity
        .map((item) => item.preview)
        .join(" | ")}`
    );
  }

  return {
    role: "system",
    content: truncateText(lines.join("\n"), 4000),
  };
}

function getRecentMessagesByBudget(limitCount) {
  const recentMessages = [];
  const promptEnvelope = [SYSTEM_MESSAGE];
  const sessionMemoryMessage = sessionMemoryActive
    ? buildSessionMemoryMessage(currentSessionMemory)
    : null;

  if (sessionMemoryMessage) {
    promptEnvelope.push(sessionMemoryMessage);
  }

  let usedTokens = promptEnvelope.reduce(
    (sum, message) => sum + estimateMessageTokens(message),
    0
  );

  const transcriptMessages = transcriptHistory.slice(1);
  for (let index = transcriptMessages.length - 1; index >= 0; index -= 1) {
    const message = transcriptMessages[index];
    const nextCost = estimateMessageTokens(message);

    if (recentMessages.length >= limitCount) {
      break;
    }

    if (usedTokens + nextCost > MAX_PROMPT_TOKENS) {
      break;
    }

    recentMessages.unshift(message);
    usedTokens += nextCost;
  }

  return recentMessages;
}

function rebuildPromptMessages() {
  const nextMessages = [SYSTEM_MESSAGE];
  const sessionMemoryMessage = sessionMemoryActive
    ? buildSessionMemoryMessage(currentSessionMemory)
    : null;

  if (sessionMemoryMessage) {
    nextMessages.push(sessionMemoryMessage);
  }

  const recentMessages = getRecentMessagesByBudget(
    sessionMemoryActive ? COMPACT_HISTORY_MESSAGES : MAX_HISTORY_MESSAGES
  );
  nextMessages.push(...recentMessages);

  messages.length = 0;
  messages.push(...nextMessages);
}

function pruneMessages() {
  rebuildPromptMessages();
}

function estimateTokensFromText(value) {
  return Math.ceil(String(value ?? "").length / ESTIMATED_CHARS_PER_TOKEN);
}

function estimateMessageTokens(message) {
  let total = estimateTokensFromText(message.content);

  if (message.tool_calls) {
    for (const toolCall of message.tool_calls) {
      total += estimateTokensFromText(toolCall.function?.name);
      total += estimateTokensFromText(toolCall.function?.arguments);
    }
  }

  if (message.tool_call_id) {
    total += estimateTokensFromText(message.tool_call_id);
  }

  total += estimateTokensFromText(message.role);
  return total;
}

function estimateConversationTokens() {
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

function estimateTranscriptTokens() {
  return transcriptHistory.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

function logContextEstimate() {
  const estimatedUsed = estimateConversationTokens();
  const remaining = Math.max(MODEL_CONTEXT_TOKENS - estimatedUsed, 0);
  const percentUsed = ((estimatedUsed / MODEL_CONTEXT_TOKENS) * 100).toFixed(1);
  return {
    estimatedUsed,
    remaining,
    percentUsed,
  };
}

function printContextSummary() {
  const estimatedUsed = estimateConversationTokens();
  const remaining = Math.max(MODEL_CONTEXT_TOKENS - estimatedUsed, 0);
  const percentUsed = ((estimatedUsed / MODEL_CONTEXT_TOKENS) * 100).toFixed(1);
  const nonSystemMessages = Math.max(messages.length - 1, 0);
  const transcriptTokens = estimateTranscriptTokens();

  console.log("\nContext summary:");
  console.log(`- messages in memory: ${messages.length} total (${nonSystemMessages} non-system)`);
  console.log(`- estimated used: ${estimatedUsed}/${MODEL_CONTEXT_TOKENS} tokens (${percentUsed}%)`);
  console.log(`- estimated remaining: ${remaining} tokens`);
  console.log(`- full transcript estimate: ${transcriptTokens}/${MODEL_CONTEXT_TOKENS} tokens`);
  console.log(`- session memory active: ${sessionMemoryActive ? "yes" : "no"}`);
  console.log(`- estimation rule: ~1 token per ${ESTIMATED_CHARS_PER_TOKEN} characters\n`);
}

function logApiUsage(response) {
  if (!response.usage) {
    return null;
  }

  return {
    promptTokens: response.usage.prompt_tokens ?? "unknown",
    completionTokens: response.usage.completion_tokens ?? "unknown",
    totalTokens: response.usage.total_tokens ?? "unknown",
  };
}

function startProgressStatus() {
  let index = 0;
  process.stdout.write(cyan(`• ${PROGRESS_STATES[index]}`));

  const intervalId = setInterval(() => {
    index = (index + 1) % PROGRESS_STATES.length;
    process.stdout.write(`\r${cyan(`• ${PROGRESS_STATES[index]}   `)}`);
  }, 900);

  return () => {
    clearInterval(intervalId);
    process.stdout.write("\r");
    process.stdout.write(" ".repeat(40));
    process.stdout.write("\r");
  };
}

function logStatusLine(contextInfo, usageInfo) {
  const usageText = usageInfo
    ? `prompt ${usageInfo.promptTokens} | completion ${usageInfo.completionTokens} | total ${usageInfo.totalTokens}`
    : "usage unavailable";
  console.log(
    cyan(
      `• Status | context ${contextInfo.estimatedUsed}/${MODEL_CONTEXT_TOKENS} | ${contextInfo.percentUsed}% | remaining ${contextInfo.remaining} | ${usageText}`
    )
  );
}

function getRuntimeMetadata() {
  return {
    model: MODEL_NAME,
    base_url: MODEL_BASE_URL,
    context_window_tokens: MODEL_CONTEXT_TOKENS,
    estimated_chars_per_token: ESTIMATED_CHARS_PER_TOKEN,
  };
}

function replaceMessages(nextMessages) {
  messages.length = 0;
  messages.push(...nextMessages);
}

function replaceTranscript(nextTranscript) {
  transcriptHistory.length = 0;
  transcriptHistory.push(...nextTranscript);
  rebuildPromptMessages();
}

function appendMessage(message) {
  messages.push(message);
  transcriptHistory.push(message);
}

function compactSessionIfNeeded() {
  const transcriptTokens = estimateTranscriptTokens();
  const triggerThreshold = Math.floor(MODEL_CONTEXT_TOKENS * COMPACTION_TRIGGER_RATIO);

  if (transcriptTokens < triggerThreshold) {
    return false;
  }

  const wasActive = sessionMemoryActive;
  currentSessionMemory = buildMemorySnapshot(transcriptHistory);
  sessionMemoryActive = true;
  rebuildPromptMessages();
  persistCurrentSession();

  if (!wasActive) {
    console.log(
      `\n${cyan(`• Compaction | activated session memory | transcript ${transcriptTokens} tokens`)}\n`
    );
    return true;
  }

  return false;
}

function persistCurrentSession() {
  const saved = saveSession({
    sessionId: currentSession.id,
    sessionName: currentSession.name,
    messages: transcriptHistory,
    runtime: getRuntimeMetadata(),
  });
  if (sessionMemoryActive) {
    currentSessionMemory = saved.record.memory ?? currentSessionMemory;
  }
  currentSession = {
    id: saved.id,
    name: saved.name,
    path: saved.path,
  };
  updateAgent(MAIN_AGENT_ID, {
    session_id: currentSession.id,
    status: "running",
  });
}

function printCurrentSessionSummary() {
  const record = loadSession(currentSession.id);
  const updatedAt = record?.updated_at ?? "unknown";
  const messageCount = record?.stats?.message_count ?? transcriptHistory.length;
  console.log("\nSession summary:");
  console.log(`- id: ${currentSession.id}`);
  console.log(`- name: ${currentSession.name}`);
  console.log(`- path: ${currentSession.path}`);
  console.log(`- updated: ${updatedAt}`);
  console.log(`- messages: ${messageCount}\n`);
  console.log(`- memory injected into prompt: ${sessionMemoryActive ? "yes" : "no"}\n`);
}

function printSessionList() {
  const sessions = listSessions();
  if (sessions.length === 0) {
    console.log("\nNo saved sessions found.\n");
    return;
  }

  console.log("\nSaved sessions:");
  for (const session of sessions.slice(0, 10)) {
    console.log(
      `- ${session.id} | ${session.name} | updated ${session.updated_at} | messages ${session.message_count}`
    );
  }
  console.log("");
}

function printHandoffPackage() {
  const record = loadSession(currentSession.id);
  if (!record) {
    console.log("\nNo active session record found.\n");
    return;
  }

  const handoffPackage = buildHandoffPackage(record);
  console.log(`\n${JSON.stringify(handoffPackage, null, 2)}\n`);
}

function printToolList() {
  const summaries = getToolSummaries();
  console.log(`\n${cyan("• Tools")}`);
  for (const tool of summaries) {
    const required = tool.required.length > 0 ? tool.required.join(", ") : "none";
    console.log(cyan(`• ${tool.name} | required ${required} | ${tool.description}`));
  }
  console.log("");
}

function printAgentList() {
  const agents = listAgents();
  console.log(`\n${cyan("• Agents")}`);
  for (const agent of agents) {
    console.log(
      cyan(
        `• ${agent.id} | role ${agent.role || "unknown"} | status ${agent.status || "unknown"} | parent ${agent.parent_agent_id || "none"} | session ${agent.session_id || "none"}`
      )
    );
  }
  console.log("");
}

function printAgentTree(agentId = MAIN_AGENT_ID, indent = 0) {
  const agent = getAgent(agentId);
  if (!agent) {
    return;
  }

  const prefix = "  ".repeat(indent);
  console.log(
    cyan(
      `${prefix}• ${agent.id} | ${agent.role || "unknown"} | ${agent.status || "unknown"} | ${agent.current_action || "idle"}`
    )
  );
  for (const child of listChildAgents(agentId)) {
    printAgentTree(child.id, indent + 1);
  }
}

function printAgentDetails(agentId) {
  const agent = getAgent(agentId);
  if (!agent) {
    console.log(`\n${cyan(`• Agent | not found | ${agentId}`)}\n`);
    return;
  }

  console.log(`\n${cyan(`• Agent | ${agent.id}`)}`);
  for (const [key, value] of Object.entries(agent)) {
    console.log(cyan(`• ${key} | ${typeof value === "object" ? JSON.stringify(value) : value}`));
  }
  console.log("");
}

async function runAgentLoop({
  agentMeta,
  agentMessages,
  agentTranscript,
  runtimeContext,
}) {
  while (true) {
    updateAgent(agentMeta.id, {
      status: "running",
      current_action: "calling_model",
    });
    const response = await client.chat.completions.create({
      model: MODEL_NAME,
      messages: agentMessages,
      tools,
      tool_choice: "auto",
    });

    const msg = response.choices[0].message;
    agentMessages.push(msg);
    agentTranscript.push(msg);

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      updateAgent(agentMeta.id, {
        status: "completed",
        current_action: "completed",
        finished_at: new Date().toISOString(),
      });
      return msg.content || "";
    }

    for (const toolCall of msg.tool_calls) {
      const name = toolCall.function.name;
      const args = JSON.parse(toolCall.function.arguments);
      updateAgent(agentMeta.id, {
        current_action: `tool:${name}`,
      });
      const result = await executeTool(name, args, runtimeContext);

      agentMessages.push({
        role: "tool",
        tool_call_id: toolCall.id,
        content: String(result),
      });
      agentTranscript.push({
        role: "tool",
        tool_call_id: toolCall.id,
        content: String(result),
      });
    }
  }
}

function makeRuntimeContext(parentAgentMeta, handoffPackageOverride = null) {
  return {
    spawnSubagent: (subagentArgs) =>
      spawnSubagent(subagentArgs, parentAgentMeta, handoffPackageOverride),
    waitSubagent: ({ agent_id }) => waitForSubagent(agent_id),
    listSubagents: () => listSubagentsForParent(parentAgentMeta.id),
  };
}

async function spawnSubagent(args, parentAgentMeta, handoffPackageOverride = null) {
  const requestValidation = validateSpawnRequest(args);
  if (!requestValidation.ok) {
    return JSON.stringify({
      ok: false,
      error: requestValidation.reason,
    });
  }

  const policyResult = enforceSpawnPolicy({
    parentAgentId: parentAgentMeta.id,
    parentDepth: parentAgentMeta.depth,
  });
  if (!policyResult.ok) {
    return JSON.stringify({
      ok: false,
      error: policyResult.reason,
    });
  }

  const currentRecord = loadSession(currentSession.id);
  const handoffPackage =
    handoffPackageOverride || buildHandoffPackage(currentRecord);
  const childAgentId = createAgentId("subagent");
  const childAgentMeta = {
    id: childAgentId,
    parent_agent_id: parentAgentMeta.id,
    depth: parentAgentMeta.depth + 1,
    role: args.role || "general",
    status: "running",
    created_at: new Date().toISOString(),
    task: args.task,
  };
  registerAgent(childAgentMeta);
  console.log(
    cyan(
      `• Subagent | spawned | ${childAgentMeta.role} | ${childAgentId} | task ${truncateText(args.task, 120)}`
    )
  );

  const childMessages = buildSubagentMessages({
    handoffPackage,
    task: args.task,
    expectedOutput: args.expected_output,
    relevantContext: args.relevant_context,
    writeScope: args.write_scope,
    role: args.role || "general",
  });
  const childTranscript = [...childMessages];
  const childSession = createSession(
    childTranscript,
    {
      ...getRuntimeMetadata(),
      parent_agent_id: parentAgentMeta.id,
      delegated_task: args.task,
    },
    `subagent-${childAgentId}`
  );
  attachSessionToAgent({ agentId: childAgentId, sessionId: childSession.id });

  const runtimeContext = makeRuntimeContext(
    childAgentMeta,
    buildHandoffPackage({
      id: childSession.id,
      name: `subagent-${childAgentId}`,
      updated_at: new Date().toISOString(),
      runtime: {
        ...getRuntimeMetadata(),
        parent_agent_id: parentAgentMeta.id,
        delegated_task: args.task,
      },
      memory: buildMemorySnapshot(childTranscript),
      transcript: childTranscript,
    })
  );

  const childRunPromise = (async () => {
    try {
      const rawResult = await runAgentLoop({
        agentMeta: childAgentMeta,
        agentMessages: childMessages,
        agentTranscript: childTranscript,
        runtimeContext,
      });
      saveSession({
        sessionId: childSession.id,
        sessionName: `subagent-${childAgentId}`,
        messages: childTranscript,
        runtime: {
          ...getRuntimeMetadata(),
          parent_agent_id: parentAgentMeta.id,
          delegated_task: args.task,
        },
      });

      const normalized = normalizeSubagentResult(rawResult);
      updateAgent(childAgentId, {
        status: normalized.status,
        current_action: normalized.status,
        result_summary: normalized.summary,
        files_touched: normalized.files_touched,
        open_questions: normalized.open_questions,
        next_action: normalized.next_action,
        finished_at: new Date().toISOString(),
        session_id: childSession.id,
      });
      console.log(
        cyan(
          `• Subagent | completed | ${childAgentId} | ${truncateText(normalized.summary || normalized.status, 160)}`
        )
      );
      return {
        ok: true,
        agent_id: childAgentId,
        session_id: childSession.id,
        result: normalized,
      };
    } catch (error) {
      updateAgent(childAgentId, {
        status: "blocked",
        current_action: "blocked",
        error: error.message,
        finished_at: new Date().toISOString(),
        session_id: childSession.id,
      });
      console.log(
        cyan(`• Subagent | blocked | ${childAgentId} | ${truncateText(error.message, 160)}`)
      );
      return {
        ok: false,
        agent_id: childAgentId,
        session_id: childSession.id,
        error: error.message,
      };
    }
  })();

  activeSubagentRuns.set(childAgentId, childRunPromise);

  return JSON.stringify({
    ok: true,
    tool: "spawn_subagent",
    stdout: JSON.stringify({
      status: "started",
      agent_id: childAgentId,
      session_id: childSession.id,
    }),
    stderr: "",
    exit_code: 0,
    truncated: false,
    omitted_chars: 0,
    meta: {
      agent_id: childAgentId,
      session_id: childSession.id,
      status: "started",
    },
  });
}

async function waitForSubagent(agentId) {
  const pending = activeSubagentRuns.get(agentId);
  if (!pending) {
    const agent = getAgent(agentId);
    if (!agent) {
      return JSON.stringify({
        ok: false,
        tool: "wait_subagent",
        stdout: "",
        stderr: `Unknown subagent: ${agentId}`,
        exit_code: 1,
        truncated: false,
        omitted_chars: 0,
        meta: {},
      });
    }

    return JSON.stringify({
      ok: true,
      tool: "wait_subagent",
      stdout: JSON.stringify({
        status: agent.status || "unknown",
        agent_id: agent.id,
        session_id: agent.session_id || null,
        result_summary: agent.result_summary || "",
      }),
      stderr: "",
      exit_code: 0,
      truncated: false,
      omitted_chars: 0,
      meta: {
        agent_id: agent.id,
        status: agent.status || "unknown",
      },
    });
  }

  const result = await pending;
  activeSubagentRuns.delete(agentId);
  return JSON.stringify({
    ok: Boolean(result.ok),
    tool: "wait_subagent",
    stdout: JSON.stringify(result),
    stderr: result.ok ? "" : result.error || "",
    exit_code: result.ok ? 0 : 1,
    truncated: false,
    omitted_chars: 0,
    meta: {
      agent_id: agentId,
      status: result.ok ? "completed" : "blocked",
    },
  });
}

function listSubagentsForParent(parentAgentId) {
  const subagents = listChildAgents(parentAgentId).map((agent) => ({
    id: agent.id,
    role: agent.role || "unknown",
    status: agent.status || "unknown",
    current_action: agent.current_action || "idle",
    session_id: agent.session_id || null,
    result_summary: agent.result_summary || "",
  }));
  return JSON.stringify({
    ok: true,
    tool: "list_subagents",
    stdout: JSON.stringify(subagents),
    stderr: "",
    exit_code: 0,
    truncated: false,
    omitted_chars: 0,
    meta: {
      parent_agent_id: parentAgentId,
      count: subagents.length,
    },
  });
}

function startNewSession() {
  sessionMemoryActive = false;
  currentSessionMemory = null;
  replaceTranscript([SYSTEM_MESSAGE]);
  const created = createSession(transcriptHistory, getRuntimeMetadata());
  currentSession = {
    id: created.id,
    name: created.name,
    path: created.path,
  };
  attachSessionToAgent({ agentId: MAIN_AGENT_ID, sessionId: currentSession.id });
  console.log(`\nStarted new session: ${currentSession.id}\n`);
}

function resumeSession(sessionId) {
  const record = loadSession(sessionId);
  if (!record) {
    console.log(`\nSession not found: ${sessionId}\n`);
    return;
  }

  currentSessionMemory = record.memory ?? null;
  sessionMemoryActive = hasUsefulSessionMemory(currentSessionMemory);
  replaceTranscript(record.transcript?.length ? record.transcript : [SYSTEM_MESSAGE]);
  currentSession = {
    id: record.id,
    name: record.name,
    path: `${process.cwd()}/.agent/sessions/${record.id}.json`,
  };
  attachSessionToAgent({ agentId: MAIN_AGENT_ID, sessionId: currentSession.id });
  console.log(`\nResumed session: ${currentSession.id}\n`);
}

function handleSessionCommand(input) {
  const [_, action, ...rest] = input.trim().split(/\s+/);

  if (!action) {
    printCurrentSessionSummary();
    return true;
  }

  if (action === "save") {
    persistCurrentSession();
    console.log(`\nSession saved: ${currentSession.id}\n`);
    return true;
  }

  if (action === "list") {
    printSessionList();
    return true;
  }

  if (action === "new") {
    startNewSession();
    return true;
  }

  if (action === "resume") {
    const sessionId = rest[0];
    if (!sessionId) {
      console.log("\nUsage: /session resume <session-id>\n");
      return true;
    }
    resumeSession(sessionId);
    return true;
  }

  if (action === "handoff") {
    printHandoffPackage();
    return true;
  }

  console.log("\nUsage: /session [save|list|new|resume <session-id>|handoff]\n");
  return true;
}

function handleAgentsCommand(input) {
  const [_, action, ...rest] = input.trim().split(/\s+/);

  if (!action || action === "list") {
    printAgentList();
    return true;
  }

  if (action === "tree") {
    console.log("");
    printAgentTree();
    console.log("");
    return true;
  }

  if (action === "show") {
    const agentId = rest[0];
    if (!agentId) {
      console.log(`\n${cyan("• Usage | /agents show <agent-id>")}\n`);
      return true;
    }
    printAgentDetails(agentId);
    return true;
  }

  console.log(`\n${cyan("• Usage | /agents [list|tree|show <agent-id>]")}\n`);
  return true;
}

// --- AGENT LOOP ---
const SYSTEM_MESSAGE = {
  role: "system",
  content: "You are an autonomous assistant with access to tools. Use tools proactively when they help answer the user. Do not ask for permission to use a tool when one is already available. Never ask whether to use run_command; if it would help, use it directly. If a generic page scrape is insufficient, use search-oriented commands or more targeted tool calls directly and then summarize the findings. Prefer specific searches over scraping broad listing pages. After using tools, return concise findings instead of narrating a plan. Only ask the user a question when a real ambiguity blocks execution. Use spawn_subagent only for bounded, well-specified subtasks that can be delegated cleanly. Do not spawn a subagent for short direct answers, trivial tool calls, or when the task is too vague to assign precisely. When you delegate, specify the task clearly, define the expected output, and keep the delegated scope narrow. You may spawn multiple subagents before waiting on them. Use list_subagents to inspect active children and wait_subagent to collect a specific child result when needed."
};
const messages = [SYSTEM_MESSAGE];
const transcriptHistory = [SYSTEM_MESSAGE];
let currentSessionMemory = null;
let sessionMemoryActive = false;
let currentSession = {
  id: null,
  name: null,
  path: null,
};
const activeSubagentRuns = new Map();

registerAgent({
  id: MAIN_AGENT_ID,
  parent_agent_id: null,
  depth: 0,
  role: "orchestrator",
  status: "running",
  created_at: new Date().toISOString(),
});

startNewSession();

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

async function chat(userInput) {
  appendMessage({ role: "user", content: truncateText(userInput, MAX_MESSAGE_CHARS) });
  pruneMessages();
  persistCurrentSession();
  compactSessionIfNeeded();

  while (true) {
    pruneMessages();
    const contextInfo = logContextEstimate();
    updateAgent(MAIN_AGENT_ID, {
      current_action: "calling_model",
      last_user_input: truncateText(userInput, 300),
    });

    const stopProgressStatus = startProgressStatus();
    const response = await client.chat.completions.create({
      model: MODEL_NAME,
      messages,
      tools,
      tool_choice: "auto",
    });
    stopProgressStatus();
    const usageInfo = logApiUsage(response);
    logStatusLine(contextInfo, usageInfo);

    const msg = response.choices[0].message;
    appendMessage(msg);

    // If no tool calls, just print and return
    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      console.log(`\n${white(msg.content)}\n`);
      console.log(cyan("• done"));
      pruneMessages();
      persistCurrentSession();
      compactSessionIfNeeded();
      break;
    }

    // Execute each tool call
    for (const toolCall of msg.tool_calls) {
      const name = toolCall.function.name;
      const args = JSON.parse(toolCall.function.arguments);
      console.log(
        `\n${cyan(`• Tool | ${name} | args ${truncateText(JSON.stringify(args), 400)}`)}`
      );
      updateAgent(MAIN_AGENT_ID, {
        current_action: `tool:${name}`,
      });

      const result = await executeTool(name, args, {
        ...makeRuntimeContext({
          id: MAIN_AGENT_ID,
          depth: 0,
        }),
      });
      const structuredResult = parseToolResult(result);
      const previewSource = structuredResult.ok
        ? structuredResult.stdout || structuredResult.stderr
        : structuredResult.stderr || structuredResult.stdout;
      const resultPreview = truncateText(previewSource, RESULT_PREVIEW_CHARS);
      if (String(resultPreview).trim()) {
        console.log(
          cyan(
            `• Result | ok ${structuredResult.ok} | exit ${structuredResult.exit_code} | ${resultPreview}`
          )
        );
      }

      appendMessage({
        role: "tool",
        tool_call_id: toolCall.id,
        content: String(result)
      });
      persistCurrentSession();
      compactSessionIfNeeded();
    }
    // Loop again so model can respond after tool use
  }
}

function prompt() {
  rl.question(white("› "), async (input) => {
    if (input === "/exit") { rl.close(); return; }
    if (input === "/context") {
      printContextSummary();
      prompt();
      return;
    }
    if (input === "/tools") {
      printToolList();
      prompt();
      return;
    }
    if (input.startsWith("/agents")) {
      handleAgentsCommand(input);
      prompt();
      return;
    }
    if (input.startsWith("/session")) {
      handleSessionCommand(input);
      prompt();
      return;
    }
    await chat(input);
    prompt();
  });
}

console.log(`${cyan("• Runtime | ready")}\n`);
prompt();
