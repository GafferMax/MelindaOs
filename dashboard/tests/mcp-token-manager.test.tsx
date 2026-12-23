// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpTokenManager } from "@/components/mcp/mcp-token-manager";

const TOKEN_ID = "1b6f7b8e-2f5c-4c53-9d63-0a5f2f6a1111";
const NEW_TOKEN_ID = "2b6f7b8e-2f5c-4c53-9d63-0a5f2f6a2222";
const RAW_TOKEN = "mos_ag_abcdefghijklmnopqrstuvwxyz0123456789ABCD";
const ENDPOINT = "https://melindaos.example.test/api/mcp";

type TokenRecord = {
  id: string;
  label: string;
  preset: "read_only" | "read_write_approval";
  fingerprint: string;
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
};

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
let calls: Call[];
let tokens: TokenRecord[];
let listStatus: number;
let listError: string;

const INITIAL_TOKEN: TokenRecord = {
  id: TOKEN_ID,
  label: "Asisten operasional",
  preset: "read_only",
  fingerprint: "abcd1234",
  createdBy: "director:dir-1",
  createdAt: "2026-12-23T02:00:00Z",
  lastUsedAt: null,
  revokedAt: null,
  revokedBy: null,
};

function fetchMock(url: string, init: RequestInit = {}): Promise<Response> {
  const method = init.method ?? "GET";
  const headers = (init.headers ?? {}) as Record<string, string>;
  calls.push({ url, method, headers, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });

  if (url === "/api/director/session") {
    return Promise.resolve(Response.json({ csrfToken: "csrf-mcp-test" }));
  }
  if (url === "/api/director/mcp-tokens" && method === "GET") {
    if (listStatus !== 200) {
      return Promise.resolve(Response.json({ error: listError }, { status: listStatus }));
    }
    return Promise.resolve(Response.json({ tokens, endpoint: ENDPOINT }));
  }
  if (url === "/api/director/mcp-tokens" && method === "POST") {
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as { label: string; preset: TokenRecord["preset"] }) : { label: "", preset: "read_write_approval" as const };
    const created: TokenRecord = {
      id: NEW_TOKEN_ID,
      label: body.label,
      preset: body.preset,
      fingerprint: "9876fedc",
      createdBy: "director:dir-1",
      createdAt: "2026-12-23T03:00:00Z",
      lastUsedAt: null,
      revokedAt: null,
      revokedBy: null,
    };
    tokens = [created, ...tokens];
    return Promise.resolve(Response.json({ token: created, rawToken: RAW_TOKEN, endpoint: ENDPOINT }, { status: 201 }));
  }
  if (url === `/api/director/mcp-tokens/${TOKEN_ID}/revoke` && method === "POST") {
    tokens = tokens.map((token) =>
      token.id === TOKEN_ID
        ? { ...token, revokedAt: "2026-12-23T04:00:00Z", revokedBy: "director:dir-1" }
        : token,
    );
    const updated = tokens.find((token) => token.id === TOKEN_ID)!;
    return Promise.resolve(Response.json({ token: updated }));
  }
  return Promise.resolve(Response.json({ error: "Not found" }, { status: 404 }));
}

beforeEach(() => {
  calls = [];
  tokens = [INITIAL_TOKEN];
  listStatus = 200;
  listError = "";
  vi.stubGlobal("fetch", vi.fn(fetchMock));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("McpTokenManager", () => {
  it("loads token list and endpoint from GET /api/director/mcp-tokens", async () => {
    render(<McpTokenManager />);
    expect(await screen.findByText("Asisten operasional")).toBeTruthy();
    expect(screen.getByText(ENDPOINT)).toBeTruthy();
    for (const name of ["Nama", "Izin", "Sidik jari", "Terakhir dipakai", "Status"]) {
      expect(screen.getByRole("columnheader", { name })).toBeTruthy();
    }
    const table = screen.getByRole("table");
    expect(within(table).getByText("Baca saja (8 tool non-klinis)")).toBeTruthy();
    expect(within(table).getByText("abcd1234")).toBeTruthy();
    expect(within(table).getByText("Belum pernah")).toBeTruthy();
    expect(within(table).getByText("Aktif")).toBeTruthy();
  });

  it("creates a token, shows rawToken once, copies it, and clears it on Tutup", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    render(<McpTokenManager />);
    await screen.findByText("Asisten operasional");

    fireEvent.change(screen.getByLabelText("Nama agent"), { target: { value: "Agent keuangan" } });
    fireEvent.change(screen.getByLabelText("Level izin"), { target: { value: "read_write_approval" } });
    fireEvent.click(screen.getByRole("button", { name: "Buat token" }));

    const reveal = await screen.findByRole("region", { name: "Token MCP baru" });
    expect(within(reveal).getByText("Token baru untuk Agent keuangan")).toBeTruthy();
    expect(within(reveal).getByText(RAW_TOKEN)).toBeTruthy();

    const post = calls.find((call) => call.method === "POST" && call.url === "/api/director/mcp-tokens");
    expect(post?.body).toEqual({ label: "Agent keuangan", preset: "read_write_approval" });
    expect(post?.headers["X-CSRF-Token"]).toBe("csrf-mcp-test");

    fireEvent.click(within(reveal).getByRole("button", { name: "Salin token" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(RAW_TOKEN));
    expect(await within(reveal).findByRole("status")).toBeTruthy();
    expect(within(reveal).getByRole("status").textContent).toBe("Tersalin.");

    fireEvent.click(within(reveal).getByRole("button", { name: "Tutup" }));
    expect(screen.queryByRole("region", { name: "Token MCP baru" })).toBeNull();
    expect(screen.queryByText(RAW_TOKEN)).toBeNull();
  });

  it("revokes an active token with CSRF header and updates row to Dicabut", async () => {
    render(<McpTokenManager />);
    await screen.findByText("Asisten operasional");

    fireEvent.click(screen.getByRole("button", { name: "Cabut" }));

    await waitFor(() => {
      const revokeCall = calls.find((call) => call.url === `/api/director/mcp-tokens/${TOKEN_ID}/revoke`);
      expect(revokeCall?.method).toBe("POST");
      expect(revokeCall?.headers["X-CSRF-Token"]).toBe("csrf-mcp-test");
    });

    const table = screen.getByRole("table");
    expect(await within(table).findByText("Dicabut")).toBeTruthy();
    expect(within(table).queryByRole("button", { name: "Cabut" })).toBeNull();
  });

  it("shows server error message in plain role=alert when API returns 503", async () => {
    listStatus = 503;
    listError = "Tabel token agent MCP belum diterapkan di database. Jalankan migrasi 202612230001 terlebih dahulu.";

    render(<McpTokenManager />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(listError);
  });
});
