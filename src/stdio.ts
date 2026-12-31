#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "astro") {
    const { astroCli } = await import("./astro/inspect.js");
    process.exitCode = await astroCli(args.slice(1));
    return;
  }
  if (args.length) {
    const { cli } = await import("./site-check/cli.js");
    process.exitCode = await cli(args);
    return;
  }
  const { createEzStatsServer } = await import("./server.js");
  const server = createEzStatsServer(process.env.EZSTATS_API_KEY, true);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error("[ezstats-mcp]", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
