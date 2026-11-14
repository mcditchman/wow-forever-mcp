import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";

export const ok = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, (_k, v) => (v === undefined ? undefined : v), 1) }],
});

export const fail = (e: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }],
});

/** Returns the `tool()` registration helper bound to a server. */
export function createTool(server: McpServer) {
  return function tool<S extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: S,
    run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  ): void {
    server.registerTool(
      name,
      { description, inputSchema, annotations: { readOnlyHint: true, openWorldHint: true } },
      (async (args: any) => {
        try {
          return ok(await run(args));
        } catch (e) {
          return fail(e);
        }
      }) as any,
    );
  };
}

export type ToolFn = ReturnType<typeof createTool>;
