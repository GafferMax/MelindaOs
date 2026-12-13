# MCP permission matrix

Dashboard MCP is `POST /api/mcp` (`dashboard/lib/mcp/`). Default deny: an agent can call only the tools on its profile, and an unknown agent id can call none. Clinical tools stay on the Director's own session. This file is the matrix the root README points at.

The claude.ai custom connector signs in with OAuth and always runs as the read-only `claude-duet` profile (credential `claude-oauth`); see [`docs/guides/claude-connector-oauth.md`](../guides/claude-connector-oauth.md).

## Two Grok fleets

These are different fleets. This change does not delete either one.

| Fleet | Identities | How they talk |
|---|---|---|
| **Ops bots** (this matrix) | One id per bot: `mel-exec-ops`, `mel-finance-ops`, `mel-hospital-ops`, `mel-quality-ops`, `mel-medical-ops`, `mel-legal-ops`, `mel-people-ops`, `mel-claims-ops`, `mel-service-ops`, `mel-media-ops` | Hub-only. Bots do not message each other or the Director. They report through **Katt Von.D** (`katt`). They have no write tools, so they cannot file a Director approval themselves. |
| **Grok Fleet** in [`docs/guides/grok-fleet-prompts.md`](../guides/grok-fleet-prompts.md) | One shared id, `grok-ops`, for ATLAS, AEGIS, FLOW, OPS, NEXUS, PEOPLE, LEDGER, CLAIMS, GUARDIAN, and PRISMA | That document still describes the shared identity, including write tools for ATLAS/OPS after a Director approval. It is not the Ops bot profile. |

`grok-ops` remains in code for that older fleet. It is not a least-privilege Ops identity, and the ten Ops bots must not use it.

## Rules that apply to every Ops bot

- Read-only. No `simpan_jadwal`, `ubah_status_tugas`, `buat_arahan`, `terbitkan_morning_brief`, `terbitkan_warta`, or `sinkronkan_halaman`.
- No clinical tools: `baca_handover`, `baca_roster`, `baca_insiden`. Those return patient names and record numbers and stay Director-only.
- No Director schedule (`baca_jadwal`).
- `baca_medify` returns aggregate counts only, and only the sections in the table below. Payer mix is its own section, so a bot that may see visit volumes does not also receive `byPayer`. Named DPJP rows are not sent.
- The PHI guard runs on the section view before it is returned. A patient identifier in a section the bot is allowed to see fails the call. A patient identifier in a section the bot is not allowed to see is dropped with that section and is not returned.
- Knowledge tools, where granted, hide `L5_CLINICAL_ONLY` documents (same as every other token) and also hide any path outside the bot's folder allow-list. A folder named `kredensial`, `credentialing`, `hrd`, `kepegawaian`, or `sdm` is hidden even when the rest of the path matches.
- Every tool call is audit-logged as that bot's own agent id (`melinda_agent_gate` / `mcp_agent_audit`), including denials. The row names the agent, tool, and outcome, not the arguments.

`katt`, `atlasdot`, `claude-duet`, and `grok-ops` are unchanged, except that an Ops bot id can no longer be smuggled in through the legacy token list.

## Ops bot profiles

`baca_medify` sections are the `bagian` list the tool returns. Knowledge is a path allow-list, not a full library.

| Bot | Id | Tools | Medify sections | Knowledge paths |
|---|---|---|---|---|
| Executive Ops | `mel-exec-ops` | `agent_overview`, `baca_morning_brief`, `baca_warta`, `baca_task_vault`, `baca_tugas`, `baca_jadwal_struktural`, `baca_medify` | all aggregate sections | none |
| Finance Ops | `mel-finance-ops` | `agent_overview`, `baca_task_vault`, `baca_morning_brief`, `baca_medify` | `finance`, `pharmacy`, `payer` | none |
| Hospital Ops | `mel-hospital-ops` | `agent_overview`, `baca_task_vault`, `baca_tugas`, `baca_jadwal_struktural`, `baca_morning_brief`, `baca_medify` | `bed`, `outpatient`, `igd_visits`, `igd_diagnoses`, `inpatient`, `diagnostics` | none |
| Quality Ops | `mel-quality-ops` | `agent_overview`, `baca_task_vault`, `baca_tugas`, `baca_morning_brief`, `baca_medify`, `daftar_dokumen`, `cari_dokumen`, `baca_dokumen` | `inpatient_indicators` (monthly BOR, TOI, BTO, NDR, GDR) | `starkes`, `mutu`, `pmkp`, `akreditasi` |
| Medical Ops | `mel-medical-ops` | `agent_overview`, `daftar_dokumen`, `cari_dokumen`, `baca_dokumen` | none (no `baca_medify`) | `pedoman`, `pnpk`, `panduan-klinis`, `panduan_klinis` |
| Legal Ops | `mel-legal-ops` | `agent_overview`, `baca_task_vault`, `daftar_dokumen`, `cari_dokumen`, `baca_dokumen` | none (no `baca_medify`) | `07_legal`, `regulasi`, `perizinan`, `legal_regulatory` |
| People Ops | `mel-people-ops` | `agent_overview`, `baca_task_vault`, `baca_jadwal_struktural`, `baca_medify` | `staff` | none |
| Claims Ops | `mel-claims-ops` | `agent_overview`, `baca_task_vault`, `baca_medify` | `payer`, `satusehat` | none |
| Service Ops | `mel-service-ops` | `agent_overview`, `baca_task_vault`, `baca_warta`, `baca_medify` | `outpatient`, `igd_visits`, `patients` (visit counts, not payer mix, not IGD diagnosis labels) | none |
| Media Ops | `mel-media-ops` | `agent_overview`, `baca_warta` | none | none |

Other identities, for comparison:

| Id | Reads | Writes (token calls need a Director approval) | Clinical | Medify |
|---|---|---|---|---|
| `katt` | admin reads, including `baca_jadwal` | none | no | no |
| `atlasdot` | admin reads, knowledge, Medify | `ubah_status_tugas`, `simpan_jadwal` | no | legacy unsectioned view |
| `claude-duet` | overview, knowledge, task vault, morning brief, warta, Medify | none | no | legacy unsectioned view |
| `alice` | admin reads (including `baca_jadwal`), knowledge, Medify | `ubah_status_tugas`, `simpan_jadwal`, `buat_arahan`, `terbitkan_morning_brief`, `terbitkan_warta`, `sinkronkan_halaman`, `usulkan_edit_dokumen` | no | section view (all aggregate sections) |
| `grok-ops` | admin reads, Medify | `ubah_status_tugas`, `sinkronkan_halaman` | no | legacy unsectioned view |
| `director-legacy` | every non-clinical tool | all of those writes, after approval | no | legacy unsectioned view |
| `director` | all tools | direct (signed-in session) | yes | legacy unsectioned view |

The legacy Medify view is the smaller pre-section payload (bed census, today's visits, last inpatient day and month, registered-patient total). It does not gain finance, staff, or pharmacy. Ops bots that have `baca_medify` use the section view instead, so Finance Ops can see finance aggregates and People Ops cannot.

A pull older than 24 hours is still returned, with `segar: false` and the note `Data lebih dari 24 jam: tidak segar.`

## Tokens

Hashes only on the server. Generate a token locally:

```bash
node dashboard/scripts/mcp-agent-token.mjs mel-finance-ops
```

The command prints the raw token once and the SHA-256 hex. Put the hash in that bot's variable (or two hashes, comma-separated, while rotating). Put the raw token only in the bot platform. Do not commit it, and do not paste it into chat or a prompt.

| Bot | Environment variable |
|---|---|
| Executive Ops | `MELINDAOS_MCP_MEL_EXEC_OPS_TOKEN_HASH` |
| Finance Ops | `MELINDAOS_MCP_MEL_FINANCE_OPS_TOKEN_HASH` |
| Hospital Ops | `MELINDAOS_MCP_MEL_HOSPITAL_OPS_TOKEN_HASH` |
| Quality Ops | `MELINDAOS_MCP_MEL_QUALITY_OPS_TOKEN_HASH` |
| Medical Ops | `MELINDAOS_MCP_MEL_MEDICAL_OPS_TOKEN_HASH` |
| Legal Ops | `MELINDAOS_MCP_MEL_LEGAL_OPS_TOKEN_HASH` |
| People Ops | `MELINDAOS_MCP_MEL_PEOPLE_OPS_TOKEN_HASH` |
| Claims Ops | `MELINDAOS_MCP_MEL_CLAIMS_OPS_TOKEN_HASH` |
| Service Ops | `MELINDAOS_MCP_MEL_SERVICE_OPS_TOKEN_HASH` |
| Media Ops | `MELINDAOS_MCP_MEL_MEDIA_OPS_TOKEN_HASH` |

The same hash may instead sit under that id in `MELINDAOS_MCP_AGENT_TOKENS`. Setting both for one bot refuses every token (503) so a typo cannot leave two live credentials. A hash reused across agents also refuses every token.

`MELINDAOS_MCP_TOKEN_HASHES` still maps other legacy names to `director-legacy`. An Ops bot id in that list is reserved and refuses every token (503). That is the path that used to run per-bot names as `director-legacy`. Do not use it for these ten bots. `grok-ops` is not a legacy name; it is an agent id in `MELINDAOS_MCP_AGENT_TOKENS`.

A missing or unknown bearer is 401. An empty bearer is 401.

## Not in this matrix

- Small-cell suppression (hiding counts below 5) is not applied. Aggregates are returned as stored.
- Claims pending, dispute age, wait time, complaints, per-indicator INM, and per-staff STR/SIP are not in the Medify snapshot. Those bots get only the sections above, and should say the source is not connected when the number they need is absent.
- No bot receives a Supabase, Drive, Gmail, Notion, Search Console, or Hostinger connector through this server.
- MAAF's `ALL_ACCESS` actor is a different gateway and is not an Ops bot identity.
