import { apiBoundary } from "@/lib/director/director-api";
import { handleCreateMcpToken, handleListMcpTokens } from "@/lib/mcp/tokens-api";
import { guard } from "@/lib/access/guard";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const GET = guard(async (request: Request) => apiBoundary(async () => handleListMcpTokens(request)));
export const POST = guard(async (request: Request) => apiBoundary(async () => handleCreateMcpToken(request)));
