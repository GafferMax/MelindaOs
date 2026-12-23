from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

import yaml
from mcp.server import MCPServer
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import Icon, ToolAnnotations

from melinda_maaf.mcp_auth import SHARED_AGENT_ID, BearerAuthMiddleware, get_current_producer_id

ALLOWED_HOSTS_ENV = "MELINDA_AGENT_MCP_ALLOWED_HOSTS"
ALLOWED_HOSTS_FALLBACK_ENV = "MCP_ALLOWED_HOSTS"

_LOCALHOST_HOSTS = ("127.0.0.1:*", "localhost:*", "[::1]:*")
_LOCALHOST_ORIGINS = ("http://127.0.0.1:*", "http://localhost:*", "http://[::1]:*")
_KNOWLEDGE_FOLDERS = (
    "01_HOSPITAL",
    "02_PATIENT_ACCESS",
    "03_INSURANCE",
    "04_BPJS",
    "05_REFERRAL",
    "06_CLINICAL_SAFETY",
    "07_LEGAL_REGULATORY",
    "08_AGENT_POLICY",
    "09_AGENT_ARCHITECTURE",
    "10_TOOL_CONTRACTS",
    "11_MACHINE_READABLE",
)
_GOVERNED_ROOTS = ("knowledge", "docs", "dashboard/schemas")
_SKIP_PARTS = {".git", ".venv", "__pycache__", "node_modules", ".next", "coverage", "sources"}
# The agent's own rules and tool grants are human-owned; APPROVED is a human review outcome, never an agent write.
_WRITE_PROTECTED_FOLDERS = ("08_AGENT_POLICY", "09_AGENT_ARCHITECTURE", "10_TOOL_CONTRACTS")
_APPROVED_STATUS = re.compile(r"""(?im)(?:^|[\s{,])"?status"?\s*:\s*["']?approved\b""")

_READ = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False)
_WRITE = ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=True, open_world_hint=False)

MCP_LOGO_URL = "https://melindaos.app/brand/melindaos-logo.png"
MCP_ICONS = [
    Icon(src=MCP_LOGO_URL, mime_type="image/png", sizes=["512x512"]),
    Icon(src="https://melindaos.app/branding/rsia-melinda-logo-official.png", mime_type="image/png", sizes=["512x512"]),
]

AGENT_INSTRUCTIONS = """\
Server MCP lokal MelindaOS untuk membaca dokumen knowledge dan file repo governed (serta menulis draf ke folder knowledge/).
1. Mulai dengan agent_overview untuk melihat jumlah dokumen knowledge.
2. Fakta rumah sakit: knowledge_search lalu knowledge_get. Status DRAF bukan fakta final; utamakan APPROVED.
3. Docs dan schema repo: files_list lalu file_read.
4. knowledge_write hanya untuk draf: folder 08_AGENT_POLICY, 09_AGENT_ARCHITECTURE, dan 10_TOOL_CONTRACTS serta status APPROVED ditolak.
5. Untuk data live dashboard (jadwal, Task Vault, Morning Brief, Warta, Medify), gunakan server remote melindaos-dashboard (/api/mcp).
Jangan mengarang fakta klinis, regulasi, atau jadwal; sebutkan sumber dan ketidakpastian."""

mcp = MCPServer(
    "MelindaOS Local Knowledge MCP",
    title="MelindaOS Local Knowledge MCP",
    instructions=AGENT_INSTRUCTIONS,
    website_url="https://melindaos.app",
    icons=MCP_ICONS,
)


def repo_root() -> Path:
    configured = os.getenv("MELINDAOS_ROOT", "").strip()
    if configured:
        return Path(configured).resolve()
    return Path(__file__).resolve().parents[3]


def _parse_csv(value: str) -> list[str]:
    return [item.strip() for item in value.split(",") if item.strip()]


def allowed_hosts() -> list[str]:
    raw = os.getenv(ALLOWED_HOSTS_ENV, "") or os.getenv(ALLOWED_HOSTS_FALLBACK_ENV, "")
    hosts = list(_LOCALHOST_HOSTS)
    for host in _parse_csv(raw):
        if host not in hosts:
            hosts.append(host)
        if ":" not in host and not host.startswith("[") and f"{host}:*" not in hosts:
            hosts.append(f"{host}:*")
    return hosts


def transport_security_settings() -> TransportSecuritySettings:
    return TransportSecuritySettings(
        enable_dns_rebinding_protection=True,
        allowed_hosts=allowed_hosts(),
        allowed_origins=list(_LOCALHOST_ORIGINS),
    )


# True only inside main() for the stdio transport, where the caller is the local process that started this server.
_STDIO_SESSION = False


def create_app() -> BearerAuthMiddleware:
    # Tokenless only while no extra host is allowed, and then only for a loopback peer (checked in the middleware from the
    # TCP peer address, not the Host header); widening the allowed hosts requires a bearer token.
    widened = bool(_parse_csv(os.getenv(ALLOWED_HOSTS_ENV, "") or os.getenv(ALLOWED_HOSTS_FALLBACK_ENV, "")))
    return BearerAuthMiddleware(
        mcp.streamable_http_app(transport_security=transport_security_settings()),
        credential_file_env="MELINDA_AGENT_MCP_BEARER_FILE",
        allow_tokenless=not widened,
    )


def _split_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    if not text.startswith("---"):
        return {}, text
    lines = text.splitlines()
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            fm_raw = "\n".join(lines[1:idx])
            body = "\n".join(lines[idx + 1 :])
            try:
                parsed = yaml.safe_load(fm_raw)
                return (parsed if isinstance(parsed, dict) else {}), body
            except yaml.YAMLError:
                return {}, text
    return {}, text


def _category_for(rel_path: str) -> str | None:
    name = Path(rel_path).name
    if rel_path.endswith(".prompt.md") or rel_path.startswith("knowledge/08_AGENT_POLICY/") or rel_path.startswith("knowledge/09_AGENT_ARCHITECTURE/"):
        return "B" if name.endswith(".md") else None
    if name.endswith(".json") and (rel_path.startswith("knowledge/11_MACHINE_READABLE/") or name.startswith("schema-")):
        return "C"
    if name.endswith(".md"):
        return "A"
    return None


def _declared_status(rel_path: str, raw: str) -> str:
    """The status the readers below would see, parsed the same way, so a write check cannot be fooled by YAML or JSON spelling."""
    if rel_path.endswith(".json"):
        try:
            data = json.loads(raw)
        except ValueError:
            return ""
        gov = data.get("governance") if isinstance(data, dict) else None
        status = (gov.get("status") if isinstance(gov, dict) else None) or (data.get("status") if isinstance(data, dict) else None)
        return str(status or "")
    fm, _ = _split_frontmatter(raw)
    gov = fm.get("governance") if isinstance(fm.get("governance"), dict) else {}
    return str(gov.get("status") or fm.get("status") or "")


def _doc_record(root: Path, file_path: Path) -> dict[str, Any] | None:
    rel = file_path.relative_to(root).as_posix()
    category = _category_for(rel)
    if category is None:
        return None
    try:
        raw = file_path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None

    if category == "C":
        try:
            data = json.loads(raw)
        except ValueError:
            return None
        gov = data.get("governance") if isinstance(data, dict) else None
        status = gov.get("status") if isinstance(gov, dict) else "DRAF"
        title = (data.get("title") if isinstance(data, dict) else None) or file_path.stem
        return {
            "path": rel,
            "category": "C",
            "doc_id": "",
            "title": str(title),
            "domain": "Machine readable",
            "department": "",
            "status": str(status or "DRAF"),
            "raw": raw,
        }

    fm, body = _split_frontmatter(raw)
    gov = fm.get("governance") if isinstance(fm.get("governance"), dict) else {}
    status = str(gov.get("status") or fm.get("status") or "DRAF")
    title = str(fm.get("title") or "").strip()
    if not title:
        match = re.search(r"^#\s+(.+)$", body, flags=re.MULTILINE)
        title = match.group(1).strip() if match else file_path.name
    return {
        "path": rel,
        "category": category,
        "doc_id": str(fm.get("doc_id") or ""),
        "title": title,
        "domain": str(fm.get("domain") or ("Agent policy" if category == "B" else "")),
        "department": str(fm.get("department") or ""),
        "status": status,
        "tags": fm.get("tags") if isinstance(fm.get("tags"), list) else [],
        "authority_level": str(fm.get("authority_level") or ""),
        "raw": raw,
    }


# Knowledge an agent may never list, search or read; only the operator's own stdio session (started by main()) sees it.
_AGENT_HIDDEN_AUTHORITY = "L5_CLINICAL_ONLY"
# Non-Markdown files (PDF sources) carry no frontmatter, so over HTTP the clinical folder is closed to the raw file tools.
_AGENT_HIDDEN_FILE_PREFIX = "knowledge/06_CLINICAL_SAFETY/"


def _hidden_from_caller(record: dict[str, Any] | None) -> bool:
    return not _STDIO_SESSION and record is not None and record.get("authority_level") == _AGENT_HIDDEN_AUTHORITY


def _file_hidden_from_caller(root: Path, target: Path) -> bool:
    if _STDIO_SESSION:
        return False
    rel = target.relative_to(root).as_posix()
    if rel.casefold().startswith(_AGENT_HIDDEN_FILE_PREFIX.casefold()):
        return True
    return rel.startswith("knowledge/") and _hidden_from_caller(_doc_record(root, target))


def _iter_knowledge_docs(root: Path) -> list[dict[str, Any]]:
    knowledge_dir = root / "knowledge"
    if not knowledge_dir.is_dir():
        return []
    docs: list[dict[str, Any]] = []
    for folder in _KNOWLEDGE_FOLDERS:
        base = knowledge_dir / folder
        if not base.is_dir():
            continue
        for file_path in sorted(base.rglob("*")):
            if not file_path.is_file() or any(part in _SKIP_PARTS for part in file_path.parts):
                continue
            record = _doc_record(root, file_path)
            if record is not None and not _hidden_from_caller(record):
                docs.append(record)
    return docs


def _safe_resolve_under(base: Path, candidate: str) -> Path | None:
    if not candidate or "\x00" in candidate:
        return None
    cleaned = candidate.strip().replace("\\", "/").lstrip("/")
    resolved_base = base.resolve()
    target = (resolved_base / cleaned).resolve()
    try:
        if not target.is_relative_to(resolved_base):
            return None
    except ValueError:
        return None
    return target


@mcp.tool(
    name="agent_overview",
    description="Ringkasan server MCP lokal MelindaOS: identitas agent bersama dan jumlah dokumen knowledge.",
    annotations=_READ,
)
def agent_overview() -> dict[str, Any]:
    root = repo_root()
    docs = _iter_knowledge_docs(root)
    return {
        "status": "ok",
        "access_mode": "ALL_ACCESS",
        "icon_url": MCP_LOGO_URL,
        "caller_agent": get_current_producer_id(),
        "agent": SHARED_AGENT_ID,
        "knowledge_count": len(docs),
        "approved_count": sum(1 for d in docs if d["status"] == "APPROVED"),
        "draft_count": sum(1 for d in docs if d["status"] != "APPROVED"),
    }


@mcp.tool(
    name="knowledge_list",
    description="Daftar dokumen knowledge MelindaOS (mencakup APPROVED dan DRAF). Filter opsional: category (A/B/C), domain, department, status, q, limit, offset.",
    annotations=_READ,
)
def knowledge_list(
    category: str | None = None,
    domain: str | None = None,
    department: str | None = None,
    status: str | None = None,
    q: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    docs = _iter_knowledge_docs(repo_root())
    if category:
        cat_u = category.strip().upper()
        docs = [d for d in docs if d["category"] == cat_u]
    if domain:
        dom_l = domain.strip().lower()
        docs = [d for d in docs if dom_l in d["domain"].lower()]
    if department:
        dept_l = department.strip().lower()
        docs = [d for d in docs if dept_l in d["department"].lower()]
    if status:
        st_u = status.strip().upper()
        docs = [d for d in docs if d["status"].upper() == st_u]
    if q:
        q_l = q.strip().lower()
        docs = [
            d for d in docs
            if q_l in d["title"].lower() or q_l in d["doc_id"].lower() or q_l in d["path"].lower()
        ]

    safe_limit = max(1, min(limit, 200))
    safe_offset = max(0, offset)
    page = docs[safe_offset : safe_offset + safe_limit]
    return {
        "total": len(docs),
        "offset": safe_offset,
        "limit": safe_limit,
        "documents": [
            {k: v for k, v in d.items() if k != "raw"}
            for d in page
        ],
    }


@mcp.tool(
    name="knowledge_search",
    description="Cari dokumen di seluruh knowledge MelindaOS (judul, doc_id, tag, dan isi).",
    annotations=_READ,
)
def knowledge_search(query: str, limit: int = 20) -> dict[str, Any]:
    if not query or not query.strip():
        return {"status": "invalid_request", "reason": "query is required"}
    terms = [t for t in query.strip().lower().split() if t]
    docs = _iter_knowledge_docs(repo_root())
    scored: list[tuple[int, dict[str, Any], str]] = []
    for doc in docs:
        haystack = f"{doc['title']}\n{doc['doc_id']}\n{doc['path']}\n{doc['raw']}".lower()
        hits = sum(1 for term in terms if term in haystack)
        if hits == 0:
            continue
        title_hits = sum(2 for term in terms if term in doc["title"].lower() or term in doc["doc_id"].lower())
        score = hits * 10 + title_hits
        first_pos = min((haystack.find(term) for term in terms if term in haystack), default=0)
        raw_start = max(0, first_pos - 80)
        snippet = re.sub(r"\s+", " ", doc["raw"][raw_start : raw_start + 220]).strip()
        scored.append((score, doc, snippet))
    scored.sort(key=lambda item: (-item[0], item[1]["path"]))
    safe_limit = max(1, min(limit, 100))
    results = []
    for score, doc, snippet in scored[:safe_limit]:
        results.append({
            "path": doc["path"],
            "doc_id": doc["doc_id"],
            "title": doc["title"],
            "category": doc["category"],
            "domain": doc["domain"],
            "status": doc["status"],
            "match": "full" if score >= len(terms) * 10 else "partial",
            "snippet": snippet,
        })
    return {"query": query, "count": len(results), "results": results}


@mcp.tool(
    name="knowledge_get",
    description="Baca isi lengkap satu dokumen knowledge berdasarkan path relatif atau doc_id.",
    annotations=_READ,
)
def knowledge_get(path: str) -> dict[str, Any]:
    if not path or not path.strip():
        return {"status": "invalid_request", "reason": "path is required"}
    root = repo_root()
    query = path.strip().replace("\\", "/").lstrip("/")
    candidates = [query]
    if not query.startswith("knowledge/"):
        candidates.append(f"knowledge/{query}")
    for candidate in candidates:
        resolved = _safe_resolve_under(root / "knowledge", candidate.removeprefix("knowledge/"))
        if resolved and resolved.is_file() and not _file_hidden_from_caller(root, resolved):
            record = _doc_record(root, resolved)
            if record:
                return {"status": "ok", "document": record}
            return {
                "status": "ok",
                "document": {
                    "path": resolved.relative_to(root).as_posix(),
                    "content": resolved.read_text(encoding="utf-8", errors="replace"),
                },
            }
    for doc in _iter_knowledge_docs(root):
        if doc["doc_id"] and doc["doc_id"].lower() == query.lower():
            return {"status": "ok", "document": doc}
    return {"status": "not_found", "reason": f"Dokumen '{path}' tidak ditemukan."}


@mcp.tool(
    name="knowledge_write",
    description="Tulis atau perbarui file dokumen/draf di dalam folder knowledge/ (all-access; path traversal di luar knowledge/ ditolak).",
    annotations=_WRITE,
)
def knowledge_write(path: str, content: str) -> dict[str, Any]:
    if not path or not path.strip():
        return {"status": "invalid_request", "reason": "path is required"}
    root = repo_root()
    knowledge_dir = root / "knowledge"
    cleaned = path.strip().replace("\\", "/").lstrip("/")
    if cleaned.startswith("knowledge/"):
        cleaned = cleaned.removeprefix("knowledge/")
    target = _safe_resolve_under(knowledge_dir, cleaned)
    if target is None or any(part in _SKIP_PARTS for part in target.relative_to(knowledge_dir).parts):
        return {"status": "invalid_request", "reason": "Path harus berada di dalam knowledge/ yang valid."}
    rel = "knowledge/" + target.relative_to(knowledge_dir).as_posix()
    protected = {folder.casefold() for folder in _WRITE_PROTECTED_FOLDERS}
    if target.relative_to(knowledge_dir).parts[0].casefold() in protected or rel.casefold().endswith(".prompt.md"):
        return {"status": "forbidden", "reason": "Kebijakan agen dan kontrak tool hanya diubah manusia."}
    if _APPROVED_STATUS.search(content) or _declared_status(rel, content).strip().upper() == "APPROVED":
        return {"status": "forbidden", "reason": "Status APPROVED hanya dipasang lewat tinjauan manusia; simpan sebagai DRAF."}
    if target.is_file():
        try:
            existing = target.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            existing = ""
        if _declared_status(rel, existing).strip().upper() == "APPROVED":
            return {"status": "forbidden", "reason": "Dokumen APPROVED hanya diubah lewat tinjauan manusia."}
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    return {
        "status": "written",
        "path": target.relative_to(root).as_posix(),
        "bytes": len(content.encode("utf-8")),
        "agent": get_current_producer_id(),
    }


@mcp.tool(
    name="files_list",
    description="Daftar file di folder governed (knowledge, docs, dashboard/schemas).",
    annotations=_READ,
)
def files_list(folder: str = "docs") -> dict[str, Any]:
    root = repo_root()
    normalized = folder.strip().replace("\\", "/").strip("/")
    if normalized not in _GOVERNED_ROOTS:
        return {
            "status": "invalid_request",
            "reason": f"Folder harus salah satu dari: {', '.join(_GOVERNED_ROOTS)}",
        }
    base = root / normalized
    if not base.is_dir():
        return {"folder": normalized, "files": []}
    files = [
        p.relative_to(root).as_posix()
        for p in sorted(base.rglob("*"))
        if p.is_file() and not any(part in _SKIP_PARTS for part in p.parts) and not _file_hidden_from_caller(root, p)
    ]
    return {"folder": normalized, "count": len(files), "files": files[:500]}


@mcp.tool(
    name="file_read",
    description="Baca isi file dari folder governed (knowledge/, docs/, atau dashboard/schemas/).",
    annotations=_READ,
)
def file_read(path: str) -> dict[str, Any]:
    root = repo_root()
    cleaned = path.strip().replace("\\", "/").lstrip("/")
    for allowed_root in _GOVERNED_ROOTS:
        if cleaned == allowed_root or cleaned.startswith(f"{allowed_root}/"):
            rel = cleaned.removeprefix(f"{allowed_root}/")
            target = _safe_resolve_under(root / allowed_root, rel)
            if target and target.is_file() and not _file_hidden_from_caller(root, target):
                return {
                    "status": "ok",
                    "path": target.relative_to(root).as_posix(),
                    "content": target.read_text(encoding="utf-8", errors="replace"),
                }
            return {"status": "not_found", "reason": f"File '{path}' tidak ditemukan."}
    return {"status": "invalid_request", "reason": "Path di luar folder governed yang diizinkan."}


app = create_app()


def main() -> None:
    global _STDIO_SESSION
    transport = os.getenv("MELINDA_AGENT_MCP_TRANSPORT", "stdio").strip().lower()
    if transport == "streamable-http":
        # Serve the wrapped app, never the SDK's bare one: the bearer and host checks live in create_app.
        import uvicorn

        # No proxy headers: the peer address the tokenless loopback check reads must be the real TCP peer.
        uvicorn.run(create_app(), host="127.0.0.1", port=int(os.getenv("MELINDA_AGENT_MCP_PORT", "8000")), proxy_headers=False)
    else:
        _STDIO_SESSION = True
        mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
