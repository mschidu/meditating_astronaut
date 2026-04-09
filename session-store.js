import fs from "fs";
import path from "path";

const SESSION_DIR = path.join(process.cwd(), ".agent", "sessions");
const SESSION_VERSION = 1;
const PREVIEW_CHARS = 240;
const HANDOFF_DIALOG_COUNT = 4;
const HANDOFF_TOOL_COUNT = 5;

function ensureSessionDir() {
  fs.mkdirSync(SESSION_DIR, { recursive: true });
}

function truncateText(value, maxChars = PREVIEW_CHARS) {
  const text = String(value ?? "");
  if (text.length <= maxChars) {
    return text;
  }

  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}...[truncated ${omitted} chars]`;
}

function generateSessionId() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const randomPart = Math.random().toString(36).slice(2, 8);
  return `${stamp}-${randomPart}`;
}

function getSessionPath(sessionId) {
  return path.join(SESSION_DIR, `${sessionId}.json`);
}

function extractToolActivity(messages) {
  return messages
    .filter((message) => message.role === "tool")
    .slice(-5)
    .map((message) => ({
      tool_call_id: message.tool_call_id ?? null,
      preview: truncateText(message.content),
    }));
}

function extractStructuredToolFindings(messages) {
  return messages
    .filter((message) => message.role === "tool")
    .slice(-6)
    .flatMap((message) => {
      try {
        const parsed = JSON.parse(message.content);
        const headline = parsed.ok
          ? parsed.stdout || ""
          : parsed.stderr || parsed.stdout || "";
        if (!headline) {
          return [];
        }
        return [
          {
            tool: parsed.tool || "unknown",
            ok: Boolean(parsed.ok),
            preview: truncateText(headline, 180),
          },
        ];
      } catch {
        return [];
      }
    });
}

function extractFilesTouched(messages) {
  const files = new Set();

  for (const message of messages) {
    if (!message.tool_calls) {
      continue;
    }

    for (const toolCall of message.tool_calls) {
      const toolName = toolCall.function?.name;
      if (!["read_file", "write_file"].includes(toolName)) {
        continue;
      }

      try {
        const args = JSON.parse(toolCall.function?.arguments ?? "{}");
        if (args.path) {
          files.add(args.path);
        }
      } catch {
        // Ignore malformed historical tool payloads.
      }
    }
  }

  return Array.from(files).slice(-20);
}

function findLastMessage(messages, role, predicate = () => true) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === role && predicate(message)) {
      return message;
    }
  }

  return null;
}

function extractDurableFacts(messages) {
  const userMessages = messages.filter((message) => message.role === "user");
  const recentFacts = [];
  if (userMessages.length > 0) {
    recentFacts.push(`Latest user request: ${truncateText(userMessages.at(-1).content, 160)}`);
  }

  const touchedFiles = extractFilesTouched(messages);
  if (touchedFiles.length > 0) {
    recentFacts.push(`Files referenced or touched: ${touchedFiles.join(", ")}`);
  }

  return recentFacts.slice(0, 5);
}

function extractDecisions(messages) {
  const toolFindings = extractStructuredToolFindings(messages);
  return toolFindings
    .filter((item) => item.ok)
    .slice(0, 4)
    .map((item) => `Used ${item.tool}: ${item.preview}`);
}

function extractOpenQuestions(messages) {
  const recentAssistant = messages
    .filter((message) => message.role === "assistant" && !message.tool_calls)
    .slice(-4);
  return recentAssistant
    .map((message) => message.content)
    .filter((content) => content.includes("?"))
    .map((content) => truncateText(content, 180))
    .slice(0, 4);
}

function extractArtifacts(messages) {
  return extractFilesTouched(messages).slice(0, 10);
}

export function buildMemorySnapshot(messages) {
  const nonSystemMessages = messages.filter((message) => message.role !== "system");
  const latestUser = findLastMessage(nonSystemMessages, "user");
  const latestAssistant = findLastMessage(
    nonSystemMessages,
    "assistant",
    (message) => !message.tool_calls || message.tool_calls.length === 0
  );
  const latestAssistantWithTools = findLastMessage(
    nonSystemMessages,
    "assistant",
    (message) => Array.isArray(message.tool_calls) && message.tool_calls.length > 0
  );
  const recentDialog = nonSystemMessages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .slice(-6)
    .map((message) => ({
      role: message.role,
      preview: truncateText(message.content),
    }));
  const filesTouched = extractFilesTouched(messages);
  const structuredToolFindings = extractStructuredToolFindings(nonSystemMessages);
  const durableFacts = extractDurableFacts(nonSystemMessages);
  const decisions = extractDecisions(nonSystemMessages);
  const openQuestions = extractOpenQuestions(nonSystemMessages);
  const artifactsCreated = extractArtifacts(messages);

  return {
    session_summary: truncateText(
      [
        latestUser ? `Latest user goal: ${latestUser.content}` : "",
        latestAssistant ? `Latest assistant answer: ${latestAssistant.content}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      1200
    ),
    current_task: latestUser ? truncateText(latestUser.content, 600) : "",
    latest_assistant_response: latestAssistant
      ? truncateText(latestAssistant.content, 600)
      : "",
    latest_tool_request: latestAssistantWithTools
      ? latestAssistantWithTools.tool_calls.map((toolCall) => ({
          name: toolCall.function?.name ?? "unknown",
          arguments_preview: truncateText(toolCall.function?.arguments ?? ""),
        }))
      : [],
    recent_tool_activity: extractToolActivity(nonSystemMessages),
    important_tool_findings: structuredToolFindings,
    recent_dialog: recentDialog,
    durable_facts: durableFacts,
    decisions,
    open_questions: openQuestions,
    open_tasks: latestUser ? [truncateText(latestUser.content, 200)] : [],
    files_touched: filesTouched,
    artifacts_created: artifactsCreated,
    task_state: {
      current_task: latestUser ? truncateText(latestUser.content, 200) : "",
      latest_response: latestAssistant ? truncateText(latestAssistant.content, 200) : "",
      has_open_questions: openQuestions.length > 0,
      files_touched_count: filesTouched.length,
    },
    handoff_note:
      "Use session_summary, current_task, decisions, durable_facts, open_questions, recent_dialog, important_tool_findings, and files_touched to brief another agent before loading full transcript.",
  };
}

function buildSessionRecord({ sessionId, sessionName, messages, runtime }) {
  const now = new Date().toISOString();
  const existingRecord = loadSession(sessionId);
  const createdAt = existingRecord?.created_at ?? now;

  return {
    version: SESSION_VERSION,
    id: sessionId,
    name: sessionName,
    created_at: createdAt,
    updated_at: now,
    runtime,
    stats: {
      message_count: messages.length,
      non_system_message_count: messages.filter((message) => message.role !== "system").length,
    },
    memory: buildMemorySnapshot(messages),
    transcript: messages,
  };
}

export function createSession(messages, runtime, sessionName) {
  ensureSessionDir();
  const sessionId = generateSessionId();
  const name = sessionName || `session-${sessionId}`;
  const record = buildSessionRecord({ sessionId, sessionName: name, messages, runtime });
  fs.writeFileSync(getSessionPath(sessionId), JSON.stringify(record, null, 2));
  return { id: sessionId, name, path: getSessionPath(sessionId), record };
}

export function saveSession({ sessionId, sessionName, messages, runtime }) {
  ensureSessionDir();
  const record = buildSessionRecord({ sessionId, sessionName, messages, runtime });
  fs.writeFileSync(getSessionPath(sessionId), JSON.stringify(record, null, 2));
  return { id: sessionId, name: sessionName, path: getSessionPath(sessionId), record };
}

export function loadSession(sessionId) {
  ensureSessionDir();
  const sessionPath = getSessionPath(sessionId);
  if (!fs.existsSync(sessionPath)) {
    return null;
  }

  return JSON.parse(fs.readFileSync(sessionPath, "utf8"));
}

export function listSessions() {
  ensureSessionDir();
  return fs
    .readdirSync(SESSION_DIR)
    .filter((fileName) => fileName.endsWith(".json"))
    .map((fileName) => {
      const fullPath = path.join(SESSION_DIR, fileName);
      const record = JSON.parse(fs.readFileSync(fullPath, "utf8"));
      return {
        id: record.id,
        name: record.name,
        created_at: record.created_at,
        updated_at: record.updated_at,
        message_count: record.stats?.message_count ?? 0,
        current_task: record.memory?.current_task ?? "",
        path: fullPath,
      };
    })
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
}

export function buildHandoffPackage(record) {
  const memory = record?.memory ?? {};
  const transcript = Array.isArray(record?.transcript) ? record.transcript : [];
  const recentDialog = transcript
    .filter((message) => message.role === "user" || message.role === "assistant")
    .slice(-HANDOFF_DIALOG_COUNT)
    .map((message) => ({
      role: message.role,
      content_preview: truncateText(message.content, 400),
    }));
  const recentToolOutputs = transcript
    .filter((message) => message.role === "tool")
    .slice(-HANDOFF_TOOL_COUNT)
    .map((message) => ({
      tool_call_id: message.tool_call_id ?? null,
      content_preview: truncateText(message.content, 400),
    }));

  return {
    version: SESSION_VERSION,
    source_session: {
      id: record?.id ?? "",
      name: record?.name ?? "",
      updated_at: record?.updated_at ?? "",
    },
    runtime: record?.runtime ?? {},
    handoff: {
      summary: memory.session_summary ?? "",
      current_task: memory.current_task ?? "",
      latest_assistant_response: memory.latest_assistant_response ?? "",
      open_tasks: memory.open_tasks ?? [],
      durable_facts: memory.durable_facts ?? [],
      decisions: memory.decisions ?? [],
      open_questions: memory.open_questions ?? [],
      files_touched: memory.files_touched ?? [],
      artifacts_created: memory.artifacts_created ?? [],
      important_tool_findings: memory.important_tool_findings ?? [],
      task_state: memory.task_state ?? {},
      recent_dialog: recentDialog,
      recent_tool_outputs: recentToolOutputs,
      note:
        memory.handoff_note ||
        "Use this package to brief another agent without loading the full transcript.",
    },
  };
}
