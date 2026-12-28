#!/usr/bin/env node
/**
 * Make a new MCP token and its SHA-256 for one MelindaOS agent.
 *
 *   node scripts/mcp-agent-token.mjs evelyn
 *   node scripts/mcp-agent-token.mjs evelyn --out <file outside the repository>
 *
 * Run this on your own machine. Without --out the raw token is printed once to stdout. With --out it is written to
 * that file (never overwritten; on Windows it takes the folder's permissions) and is not printed, so it stays out of a terminal log or an agent
 * transcript. Store the raw token only in that agent's platform secret. Store only the hash, under the agent id, in
 * MELINDAOS_MCP_AGENT_TOKENS (see dashboard/.env.example). Do not commit either value, and do not paste the token into
 * chat, a prompt, or a ticket.
 *
 * The ids below must stay the same as EXTERNAL_AGENT_IDS in lib/mcp/agents.ts.
 */
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

const AGENTS = ["katt", "claude-duet", "company-docs", "alice", "evelyn", "grokbot", "activepieces"];
const ENV = "MELINDAOS_MCP_AGENT_TOKENS";

const [agentId, flag, outFile, ...rest] = process.argv.slice(2);
if (!agentId || !AGENTS.includes(agentId) || (flag !== undefined && (flag !== "--out" || !outFile)) || rest.length > 0) {
  console.error(`Usage: node scripts/mcp-agent-token.mjs <agent-id> [--out <file>]`);
  console.error(`Agents: ${AGENTS.join(", ")}`);
  process.exit(1);
}

const token = randomBytes(32).toString("base64url");
const sha256 = createHash("sha256").update(token).digest("hex");
if (outFile) {
  try {
    writeFileSync(outFile, `${token}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    console.error(`Token tidak ditulis: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
console.log(`agent: ${agentId}`);
console.log(`env: ${ENV}`);
console.log(`sha256: ${sha256}`);
console.log(outFile ? `token file: ${outFile}` : `token: ${token}`);
console.log(`Add the hash under "${agentId}" in ${ENV}. Store the token only in the agent platform. Do not commit either.`);
