import fs from "fs";
import { execFileSync, execSync } from "child_process";
import { fileURLToPath } from "url";

const MAX_FILE_CHARS = 12000;
const MAX_COMMAND_OUTPUT_CHARS = 12000;
const MAX_COMMAND_BUFFER_BYTES = 1024 * 1024;

function getPythonExecutable() {
  const localVenvPython = "./.venv/bin/python3";
  if (fs.existsSync(localVenvPython)) {
    return localVenvPython;
  }

  return "python3";
}

function truncateText(value, maxChars) {
  const text = String(value ?? "");
  if (text.length <= maxChars) {
    return { text, truncated: false, omittedChars: 0 };
  }

  const omitted = text.length - maxChars;
  return {
    text: `${text.slice(0, maxChars)}\n\n[truncated ${omitted} characters]`,
    truncated: true,
    omittedChars: omitted,
  };
}

function makeToolResult({
  toolName,
  ok,
  stdout = "",
  stderr = "",
  exitCode = 0,
  meta = {},
  truncated = false,
  omittedChars = 0,
}) {
  return JSON.stringify({
    ok,
    tool: toolName,
    stdout,
    stderr,
    exit_code: exitCode,
    truncated,
    omitted_chars: omittedChars,
    meta,
  });
}

function formatTextOutput(toolName, value, maxChars, meta = {}) {
  const { text, truncated, omittedChars } = truncateText(value, maxChars);
  return makeToolResult({
    toolName,
    ok: true,
    stdout: text,
    stderr: "",
    exitCode: 0,
    meta,
    truncated,
    omittedChars,
  });
}
// --- TOOLS DEFINITION ---

export const tools = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read the contents of a file",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the file" }
        },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write content to a file",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the file" },
          content: { type: "string", description: "Content to write" }
        },
        required: ["path", "content"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Run a shell command and return output",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run" }
        },
        required: ["command"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "scrape_webpage",
      description: "Scrape a webpage with Scrapling via a Python bridge script. Use this when the user wants page content or elements extracted from a URL.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "The webpage URL to fetch" },
          css_selector: {
            type: "string",
            description: "Optional CSS selector to extract matching elements. If omitted, returns the page text."
          },
          format: {
            type: "string",
            enum: ["text", "html"],
            description: "Return extracted text or HTML for the matched content"
          }
        },
        required: ["url"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "spawn_subagent",
      description: "Delegate a bounded subtask to a subagent when the task is self-contained and parallelizable enough to benefit from delegation.",
      parameters: {
        type: "object",
        properties: {
          task: { type: "string", description: "The exact delegated subtask" },
          expected_output: { type: "string", description: "The exact result the subagent should return" },
          relevant_context: { type: "string", description: "Optional extra context for the subagent" },
          write_scope: {
            type: "array",
            items: { type: "string" },
            description: "Optional file paths the subagent may touch or should focus on"
          },
          role: {
            type: "string",
            enum: ["general", "research", "implementation", "verification"],
            description: "The subagent role"
          }
        },
        required: ["task", "expected_output"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "wait_subagent",
      description: "Wait for a running subagent to finish and return its normalized result.",
      parameters: {
        type: "object",
        properties: {
          agent_id: { type: "string", description: "Subagent id to wait for" }
        },
        required: ["agent_id"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "list_subagents",
      description: "List subagents spawned by the current parent agent and their states.",
      parameters: {
        type: "object",
        properties: {},
        required: []
      }
    }
  }
];

export function getToolSummaries() {
  return tools.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description,
    required: tool.function.parameters?.required || [],
  }));
}

// --- TOOL EXECUTION ---
export async function executeTool(name, args, runtime = {}) {
  switch (name) {
    case "read_file":
      return formatTextOutput(
        "read_file",
        fs.readFileSync(args.path, "utf8"),
        MAX_FILE_CHARS,
        { path: args.path }
      );
    case "write_file":
      fs.writeFileSync(args.path, args.content);
      return makeToolResult({
        toolName: "write_file",
        ok: true,
        stdout: `File written to ${args.path}`,
        stderr: "",
        exitCode: 0,
        meta: { path: args.path },
      });
    case "run_command": {
      try {
        const output = execSync(args.command, {
          encoding: "utf8",
          maxBuffer: MAX_COMMAND_BUFFER_BYTES,
        });
        const { text, truncated, omittedChars } = truncateText(output, MAX_COMMAND_OUTPUT_CHARS);
        return makeToolResult({
          toolName: "run_command",
          ok: true,
          stdout: text,
          stderr: "",
          exitCode: 0,
          meta: { command: args.command },
          truncated,
          omittedChars,
        });
      } catch (error) {
        const stdout = String(error.stdout || "");
        const stderr = String(error.stderr || error.message || "");
        const combined = stdout || stderr;
        const { text, truncated, omittedChars } = truncateText(combined, MAX_COMMAND_OUTPUT_CHARS);
        return makeToolResult({
          toolName: "run_command",
          ok: false,
          stdout: stdout ? text : "",
          stderr: stderr,
          exitCode: error.status ?? 1,
          meta: { command: args.command },
          truncated,
          omittedChars,
        });
      }
    }
    case "scrape_webpage": {
      const scriptPath = fileURLToPath(
        new URL("./scripts/scrape_with_scrapling.py", import.meta.url)
      );
      const pythonExecutable = getPythonExecutable();
      const commandArgs = [
        scriptPath,
        "--url",
        args.url,
      ];

      if (args.css_selector) {
        commandArgs.push("--css-selector", args.css_selector);
      }

      if (args.format) {
        commandArgs.push("--format", args.format);
      }

      try {
        const output = execFileSync(pythonExecutable, commandArgs, {
          encoding: "utf8",
          maxBuffer: MAX_COMMAND_BUFFER_BYTES,
        });
        const { text, truncated, omittedChars } = truncateText(
          output,
          MAX_COMMAND_OUTPUT_CHARS
        );
        return makeToolResult({
          toolName: "scrape_webpage",
          ok: true,
          stdout: text,
          stderr: "",
          exitCode: 0,
          meta: {
            url: args.url,
            css_selector: args.css_selector || null,
            format: args.format || "text",
          },
          truncated,
          omittedChars,
        });
      } catch (error) {
        const combined =
          error.stdout ||
          error.stderr ||
          JSON.stringify({
            ok: false,
            error: error.message,
          });
        const { text, truncated, omittedChars } = truncateText(
          combined,
          MAX_COMMAND_OUTPUT_CHARS
        );
        return makeToolResult({
          toolName: "scrape_webpage",
          ok: false,
          stdout: String(error.stdout || ""),
          stderr: text,
          exitCode: error.status ?? 1,
          meta: {
            url: args.url,
            css_selector: args.css_selector || null,
            format: args.format || "text",
          },
          truncated,
          omittedChars,
        });
      }
    }
    case "spawn_subagent":
      if (!runtime.spawnSubagent) {
        return makeToolResult({
          toolName: "spawn_subagent",
          ok: false,
          stdout: "",
          stderr: "Subagent runtime is not configured.",
          exitCode: 1,
          meta: {},
        });
      }
      return runtime.spawnSubagent(args);
    case "wait_subagent":
      if (!runtime.waitSubagent) {
        return makeToolResult({
          toolName: "wait_subagent",
          ok: false,
          stdout: "",
          stderr: "Subagent wait runtime is not configured.",
          exitCode: 1,
          meta: {},
        });
      }
      return runtime.waitSubagent(args);
    case "list_subagents":
      if (!runtime.listSubagents) {
        return makeToolResult({
          toolName: "list_subagents",
          ok: false,
          stdout: "",
          stderr: "Subagent list runtime is not configured.",
          exitCode: 1,
          meta: {},
        });
      }
      return runtime.listSubagents(args);
    default:
      return makeToolResult({
        toolName: name,
        ok: false,
        stdout: "",
        stderr: "Unknown tool",
        exitCode: 1,
      });
  }
}
