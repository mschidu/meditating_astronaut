import fs from "fs";
import path from "path";

const REGISTRY_PATH = path.join(process.cwd(), ".agent", "registry.json");

function ensureRegistryFile() {
  fs.mkdirSync(path.dirname(REGISTRY_PATH), { recursive: true });
  if (!fs.existsSync(REGISTRY_PATH)) {
    fs.writeFileSync(
      REGISTRY_PATH,
      JSON.stringify({ agents: {}, sessions: {} }, null, 2)
    );
  }
}

function readRegistry() {
  ensureRegistryFile();
  return JSON.parse(fs.readFileSync(REGISTRY_PATH, "utf8"));
}

function writeRegistry(registry) {
  ensureRegistryFile();
  fs.writeFileSync(REGISTRY_PATH, JSON.stringify(registry, null, 2));
}

export function registerAgent(agent) {
  const registry = readRegistry();
  registry.agents[agent.id] = {
    ...(registry.agents[agent.id] || {}),
    ...agent,
    updated_at: new Date().toISOString(),
  };
  writeRegistry(registry);
  return registry.agents[agent.id];
}

export function updateAgent(agentId, patch) {
  const registry = readRegistry();
  registry.agents[agentId] = {
    ...(registry.agents[agentId] || { id: agentId }),
    ...patch,
    updated_at: new Date().toISOString(),
  };
  writeRegistry(registry);
  return registry.agents[agentId];
}

export function attachSessionToAgent({ agentId, sessionId }) {
  const registry = readRegistry();
  registry.sessions[sessionId] = {
    ...(registry.sessions[sessionId] || {}),
    session_id: sessionId,
    agent_id: agentId,
    updated_at: new Date().toISOString(),
  };
  registry.agents[agentId] = {
    ...(registry.agents[agentId] || { id: agentId }),
    session_id: sessionId,
    updated_at: new Date().toISOString(),
  };
  writeRegistry(registry);
}

export function listChildAgents(parentAgentId) {
  const registry = readRegistry();
  return Object.values(registry.agents).filter(
    (agent) => agent.parent_agent_id === parentAgentId
  );
}

export function countActiveChildAgents(parentAgentId) {
  return listChildAgents(parentAgentId).filter(
    (agent) => agent.status === "running"
  ).length;
}

export function getAgent(agentId) {
  const registry = readRegistry();
  return registry.agents[agentId] || null;
}

export function listAgents() {
  const registry = readRegistry();
  return Object.values(registry.agents).sort((left, right) =>
    (right.updated_at || "").localeCompare(left.updated_at || "")
  );
}
