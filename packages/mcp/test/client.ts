/** Starts the compiled connector the way Claude Code does, and speaks to it. */
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Result } from "../src/result.ts";

const server = fileURLToPath(new URL("../dist/server.js", import.meta.url));

/** The protocol before and after July 2026. */
export const eras = ["legacy", "modern"] as const;

export interface Connector {
  client: Client;
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; data: any; isError: boolean }>;
  /** What it wrote for people who look for a fault. */
  log(): string;
}

export async function connect(era: (typeof eras)[number], project: string, env: Record<string, string> = {}): Promise<Connector> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [server],
    cwd: project,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", CLAUDE_PROJECT_DIR: project, ...env },
    stderr: "pipe",
  });
  let log = "";
  transport.stderr?.on("data", (chunk) => (log += String(chunk)));
  const versionNegotiation = { mode: era === "legacy" ? ("legacy" as const) : { pin: "2026-07-28" } };
  const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation });
  await client.connect(transport);
  return {
    client,
    log: () => log,
    async call(name, args) {
      const { content, structuredContent, isError } = (await client.callTool({ name, arguments: args }, { timeout: 600_000 })) as Result;
      return { text: content.map(({ text }) => text).join("\n"), data: structuredContent, isError: isError === true };
    },
  };
}
