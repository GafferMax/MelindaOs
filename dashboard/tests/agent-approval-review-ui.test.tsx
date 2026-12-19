// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentApprovalReview } from "@/components/agents/agent-approval-review";

const pending = {
  id: "00000000-0000-4000-8000-0000000000b1", requester: "evelyn", tool: "ubah_status_tugas", resource: "task:T-1",
  summary: 'evelyn: Ubah status "<b>Audit</b>" menjadi selesai', args: { task_id: "T-1", status: "selesai", catatan: "<i>dari agent</i>" }, status: "pending",
  expiresAt: "2026-11-29T08:00:00.000Z", decidedBy: null, decidedAt: null, completedAt: null, createdAt: "2026-11-28T08:00:00.000Z",
};

function stubFetch(decide: () => Response = () => Response.json({ approval: { ...pending, status: "approved" } })) {
  let rows = [pending];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/director/session")) return Response.json({ csrfToken: "csrf-synthetic" });
    if (url === "/api/director/agent-approvals?status=pending") return Response.json({ approvals: rows });
    if (url === `/api/director/agent-approvals/${pending.id}` && init?.method === "POST") {
      const response = decide();
      if (response.ok) rows = [];
      return response;
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("agent approval panel", () => {
  it("shows tool, resource, requester and summary as text", async () => {
    stubFetch();
    const { container } = render(<AgentApprovalReview />);
    expect(await screen.findByText("ubah_status_tugas · task:T-1")).toBeTruthy();
    expect(screen.getByText(/Peminta: evelyn/)).toBeTruthy();
    expect(container.innerHTML).toContain("&lt;b&gt;Audit&lt;/b&gt;");
    expect(container.querySelector("b")).toBeNull();
    // The full arguments are shown, as escaped text.
    expect(screen.getByText(/Argumen lengkap dari agent/)).toBeTruthy();
    expect(container.querySelector("pre")?.textContent).toContain('"catatan": "<i>dari agent</i>"');
    expect(container.querySelector("i")).toBeNull();
  });

  it("marks a request asked again after an unknown outcome, and only that one", async () => {
    const reopened = { ...pending, id: "00000000-0000-4000-8000-0000000000b2", tool: "sinkronkan_halaman", resource: "sinkron:2026-11-28", epoch: 1 };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.startsWith("/api/director/session")
      ? Response.json({ csrfToken: "csrf-synthetic" })
      : Response.json({ approvals: [{ ...pending, epoch: 0 }, reopened, { ...pending, id: "00000000-0000-4000-8000-0000000000b3", epoch: 3 }] })));
    render(<AgentApprovalReview />);
    const notes = await screen.findAllByRole("note");
    expect(notes).toHaveLength(2);
    expect(notes[0].textContent).toMatch(/Diajukan ulang \(ke-1\).*tidak diketahui.*menulis ulang/);
    // A request-keyed tool is not written twice, and the note says so instead of the rewrite warning.
    expect(notes[1].textContent).toMatch(/Diajukan ulang \(ke-3\).*tidak dibuat dua kali/);
  });

  it("approves with the CSRF token and the decision only, then reloads", async () => {
    const fetchMock = stubFetch();
    render(<AgentApprovalReview />);
    fireEvent.click(await screen.findByRole("button", { name: "Setujui" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/Disetujui/));
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(post?.[1]?.headers).toMatchObject({ "X-CSRF-Token": "csrf-synthetic" });
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ decision: "approved" });
    expect(await screen.findByText("Tidak ada permintaan yang menunggu.")).toBeTruthy();
  });

  it("shows the server's refusal", async () => {
    stubFetch(() => Response.json({ error: "Permintaan ini sudah kedaluwarsa." }, { status: 409 }));
    render(<AgentApprovalReview />);
    fireEvent.click(await screen.findByRole("button", { name: "Tolak" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Permintaan ini sudah kedaluwarsa.");
  });
});
