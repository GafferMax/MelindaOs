import asyncio

from melinda_agent_mcp import server as agent_mcp
from melinda_maaf.mcp_auth import get_current_producer_id


def _run_auth_request(middleware, headers=(), client=("127.0.0.1", 50000)):
    messages = []
    observed = {}

    async def app(scope, receive, send):
        observed["producer"] = get_current_producer_id()
        await send({"type": "http.response.start", "status": 204, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        messages.append(message)

    middleware.app = app
    scope = {"type": "http", "method": "POST", "path": "/mcp", "headers": list(headers), "client": client}
    asyncio.run(middleware(scope, receive, send))
    return messages[0]["status"], observed.get("producer")


def test_agent_overview_reports_one_shared_agent():
    overview = agent_mcp.agent_overview()
    assert overview["status"] == "ok"
    assert overview["access_mode"] == "ALL_ACCESS"
    assert overview["agent"] == "ALL_ACCESS"
    assert "agents" not in overview
    assert "maaf_tools" not in overview
    assert "dashboard_url_configured" not in overview
    assert overview["knowledge_count"] > 0


def test_server_exposes_only_local_repo_tools():
    tool_names = {tool.name for tool in asyncio.run(agent_mcp.mcp.list_tools())}
    assert tool_names == {
        "agent_overview",
        "knowledge_list",
        "knowledge_search",
        "knowledge_get",
        "knowledge_write",
        "files_list",
        "file_read",
    }
    assert "dashboard_mcp_call" not in tool_names
    assert "maaf_call" not in tool_names


def test_preserved_maaf_modules_import_cleanly():
    from melinda_maaf.mcp_auth import BearerAuthMiddleware
    from melinda_maaf.simrs_aggregate import main

    assert callable(main)
    assert BearerAuthMiddleware is not None


def test_knowledge_list_search_and_get_work_without_allowlist():
    listed = agent_mcp.knowledge_list(limit=5)
    assert listed["total"] > 0
    assert len(listed["documents"]) == 5

    first_path = listed["documents"][0]["path"]
    fetched = agent_mcp.knowledge_get(first_path)
    assert fetched["status"] == "ok"
    assert fetched["document"]["path"] == first_path

    searched = agent_mcp.knowledge_search("Melinda", limit=5)
    assert searched["count"] >= 0


def test_knowledge_write_writes_inside_sandboxed_knowledge_root(tmp_path, monkeypatch):
    (tmp_path / "knowledge" / "01_HOSPITAL").mkdir(parents=True)
    monkeypatch.setenv("MELINDAOS_ROOT", str(tmp_path))

    res = agent_mcp.knowledge_write("01_HOSPITAL/test-draft.md", "# Test Draft\n")
    assert res["status"] == "written"
    assert res["path"] == "knowledge/01_HOSPITAL/test-draft.md"
    assert (tmp_path / "knowledge" / "01_HOSPITAL" / "test-draft.md").read_text(encoding="utf-8") == "# Test Draft\n"

    bad = agent_mcp.knowledge_write("../outside.md", "nope")
    assert bad["status"] == "invalid_request"


def test_knowledge_write_refuses_policy_contracts_and_approved_status(tmp_path, monkeypatch):
    for folder in ("01_HOSPITAL", "08_AGENT_POLICY/core", "10_TOOL_CONTRACTS/mcp"):
        (tmp_path / "knowledge" / folder).mkdir(parents=True)
    monkeypatch.setenv("MELINDAOS_ROOT", str(tmp_path))

    assert agent_mcp.knowledge_write("08_AGENT_POLICY/core/rules.prompt.md", "# x\n")["status"] == "forbidden"
    assert agent_mcp.knowledge_write("knowledge/10_TOOL_CONTRACTS/mcp/tool-contracts.yaml", "tools: []\n")["status"] == "forbidden"
    approved = agent_mcp.knowledge_write("01_HOSPITAL/spo.md", "---\nstatus: APPROVED\n---\n# SPO\n")
    assert approved["status"] == "forbidden"
    assert agent_mcp.knowledge_write("01_HOSPITAL/data.json", '{"status": "approved"}')["status"] == "forbidden"
    assert not (tmp_path / "knowledge" / "01_HOSPITAL" / "spo.md").exists()
    assert agent_mcp.knowledge_write("01_HOSPITAL/spo.md", "---\nstatus: DRAF\n---\n# SPO\n")["status"] == "written"


def test_knowledge_write_refuses_approved_status_in_any_yaml_or_json_spelling(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_mcp, "repo_root", lambda: tmp_path)
    (tmp_path / "knowledge").mkdir()
    for content in (
        "---\nstatus: !!str APPROVED\n---\n# SPO\n",
        "---\nstatus: >-\n  APPROVED\n---\n# SPO\n",
        "---\na: &x APPROVED\nstatus: *x\n---\n# SPO\n",
        "---\ngovernance:\n  status: APPROVED\n---\n# SPO\n",
    ):
        assert agent_mcp.knowledge_write("01_HOSPITAL/spo.md", content)["status"] == "forbidden", content
    assert agent_mcp.knowledge_write("11_MACHINE_READABLE/x.json", '{"governance": {"status": "\u0041PPROVED"}}')["status"] == "forbidden"


def test_knowledge_write_refuses_agent_policy_files_and_approved_targets(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_mcp, "repo_root", lambda: tmp_path)
    (tmp_path / "knowledge" / "01_HOSPITAL").mkdir(parents=True)
    assert agent_mcp.knowledge_write("01_HOSPITAL/rules.prompt.md", "# x\n")["status"] == "forbidden"
    assert agent_mcp.knowledge_write("09_AGENT_ARCHITECTURE/x.md", "# x\n")["status"] == "forbidden"
    assert agent_mcp.knowledge_write("01_HOSPITAL/Rules.PROMPT.md", "# x\n")["status"] == "forbidden"
    assert agent_mcp.knowledge_write("08_agent_policy/x.md", "# x\n")["status"] == "forbidden"
    approved = tmp_path / "knowledge" / "01_HOSPITAL" / "spo.md"
    approved.write_text("---\nstatus: APPROVED\n---\n# SPO\n", encoding="utf-8")
    assert agent_mcp.knowledge_write("01_HOSPITAL/spo.md", "---\nstatus: DRAF\n---\n# SPO\n")["status"] == "forbidden"
    assert "APPROVED" in approved.read_text(encoding="utf-8")


def test_files_list_and_read_work_for_governed_docs():
    listed = agent_mcp.files_list("docs")
    assert listed["count"] > 0
    first = listed["files"][0]
    read_res = agent_mcp.file_read(first)
    assert read_res["status"] == "ok"
    assert first in read_res["path"]


def test_all_access_auth_supports_tokenless_local_and_master_token(monkeypatch):
    monkeypatch.delenv("MELINDAOS_MCP_TOKEN", raising=False)
    monkeypatch.delenv("MELINDAOS_MCP_TOKEN_HASH", raising=False)
    monkeypatch.delenv("MELINDA_AGENT_MCP_BEARER_FILE", raising=False)
    monkeypatch.delenv("MELINDA_AGENT_MCP_BEARER_MAP_FILE", raising=False)

    middleware = agent_mcp.create_app()
    status, producer = _run_auth_request(middleware, [(b"x-melinda-agent", b"ALFRED")])
    assert status == 204
    assert producer == "ALL_ACCESS"

    monkeypatch.setenv("MELINDAOS_MCP_TOKEN", "master-secret-for-test")
    rejected_status, _ = _run_auth_request(middleware, [(b"authorization", b"Bearer wrong")])
    assert rejected_status == 401

    accepted_status, accepted_producer = _run_auth_request(
        middleware,
        [(b"authorization", b"Bearer master-secret-for-test"), (b"x-melinda-agent", b"PARMA")],
    )
    assert accepted_status == 204
    assert accepted_producer == "ALL_ACCESS"


def test_all_access_mode_does_not_accept_a_tokenless_request_on_the_maaf_server(monkeypatch):
    from melinda_maaf.mcp_auth import BearerAuthMiddleware

    for var in ("MELINDAOS_MCP_TOKEN", "MELINDAOS_MCP_TOKEN_HASH", "MAAF_MCP_BEARER_FILE", "MELINDA_AGENT_MCP_BEARER_MAP_FILE", "MELINDA_AGENT_MCP_BEARER_FILE"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("MAAF_ALL_ACCESS", "1")
    status, producer = _run_auth_request(BearerAuthMiddleware(None))
    assert status == 503
    assert producer is None


def test_agent_server_refuses_tokenless_requests_once_allowed_hosts_are_widened(monkeypatch):
    for var in ("MELINDAOS_MCP_TOKEN", "MELINDAOS_MCP_TOKEN_HASH", "MELINDA_AGENT_MCP_BEARER_FILE", "MELINDA_AGENT_MCP_BEARER_MAP_FILE"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.delenv(agent_mcp.ALLOWED_HOSTS_FALLBACK_ENV, raising=False)
    monkeypatch.setenv(agent_mcp.ALLOWED_HOSTS_ENV, "agent.example.org")
    status, producer = _run_auth_request(agent_mcp.create_app(), [(b"x-melinda-agent", b"ALFRED")])
    assert status != 204
    assert producer is None


def test_agent_server_refuses_a_tokenless_request_from_a_remote_peer_even_with_a_localhost_host_header(monkeypatch):
    for var in ("MELINDAOS_MCP_TOKEN", "MELINDAOS_MCP_TOKEN_HASH", "MELINDA_AGENT_MCP_BEARER_FILE", "MELINDA_AGENT_MCP_BEARER_MAP_FILE",
                agent_mcp.ALLOWED_HOSTS_ENV, agent_mcp.ALLOWED_HOSTS_FALLBACK_ENV):
        monkeypatch.delenv(var, raising=False)
    status, producer = _run_auth_request(agent_mcp.create_app(), [(b"host", b"127.0.0.1:8000")], client=("203.0.113.7", 40000))
    assert status == 503
    assert producer is None
    assert _run_auth_request(agent_mcp.create_app(), [(b"host", b"127.0.0.1:8000")], client=("::1", 40000))[0] == 204
    assert _run_auth_request(agent_mcp.create_app(), [], client=None)[0] == 503
    # A proxy can rewrite the peer from a forwarding header, so a forwarded request is never treated as local.
    for header in (b"x-forwarded-for", b"forwarded", b"x-real-ip"):
        assert _run_auth_request(agent_mcp.create_app(), [(header, b"127.0.0.1")], client=("127.0.0.1", 40000))[0] == 503


def test_agent_server_refuses_when_the_configured_token_file_is_unreadable_or_empty(monkeypatch, tmp_path):
    for var in ("MELINDAOS_MCP_TOKEN", "MELINDAOS_MCP_TOKEN_HASH", "MELINDA_AGENT_MCP_BEARER_MAP_FILE",
                agent_mcp.ALLOWED_HOSTS_ENV, agent_mcp.ALLOWED_HOSTS_FALLBACK_ENV):
        monkeypatch.delenv(var, raising=False)
    empty = tmp_path / "empty-token"
    empty.write_bytes(b"  \n")
    for path in (str(tmp_path / "missing-token"), str(empty), "", "  "):
        monkeypatch.setenv("MELINDA_AGENT_MCP_BEARER_FILE", path)
        status, producer = _run_auth_request(agent_mcp.create_app(), [], client=("127.0.0.1", 40000))
        assert status == 503
        assert producer is None


def test_http_entry_point_serves_the_wrapped_app_on_loopback(monkeypatch):
    served = {}
    import uvicorn

    monkeypatch.setattr(uvicorn, "run", lambda app, host, port, proxy_headers: served.update(app=app, host=host, port=port, proxy_headers=proxy_headers))
    monkeypatch.setattr(agent_mcp, "_STDIO_SESSION", False)
    monkeypatch.setenv("MELINDA_AGENT_MCP_TRANSPORT", "streamable-http")
    agent_mcp.main()
    assert type(served["app"]).__name__ == "BearerAuthMiddleware"
    assert served["host"] == "127.0.0.1"
    assert served["proxy_headers"] is False
    assert agent_mcp._STDIO_SESSION is False


def _clinical_root(tmp_path):
    clinical = tmp_path / "knowledge" / "06_CLINICAL_SAFETY" / "sintetis"
    clinical.mkdir(parents=True)
    (clinical / "kb-klinis-sop-sintetis.md").write_text(
        '---\ndoc_id: "SOP-KLI-SINTETIS"\ntitle: "SOP Klinis Sintetis"\nauthority_level: L5_CLINICAL_ONLY\n'
        "governance:\n  status: APPROVED\n---\n# SOP Klinis Sintetis\n\nProsedur sintetis.\n",
        encoding="utf-8",
    )
    (clinical / "sumber.pdf").write_bytes(b"%PDF-1.4 sintetis")
    admin = tmp_path / "knowledge" / "01_HOSPITAL"
    admin.mkdir(parents=True)
    (admin / "kb-operasional-sintetis.md").write_text(
        '---\ndoc_id: "SOP-OPS-SINTETIS"\ntitle: "SOP Operasional Sintetis"\nauthority_level: L0_OBSERVE\n'
        "governance:\n  status: APPROVED\n---\n# SOP Operasional Sintetis\n\nProsedur sintetis.\n",
        encoding="utf-8",
    )
    return tmp_path


def test_http_caller_never_sees_l5_clinical_documents(tmp_path, monkeypatch):
    monkeypatch.setenv("MELINDAOS_ROOT", str(_clinical_root(tmp_path)))
    monkeypatch.setattr(agent_mcp, "_STDIO_SESSION", False)
    clinical = "knowledge/06_CLINICAL_SAFETY/sintetis/kb-klinis-sop-sintetis.md"
    listed = [d["path"] for d in agent_mcp.knowledge_list()["documents"]]
    assert listed == ["knowledge/01_HOSPITAL/kb-operasional-sintetis.md"]
    assert [r["path"] for r in agent_mcp.knowledge_search("sintetis")["results"]] == listed
    for target in (clinical, "06_CLINICAL_SAFETY/sintetis/kb-klinis-sop-sintetis.md", "SOP-KLI-SINTETIS"):
        assert agent_mcp.knowledge_get(target)["status"] == "not_found"
    assert agent_mcp.file_read(clinical)["status"] == "not_found"
    assert agent_mcp.file_read("knowledge/06_CLINICAL_SAFETY/sintetis/sumber.pdf")["status"] == "not_found"
    assert agent_mcp.files_list("knowledge")["files"] == listed
    assert agent_mcp.agent_overview()["knowledge_count"] == 1
    assert agent_mcp.knowledge_get("SOP-OPS-SINTETIS")["status"] == "ok"


def test_operator_stdio_session_still_reads_l5_clinical_documents(tmp_path, monkeypatch):
    monkeypatch.setenv("MELINDAOS_ROOT", str(_clinical_root(tmp_path)))
    monkeypatch.setattr(agent_mcp, "_STDIO_SESSION", True)
    assert len(agent_mcp.knowledge_list()["documents"]) == 2
    fetched = agent_mcp.knowledge_get("SOP-KLI-SINTETIS")
    assert fetched["status"] == "ok"
    assert fetched["document"]["authority_level"] == "L5_CLINICAL_ONLY"
    assert len(agent_mcp.files_list("knowledge")["files"]) == 3
