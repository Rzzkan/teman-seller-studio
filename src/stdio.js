// Mode stdio untuk Claude Desktop / Claude Code: node src/stdio.js
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildFullMcpServer } from './mcp-speech.js';
import { init, startSweeper } from './store.js';
import { startSweeper as startAudioSweeper } from './speech.js';

await init();
startSweeper();
startAudioSweeper();
await buildFullMcpServer().connect(new StdioServerTransport());
console.error('teman-seller-studio MCP (stdio) siap');
