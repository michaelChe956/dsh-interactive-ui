/** 原生 e2e 的本地 Messages/SSE 假模型进程：只替代外部模型，其他链路仍走真实 DSH。 */
import { pathToFileURL } from 'node:url';

const packageEntry = process.env.MOCK_PACKAGE_ENTRY ?? '/tmp/iui-dsh/node_modules/@deepseek-ai/dsh-llm-mock-server/lib/index.js';
const { startMockLlmServer } = await import(pathToFileURL(packageEntry).href);
const args = JSON.stringify({
  title: '原生验收卡片',
  summary: '来自本地假模型的选择卡',
  view: {
    modes: ['inline', 'fullscreen'],
    root: 'main',
    components: [
      { id: 'main', type: 'Stack', children: ['period', 'go'] },
      { id: 'period', type: 'Choice', label: '报销周期', bind: '/period', writable: 'user', options: [{ value: '7d', label: '近七天' }, { value: '30d', label: '近三十天' }] },
      { id: 'go', type: 'Button', label: '继续分析', actionId: 'analyze' },
    ],
    actions: [{ id: 'analyze', kind: 'agent', read: ['/period'] }],
  },
  data: { period: '7d' },
});
const sequence = (process.env.MOCK_SEQUENCE ?? 'tool_call_success,success').split(',').filter(Boolean);
const server = await startMockLlmServer({
  host: '127.0.0.1',
  port: Number(process.env.MOCK_PORT ?? 0),
  apiKey: process.env.MOCK_API_KEY ?? 'mock-key',
  sequence,
  repeatLast: process.env.MOCK_REPEAT_LAST === '1',
  toolName: 'ui_present',
  toolArguments: process.env.MOCK_TOOL_ARGUMENTS ?? args,
  successText: process.env.MOCK_SUCCESS_TEXT ?? '模型已完成这次处理',
  chunkSize: 16,
  // 只记请求序号与脚本结果，不记录请求头、apiKey 或参数内容；需要时可另记消息角色与文本摘要
  onEvent: (event) => {
    console.log(JSON.stringify({ mock: 'llm', ...event }));
    if (event.type !== 'request') return;
    const last = server.requests.at(-1)?.body;
    // 记下每次请求发给模型的工具名，用来核对工具开放范围；只有名字，不含请求头、apiKey 或参数内容
    if (typeof last === 'object' && last !== null && Array.isArray(last.tools)) {
      console.log(`MOCK_TOOLS ${JSON.stringify(last.tools.map((tool) => tool.name))}`);
    }
    if (process.env.MOCK_DUMP_MESSAGES !== '1') return;
    const body = last;
    const messages = typeof body === 'object' && body !== null && Array.isArray(body.messages) ? body.messages : [];
    const summary = messages.map((message) => ({
      role: message.role,
      blocks: (Array.isArray(message.content) ? message.content : [{ type: 'text', text: String(message.content ?? '') }]).map((block) => ({
        type: block.type,
        name: block.name,
        text: String(block.text ?? block.partial_json ?? block.content ?? '').slice(0, 200),
      })),
    }));
    console.log(`MOCK_MESSAGES ${JSON.stringify(summary)}`);
  },
});
console.log(`MOCK_READY ${server.baseURL}`);
const close = async () => {
  await server.close();
};
process.once('SIGTERM', () => void close().finally(() => process.exit(0)));
process.once('SIGINT', () => void close().finally(() => process.exit(0)));
await new Promise(() => undefined);
