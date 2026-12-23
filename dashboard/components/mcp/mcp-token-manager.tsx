"use client";

import { type FormEvent, useCallback, useEffect, useState } from "react";
import { directorCsrfHeaders } from "@/lib/client-api";

const MCP_TOKEN_PRESETS = ["read_only", "read_write_approval"] as const;
type McpTokenPreset = (typeof MCP_TOKEN_PRESETS)[number];

const MCP_TOKEN_PRESET_LABELS: Readonly<Record<McpTokenPreset, string>> = {
  read_only: "Baca saja (8 tool non-klinis)",
  read_write_approval: "Baca dan tulis lewat persetujuan Direktur (18 tool non-klinis)",
};

type McpTokenRecord = {
  id: string;
  label: string;
  preset: McpTokenPreset;
  fingerprint: string;
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
};

type IssuedToken = {
  label: string;
  rawToken: string;
};

const DEFAULT_ENDPOINT = "https://melindaos.app/api/mcp";
const INPUT = "h-11 w-full min-w-0 rounded-lg border border-[var(--line)] bg-transparent px-3";
const BUTTON = "h-11 rounded-lg border border-[var(--line)] px-4 font-medium disabled:opacity-60";
const NETWORK_ERROR = "Tidak dapat menghubungi server. Coba lagi.";

const formatWhen = (iso: string | null) => {
  if (!iso) return "Belum pernah";
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : new Intl.DateTimeFormat("id-ID", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Asia/Jakarta",
      }).format(date);
};

class ApiError extends Error {}
const messageOf = (caught: unknown) => (caught instanceof ApiError ? caught.message : NETWORK_ERROR);

function errorText(body: unknown): string {
  return typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
    ? body.error
    : "Layanan token agent MCP belum tersedia.";
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init }).catch(() => {
    throw new ApiError(NETWORK_ERROR);
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(errorText(body));
  return body as T;
}

async function write<T>(url: string, body?: object): Promise<T> {
  const csrf = await directorCsrfHeaders().catch(() => {
    throw new ApiError(NETWORK_ERROR);
  });
  const headers: Record<string, string> = {
    ...csrf,
    ...(body ? { "Content-Type": "application/json" } : {}),
  };
  return call<T>(url, {
    method: "POST",
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

/** Director-only self-service MCP Bearer token management. Raw tokens live in React state only until dismissed. */
export function McpTokenManager() {
  const [tokens, setTokens] = useState<McpTokenRecord[]>([]);
  const [endpoint, setEndpoint] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<IssuedToken | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [copiedEndpoint, setCopiedEndpoint] = useState(false);
  const [label, setLabel] = useState("");
  const [preset, setPreset] = useState<McpTokenPreset>("read_write_approval");

  const activeEndpoint = endpoint || DEFAULT_ENDPOINT;

  const refresh = useCallback(async () => {
    const result = await call<{ tokens: McpTokenRecord[]; endpoint?: string }>("/api/director/mcp-tokens");
    setTokens(result.tokens);
    if (result.endpoint) setEndpoint(result.endpoint);
  }, []);

  useEffect(() => {
    let live = true;
    call<{ tokens: McpTokenRecord[]; endpoint?: string }>("/api/director/mcp-tokens")
      .then((result) => {
        if (!live) return;
        setTokens(result.tokens);
        if (result.endpoint) setEndpoint(result.endpoint);
      })
      .catch((caught: unknown) => {
        if (live) setError(messageOf(caught));
      });
    return () => {
      live = false;
    };
  }, []);

  async function act(task: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await task();
      await refresh().catch(() => undefined);
    } catch (caught: unknown) {
      setError(messageOf(caught));
    } finally {
      setBusy(false);
    }
  }

  function handleCreate(event: FormEvent) {
    event.preventDefault();
    const cleanLabel = label.trim();
    if (cleanLabel.length < 2) return;
    void act(async () => {
      const result = await write<{ token: McpTokenRecord; rawToken: string; endpoint?: string }>(
        "/api/director/mcp-tokens",
        { label: cleanLabel, preset },
      );
      setTokens((current) => [result.token, ...current]);
      if (result.endpoint) setEndpoint(result.endpoint);
      setIssued({ label: result.token.label, rawToken: result.rawToken });
      setCopiedToken(false);
      setLabel("");
    });
  }

  function handleRevoke(token: McpTokenRecord) {
    void act(async () => {
      const result = await write<{ token: McpTokenRecord }>(`/api/director/mcp-tokens/${token.id}/revoke`);
      setTokens((current) => current.map((item) => (item.id === token.id ? result.token : item)));
    });
  }

  async function copyEndpoint() {
    try {
      await navigator.clipboard.writeText(activeEndpoint);
      setCopiedEndpoint(true);
    } catch {
      setError("Tidak bisa menyalin alamat MCP secara otomatis.");
    }
  }

  async function copyToken() {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.rawToken);
      setCopiedToken(true);
    } catch {
      setError("Tidak bisa menyalin token secara otomatis. Salin secara manual.");
    }
  }

  return (
    <section aria-labelledby="mcp-tokens-title" className="grid gap-4">
      <header>
        <h2 id="mcp-tokens-title" className="m-0 text-[length:var(--type-title)] font-medium">
          Token agent MCP
        </h2>
        <p className="m-0 mt-1 text-[var(--muted)]">
          Buat atau cabut token Bearer untuk AI agent tanpa mengubah kode atau Vercel. Token klinis dan data pasien tetap hanya untuk sesi Direktur.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--line)] bg-[var(--surface)] p-4">
          <span className="font-medium">Alamat MCP</span>
          <code className="rounded-lg border border-[var(--line)] px-3 py-2 font-mono">{activeEndpoint}</code>
          <button type="button" className={BUTTON} onClick={() => void copyEndpoint()}>
            Salin alamat
          </button>
          {copiedEndpoint && (
            <span role="status" className="text-[var(--muted)]">
              Alamat tersalin.
            </span>
          )}
        </div>
      </header>

      {error && (
        <p role="alert" className="m-0 text-[var(--orange-ink)]">
          {error}
        </p>
      )}

      {issued && (
        <section aria-label="Token MCP baru" className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-4">
          <h3 className="m-0 text-[length:var(--type-title-sm)] font-medium">Token baru untuk {issued.label}</h3>
          <p className="m-0 mt-1 text-[var(--muted)]">
            Tampil sekali ini saja. Tempel di platform agent sebagai Bearer token; server hanya menyimpan hash-nya.
          </p>
          <p className="m-0 mt-3 overflow-x-auto">
            <code className="rounded-lg border border-[var(--line)] px-3 py-2 font-mono">{issued.rawToken}</code>
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button type="button" className={BUTTON} onClick={() => void copyToken()}>
              Salin token
            </button>
            <button
              type="button"
              className={BUTTON}
              onClick={() => {
                setIssued(null);
                setCopiedToken(false);
              }}
            >
              Tutup
            </button>
            {copiedToken && (
              <span role="status" className="text-[var(--muted)]">
                Tersalin.
              </span>
            )}
          </div>
        </section>
      )}

      <section aria-labelledby="mcp-token-create-title" className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-4">
        <h3 id="mcp-token-create-title" className="m-0 text-[length:var(--type-title-sm)] font-medium">
          Buat token
        </h3>
        <form onSubmit={handleCreate} className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          <div className="grid gap-1">
            <label htmlFor="mcp-token-label">Nama agent</label>
            <input
              id="mcp-token-label"
              type="text"
              required
              minLength={2}
              maxLength={60}
              placeholder="Misalnya: Asisten operasional"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              className={INPUT}
            />
          </div>
          <div className="grid gap-1">
            <label htmlFor="mcp-token-preset">Level izin</label>
            <select
              id="mcp-token-preset"
              value={preset}
              onChange={(event) => {
                const next = MCP_TOKEN_PRESETS.find((item) => item === event.target.value);
                if (next) setPreset(next);
              }}
              className={INPUT}
            >
              {MCP_TOKEN_PRESETS.map((item) => (
                <option key={item} value={item}>
                  {MCP_TOKEN_PRESET_LABELS[item]}
                </option>
              ))}
            </select>
          </div>
          <div className="flex items-end">
            <button type="submit" disabled={busy} className={`${BUTTON} w-full bg-[var(--accent)] text-white`}>
              Buat token
            </button>
          </div>
        </form>
      </section>

      <section aria-labelledby="mcp-token-list-title">
        <h3 id="mcp-token-list-title" className="m-0 mb-3 text-[length:var(--type-title-sm)] font-medium">
          Daftar token
        </h3>
        <div className="swiss-table-wrap">
          <table className="swiss-table">
            <thead>
              <tr>
                <th scope="col" className="text-left">Nama</th>
                <th scope="col" className="text-left">Izin</th>
                <th scope="col" className="text-left">Sidik jari</th>
                <th scope="col" className="text-left">Terakhir dipakai</th>
                <th scope="col" className="text-left">Status</th>
                <th scope="col" className="text-left"><span className="sr-only">Tindakan</span></th>
              </tr>
            </thead>
            <tbody>
              {tokens.map((token) => (
                <tr key={token.id}>
                  <th scope="row" className="text-left">{token.label}</th>
                  <td className="text-left">{MCP_TOKEN_PRESET_LABELS[token.preset] ?? token.preset}</td>
                  <td className="text-left font-mono">{token.fingerprint}</td>
                  <td className="text-left">{formatWhen(token.lastUsedAt)}</td>
                  <td className="text-left">{token.revokedAt ? "Dicabut" : "Aktif"}</td>
                  <td className="text-left">
                    {!token.revokedAt && (
                      <button type="button" disabled={busy} className={BUTTON} onClick={() => handleRevoke(token)}>
                        Cabut
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {tokens.length === 0 && <p className="m-0 text-[var(--muted)]">Belum ada token agent.</p>}
      </section>
    </section>
  );
}
