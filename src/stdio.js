// Mode stdio untuk Claude Desktop / Claude Code: node src/stdio.js
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildMcpServer } from './mcp.js';
import { init, startSweeper } from './store.js';
import { startJobWorker } from './service.js';

await init();
startSweeper();
startJobWorker();
await buildMcpServer().connect(new StdioServerTransport());
console.error('teman-seller-studio MCP (stdio) siap');
