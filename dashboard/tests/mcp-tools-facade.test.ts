import { describe, expect, it } from "vitest";
import { MCP_CANONICAL_TOOLS } from "../lib/mcp/agents";
import { MCP_TOOLS } from "../lib/mcp/tool-schemas";
import { executeMcpTool, MCP_TOOLS as FACADE_TOOLS, McpToolError } from "../lib/mcp/tools";

describe("MCP modular facade", () => {
  it("keeps all 21 canonical tools in tool-schemas and re-exports them from tools.ts", () => {
    expect(MCP_TOOLS.map((t) => t.name)).toEqual([...MCP_CANONICAL_TOOLS]);
    expect(FACADE_TOOLS).toBe(MCP_TOOLS);
    expect(typeof executeMcpTool).toBe("function");
    expect(new McpToolError("x")).toBeInstanceOf(Error);
  });
});
