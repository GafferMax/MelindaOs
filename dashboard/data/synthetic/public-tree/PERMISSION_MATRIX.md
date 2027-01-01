# MCP permission matrix

Dashboard MCP is `POST /api/mcp` (`dashboard/lib/mcp/`). Default deny: an agent can call only the tools on its profile, and an unknown agent id can call none. Clinical tools stay on the Director's own session. This file is the matrix the root README points at.

The claude.ai and ChatGPT custom connectors sign in with OAuth. The app's callback URL decides the profile: Claude always runs as the read-only `claude-duet` (credential `claude-oauth`), ChatGPT always as the read-only `atlas` (credential `chatgpt-oauth`). Gemini Enterprise signs in as `jesse` (credential `gemini-oauth`) through one fixed client with a secret. See [`docs/guides/claude-connector-oauth.md`](../guides/claude-connector-oauth.md), [`docs/guides/chatgpt-atlas-connector.md`](../guides/chatgpt-atlas-connector.md) and [`docs/guides/gemini-jesse-connector.md`](../guides/gemini-jesse-connector.md).

## Identities

| Id | Reads | Writes (token calls need a Director approval) | Clinical | Medify |
|---|---|---|---|---|
| `katt` | admin reads, including `baca_jadwal` | none | no | no |
| `claude-duet` | overview, knowledge, task vault, morning brief, warta, Medify | none | no | legacy unsectioned view |
| `company-docs` | overview, knowledge | `usulkan_edit_dokumen` | no | no |
| `alice` | admin reads (including `baca_jadwal`), knowledge, Medify | `ubah_status_tugas`, `simpan_jadwal`, `buat_arahan`, `terbitkan_morning_brief`, `terbitkan_warta`, `sinkronkan_halaman`, `usulkan_edit_dokumen` | no | section view (all aggregate sections) |
| `grokbot` | admin reads (including `baca_jadwal`), knowledge | `ubah_status_tugas`, `buat_arahan` | no | no |
| `melinda` (public customer service agent) | knowledge, only the 19 files in `PUBLIC_KNOWLEDGE_FILES`; no overview | none | no | no |
| `atlas` (ChatGPT, OAuth only, no static token) | overview, knowledge, schedule, structural schedule, task vault, tasks, morning brief, warta, Medify | none | no | section view (all aggregate sections) |
| `jesse` (Gemini, OAuth client with a secret, no static token) | every non-clinical read, including Medify | `simpan_jadwal`, `ubah_status_tugas`, `buat_arahan`, `terbitkan_morning_brief`, `terbitkan_warta`, `sinkronkan_halaman`, `usulkan_edit_dokumen` | no | section view (all aggregate sections) |
| `director-legacy` | every non-clinical tool | all of those writes, after approval | no | legacy unsectioned view |
| `director` | all tools | direct (signed-in session) | yes | legacy unsectioned view |

`grok-ops` and the ten per-bot Ops identities (`mel-exec-ops` through `mel-media-ops`) were removed; a token map that still names any of them refuses every agent token (503).

`evelyn` and `activepieces` were removed on 2026-12-29 by the Director's decision. A hash still stored under either id in `MELINDAOS_MCP_AGENT_TOKENS` is ignored: that token gets 401 and the other agents keep working. `MELINDAOS_MCP_ACTIVEPIECES_TOKEN_HASH` is no longer read.

## Rules

- `melinda` answers patients and the public, so treat everything it can read as published. A file is added to `PUBLIC_KNOWLEDGE_FILES` only after the Director agrees that it is public. Every other document answers as if it did not exist. See [`docs/guides/melinda-customer-service.md`](../guides/melinda-customer-service.md).
- No clinical tools for any token: `baca_handover`, `baca_roster`, `baca_insiden` return patient names and record numbers and stay Director-only.
- A token never writes directly. A write tool call queues a Director approval and runs once after it is approved.
- Knowledge tools hide `L5_CLINICAL_ONLY` documents from every token.
- `baca_medify` returns aggregate counts only. Named DPJP rows are not sent. The PHI guard runs on the section view before it is returned, and a patient identifier fails the call.
- The legacy Medify view is the smaller pre-section payload (bed census, today's visits, last inpatient day and month, registered-patient total). The section view adds finance, pharmacy, staff, payer, SATUSEHAT and diagnostics aggregates.
- A pull older than 24 hours is still returned, with `segar: false` and the note `Data lebih dari 24 jam: tidak segar.`
- Every tool call is audit-logged under the caller's own agent id, including denials. The row names the agent, tool, and outcome, not the arguments.

## Tokens

Hashes only on the server, as JSON under the agent id in `MELINDAOS_MCP_AGENT_TOKENS` (one hash, or a list of two while rotating). Generate a token locally:

```bash
node dashboard/scripts/mcp-agent-token.mjs katt --out <file outside the repository>
```

With `--out` the raw token is written to that file and only the SHA-256 hex is printed; without it the raw token is printed once. Put the raw token only in the agent platform. Do not commit it, and do not paste it into chat or a prompt. A hash reused across agents refuses every token. Grokbot may instead use its own setting, `MELINDAOS_MCP_GROKBOT_TOKEN_HASH`; a bad value there locks out Grokbot only. Melinda has `MELINDAOS_MCP_MELINDA_TOKEN_HASH` under the same rule.

`MELINDAOS_MCP_TOKEN_HASHES` maps legacy names to `director-legacy`. A missing, unknown or empty bearer is 401.

## Not in this matrix

- Small-cell suppression (hiding counts below 5) is not applied. Aggregates are returned as stored.
- Claims pending, dispute age, wait time, complaints, per-indicator INM, and per-staff STR/SIP are not in the Medify snapshot.
- No agent receives a Supabase, Drive, Gmail, Notion, Search Console, or Hostinger connector through this server.
- MAAF's `ALL_ACCESS` actor is a different gateway and is not an agent identity here.
