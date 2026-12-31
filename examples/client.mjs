import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';



export async function withServer(action) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/stdio.js', import.meta.url))],
    env: { EZSTATS_API_KEY: '' },
  });
  const client = new Client({ name: 'ezstats-mcp-examples', version: '0.1.0' });
  try {
    await client.connect(transport);
    return await action(client);
  } finally { await client.close(); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const url = process.argv[2];
    if (process.argv.length > 3) throw new TypeError('Pass at most one authorized public URL.');
    const result = await withServer(async client => {
      if (!url) return (await client.listTools()).tools.map(({ name, inputSchema }) => ({ name, inputSchema }));
      const reply = await client.callTool({ name: 'check_page', arguments: { url, format: 'json' } });
      if (reply.isError) throw new Error('Public page check returned an error.');
      return reply.structuredContent;
    });
    console.log(JSON.stringify(result, null, 2));
  } catch {
    console.error('Unable to complete the MCP request. Check the argument and installed dependencies.');
    process.exitCode = 1;
  }
}
