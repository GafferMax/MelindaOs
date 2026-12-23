import { apiBoundary } from "@/lib/director/director-api";
import { handleRevokeMcpToken } from "@/lib/mcp/tokens-api";
import { guard } from "@/lib/access/guard";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = guard(async (request: Request, { params }: { params: Promise<{ id: string }> }) =>
  apiBoundary(async () => handleRevokeMcpToken(request, (await params).id)),
);
