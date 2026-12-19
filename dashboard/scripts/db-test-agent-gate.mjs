import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || /(?:prod|production)/i.test(databaseUrl)) {
  throw new Error("DATABASE_URL must name an explicit disposable QA database.");
}
const psql = process.env.PSQL || "psql";

function query(sql) {
  return new Promise((resolve, reject) => {
    const child = spawn(psql, ["--no-psqlrc", "--set=ON_ERROR_STOP=1", "-At", "-c", sql, databaseUrl], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(stdout.trim()) : reject(new Error(`psql exited ${code}: ${stderr.trim()}`)));
  });
}

const gate = async (command, args) => JSON.parse(await query(`select public.melinda_agent_gate('${command}', '${JSON.stringify(args).replaceAll("'", "''")}'::jsonb);`));
const fail = (message) => { throw new Error(message); };

const requester = `qa-${Date.now().toString(36)}`;
const binding = { requester, tool: "ubah_status_tugas", resource: "task:QA-CONCURRENCY", requestId: randomUUID(), payloadHash: "7".repeat(64) };
const PARALLEL = 8;

// 1. Identical requests from separate connections store one approval.
const requests = await Promise.all(Array.from({ length: PARALLEL }, () => gate("approval_request", { ...binding, summary: "QA concurrency" })));
const ids = new Set(requests.map((r) => r.approval?.id));
if (ids.size !== 1 || requests.some((r) => r.errorCode)) fail(`expected one approval, received ${JSON.stringify(requests)}`);
if (requests.filter((r) => r.replayed === false).length !== 1) fail("expected exactly one first insert");
const [id] = ids;

// 2. Same request id with another payload is refused while the parallel identical ones replay.
const substituted = await gate("approval_request", { ...binding, payloadHash: "8".repeat(64), summary: "QA concurrency" });
if (substituted.errorCode !== "conflict") fail(`expected conflict, received ${JSON.stringify(substituted)}`);

const decided = await gate("approval_decide", { id, decision: "approved", approver: "director:qa-reviewer" });
if (decided.approval?.status !== "approved") fail(`approval failed ${JSON.stringify(decided)}`);

// 3. Concurrent consumes from separate connections: exactly one run starts.
const consumes = await Promise.all(Array.from({ length: PARALLEL }, () => gate("approval_consume", { id, ...binding })));
if (consumes.filter((c) => c.consumed === true).length !== 1) fail(`expected one consume, received ${JSON.stringify(consumes)}`);

// 4. Interrupted run: before the lease ends nobody else starts; after it the run is recovered once.
const later = new Date(Date.now() + 301_000).toISOString();
const recover = await Promise.all(Array.from({ length: PARALLEL }, () => gate("approval_consume", { id, ...binding, now: later })));
if (recover.filter((c) => c.consumed === true).length !== 1) fail(`expected one recovery, received ${JSON.stringify(recover)}`);

// 5. A failed run is retried once; a completed one never runs again.
await gate("approval_complete", { id, requestId: binding.requestId, attempt: 2, epoch: 0, result: "failed", outcome: { execution: "failed" }, now: later });
const retry = await Promise.all(Array.from({ length: PARALLEL }, () => gate("approval_consume", { id, ...binding, now: later })));
if (retry.filter((c) => c.consumed === true).length !== 1) fail(`expected one retry, received ${JSON.stringify(retry)}`);
// 5b. Parallel starts of the same attempt from separate connections: exactly one start row, one run.
const starts = await Promise.all(Array.from({ length: PARALLEL }, () => gate("approval_start", { id, requestId: binding.requestId, attempt: 3, epoch: 0, authMode: "agent_token", domain: "rsia-melinda", now: later })));
if (starts.filter((s) => s.state === "start").length !== 1) fail(`expected one start, received ${JSON.stringify(starts)}`);
const startRows = Number(await query(`select count(*) from melinda_private.mcp_agent_audit where approval_id = '${id}' and execution_result = 'started';`));
if (startRows !== 1) fail(`expected one start row, found ${startRows}`);
await gate("approval_complete", { id, requestId: binding.requestId, attempt: 3, epoch: 0, result: "completed", outcome: { execution: "ok" }, now: later });
const replay = await Promise.all(Array.from({ length: PARALLEL }, () => gate("approval_consume", { id, ...binding, now: later })));
if (replay.some((c) => c.consumed === true) || replay.some((c) => c.approval?.status !== "completed")) fail(`completed approval ran again ${JSON.stringify(replay)}`);

// 6. Audit rows written from parallel connections all persist and stay append-only.
const audit = { agentId: "evelyn", authMode: "agent_token", domain: "rsia-melinda", requestId: binding.requestId, tool: binding.tool, authorization: "allowed", approvalId: id, execution: "ok", verification: "verified", resource: binding.resource, detail: { qa: true } };
await Promise.all(Array.from({ length: PARALLEL }, () => gate("audit_write", audit)));
const count = Number(await query(`select count(*) from melinda_private.mcp_agent_audit where request_id = '${binding.requestId}' and execution_result = 'ok';`));
if (count !== PARALLEL) fail(`expected ${PARALLEL} audit rows, found ${count}`);
for (const command of ["audit_update", "audit_delete"]) {
  if ((await gate(command, { requestId: binding.requestId })).errorCode !== "invalid_command") fail(`gate accepted ${command}`);
}
const direct = await query(`select bool_or(has_table_privilege(r, 'melinda_private.mcp_agent_audit', p)) from unnest(array['service_role','anon','authenticated']) r, unnest(array['UPDATE','DELETE','TRUNCATE']) p;`);
if (direct !== "f") fail("an API role can change audit rows directly");

process.stdout.write(`PASS agent gate concurrency (${PARALLEL} connections: one approval, one consume, one recovery, one retry, one fenced start, no replay, ${count} audit rows)\n`);
