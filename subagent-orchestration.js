import { countActiveChildAgents, listChildAgents } from "./agent-registry.js";

export const MAX_SUBAGENT_DEPTH = 2;
export const MAX_ACTIVE_CHILDREN = 2;
export const MAX_CHILDREN_PER_PARENT = 6;

export function createAgentId(prefix = "agent") {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const randomPart = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${stamp}-${randomPart}`;
}

export function validateSpawnRequest(args) {
  if (!args?.task || String(args.task).trim().length < 12) {
    return {
      ok: false,
      reason: "Subagent spawn rejected: task must be specific and at least 12 characters long.",
    };
  }

  if (!args?.expected_output || String(args.expected_output).trim().length < 8) {
    return {
      ok: false,
      reason: "Subagent spawn rejected: expected_output must describe the required result.",
    };
  }

  return { ok: true };
}

export function enforceSpawnPolicy({ parentAgentId, parentDepth }) {
  if (parentDepth >= MAX_SUBAGENT_DEPTH) {
    return {
      ok: false,
      reason: `Subagent spawn rejected: max depth ${MAX_SUBAGENT_DEPTH} reached.`,
    };
  }

  const activeChildren = countActiveChildAgents(parentAgentId);
  if (activeChildren >= MAX_ACTIVE_CHILDREN) {
    return {
      ok: false,
      reason: `Subagent spawn rejected: max active children ${MAX_ACTIVE_CHILDREN} reached.`,
    };
  }

  const totalChildren = listChildAgents(parentAgentId).length;
  if (totalChildren >= MAX_CHILDREN_PER_PARENT) {
    return {
      ok: false,
      reason: `Subagent spawn rejected: max children per parent ${MAX_CHILDREN_PER_PARENT} reached.`,
    };
  }

  return { ok: true };
}

export function buildSubagentSystemPrompt({ role }) {
  const roleLine =
    role === "research"
      ? "You are a research subagent."
      : role === "implementation"
        ? "You are an implementation subagent."
        : role === "verification"
          ? "You are a verification subagent."
          : "You are a general-purpose subagent.";

  return [
    roleLine,
    "You are working as a delegated subagent for a parent agent.",
    "Stay within the assigned task.",
    "Do not broaden scope.",
    "Return a JSON object only.",
    "The JSON must match this contract:",
    '{"status":"completed|blocked","summary":"string","findings":["string"],"files_touched":["string"],"open_questions":["string"],"next_action":"string"}',
  ].join(" ");
}

export function buildSubagentMessages({
  handoffPackage,
  task,
  expectedOutput,
  relevantContext,
  writeScope,
  role,
}) {
  const systemPrompt = buildSubagentSystemPrompt({ role });
  const userPayload = {
    delegated_task: task,
    expected_output: expectedOutput,
    relevant_context: relevantContext || "",
    write_scope: Array.isArray(writeScope) ? writeScope : [],
    parent_handoff: handoffPackage,
  };

  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: JSON.stringify(userPayload, null, 2) },
  ];
}

export function normalizeSubagentResult(rawText) {
  try {
    const parsed = JSON.parse(rawText);
    return {
      status: parsed.status || "completed",
      summary: parsed.summary || "",
      findings: Array.isArray(parsed.findings) ? parsed.findings : [],
      files_touched: Array.isArray(parsed.files_touched) ? parsed.files_touched : [],
      open_questions: Array.isArray(parsed.open_questions) ? parsed.open_questions : [],
      next_action: parsed.next_action || "",
    };
  } catch {
    return {
      status: "completed",
      summary: rawText,
      findings: [],
      files_touched: [],
      open_questions: [],
      next_action: "",
    };
  }
}
