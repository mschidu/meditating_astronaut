import fs from "fs";
import path from "path";

const DEFAULT_CONFIG = {
  provider: {
    baseURL: "http://localhost:8080/v1",
    apiKey: "none",
  },
  model: {
    name: "gemma",
    contextWindowTokens: 131072,
    estimatedCharsPerToken: 4,
  },
  prompt: {
    maxToolResultChars: 12000,
    maxMessageChars: 16000,
    maxHistoryMessages: 20,
    compactHistoryMessages: 8,
    reservedCompletionTokens: 24000,
    compactionTriggerRatio: 0.8,
  },
};

function parseNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function deepMerge(base, override) {
  const result = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      base[key] &&
      typeof base[key] === "object" &&
      !Array.isArray(base[key])
    ) {
      result[key] = deepMerge(base[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function loadConfigFile() {
  const configPath = path.join(process.cwd(), "agent.config.json");
  if (!fs.existsSync(configPath)) {
    return {};
  }

  try {
    return JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (error) {
    throw new Error(`Failed to parse agent.config.json: ${error.message}`);
  }
}

function loadEnvOverrides() {
  return {
    provider: {
      baseURL: process.env.AGENT_BASE_URL,
      apiKey: process.env.AGENT_API_KEY,
    },
    model: {
      name: process.env.AGENT_MODEL,
      contextWindowTokens: process.env.AGENT_CONTEXT_TOKENS
        ? parseNumber(process.env.AGENT_CONTEXT_TOKENS, DEFAULT_CONFIG.model.contextWindowTokens)
        : undefined,
      estimatedCharsPerToken: process.env.AGENT_CHARS_PER_TOKEN
        ? parseNumber(process.env.AGENT_CHARS_PER_TOKEN, DEFAULT_CONFIG.model.estimatedCharsPerToken)
        : undefined,
    },
    prompt: {
      maxToolResultChars: process.env.AGENT_MAX_TOOL_RESULT_CHARS
        ? parseNumber(process.env.AGENT_MAX_TOOL_RESULT_CHARS, DEFAULT_CONFIG.prompt.maxToolResultChars)
        : undefined,
      maxMessageChars: process.env.AGENT_MAX_MESSAGE_CHARS
        ? parseNumber(process.env.AGENT_MAX_MESSAGE_CHARS, DEFAULT_CONFIG.prompt.maxMessageChars)
        : undefined,
      maxHistoryMessages: process.env.AGENT_MAX_HISTORY_MESSAGES
        ? parseNumber(process.env.AGENT_MAX_HISTORY_MESSAGES, DEFAULT_CONFIG.prompt.maxHistoryMessages)
        : undefined,
      compactHistoryMessages: process.env.AGENT_COMPACT_HISTORY_MESSAGES
        ? parseNumber(process.env.AGENT_COMPACT_HISTORY_MESSAGES, DEFAULT_CONFIG.prompt.compactHistoryMessages)
        : undefined,
      reservedCompletionTokens: process.env.AGENT_RESERVED_COMPLETION_TOKENS
        ? parseNumber(
            process.env.AGENT_RESERVED_COMPLETION_TOKENS,
            DEFAULT_CONFIG.prompt.reservedCompletionTokens
          )
        : undefined,
      compactionTriggerRatio: process.env.AGENT_COMPACTION_TRIGGER_RATIO
        ? parseNumber(
            process.env.AGENT_COMPACTION_TRIGGER_RATIO,
            DEFAULT_CONFIG.prompt.compactionTriggerRatio
          )
        : undefined,
    },
  };
}

function removeUndefinedValues(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return input;
  }

  const output = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) {
      continue;
    }
    output[key] = removeUndefinedValues(value);
  }
  return output;
}

export function loadRuntimeConfig() {
  const fileConfig = loadConfigFile();
  const envConfig = removeUndefinedValues(loadEnvOverrides());
  const config = deepMerge(DEFAULT_CONFIG, fileConfig);
  return deepMerge(config, envConfig);
}
