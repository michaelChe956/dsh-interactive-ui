import { readFile, realpath } from 'node:fs/promises';
import { createRequire, findPackageJSON } from 'node:module';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const LOCK = { node: '24.17.0', dsh: '0.2.2-rc.3', piAi: '1.10.0', openai: '7.59.0' };
const CASE_DEADLINE_MS = 4000;
const PROVIDER = 'fixture';
const MODEL_ID = 'ui-present-fixture';
const API = 'openai-completions';
const BASE_URL = 'https://ui-present-fixture.invalid/v1';
const API_KEY = 'fixture-only-not-a-secret';
const USER_TEXT = '合成流检查';
const CANARY = 'ui-present-fixture-canary-325fe86';
const TOOLS = ['ui_present', 'ui_update'].map((name) => ({
  name,
  description: '合成工具声明，不接执行器',
  parameters: { type: 'object', properties: {} },
}));

class CheckError extends Error {
  constructor(label) {
    super(label);
    this.label = label;
  }
}

function check(condition, label) {
  if (!condition) throw new CheckError(label);
}

async function checkedPath(root, path) {
  const actual = await realpath(path);
  const child = relative(root, actual);
  check(child && !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`), 'RUNTIME_PATH');
  return actual;
}

async function checkVersion(root, manifestPath, name, version) {
  const path = await checkedPath(root, manifestPath);
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  check(manifest.name === name && manifest.version === version, 'RUNTIME_VERSION');
  return dirname(path);
}

async function loadRuntime(root) {
  check(process.versions.node === LOCK.node, 'NODE_VERSION');
  const runtimeRoot = await realpath(root);
  const adapterName = '@deepseek-ai/dsh-llm-pi-ai';
  const llmName = '@deepseek-ai/dsh-llm';
  const piAiName = '@earendil-works/pi-ai';
  const fromRoot = createRequire(join(runtimeRoot, 'package.json'));
  const adapter = await checkedPath(runtimeRoot, fromRoot.resolve(adapterName));
  const llm = await checkedPath(runtimeRoot, createRequire(adapter).resolve(llmName));
  await checkVersion(runtimeRoot, join(dirname(dirname(adapter)), 'package.json'), adapterName, LOCK.dsh);
  await checkVersion(runtimeRoot, join(dirname(dirname(llm)), 'package.json'), llmName, LOCK.dsh);
  // 从适配器实际使用的导入位置查找包，不能用运行时根的同名包替代嵌套副本。
  const piAiManifest = findPackageJSON(`${piAiName}/providers/all`, pathToFileURL(adapter));
  const piAiDir = await checkVersion(runtimeRoot, piAiManifest, piAiName, LOCK.piAi);
  const protocol = await checkedPath(runtimeRoot, join(piAiDir, 'dist/api/openai-completions.js'));
  // OpenAI SDK 不公开 package.json，从真实协议模块的位置解析其入口。
  const sdk = await checkedPath(runtimeRoot, createRequire(protocol).resolve('openai'));
  await checkVersion(runtimeRoot, join(dirname(sdk), 'package.json'), 'openai', LOCK.openai);

  const { PiAiAdapter } = await import(pathToFileURL(adapter));
  const { BlockAssembler, AssistantStreamAccumulator, LlmError, resolveRetryPolicy } = await import(pathToFileURL(llm));
  const { stream, streamSimple } = await import(pathToFileURL(protocol));
  check([PiAiAdapter, BlockAssembler, AssistantStreamAccumulator, LlmError, resolveRetryPolicy, stream, streamSimple]
    .every((value) => typeof value === 'function'), 'RUNTIME_EXPORTS');
  return { PiAiAdapter, BlockAssembler, AssistantStreamAccumulator, LlmError, resolveRetryPolicy, stream, streamSimple };
}

function makeCases() {
  const present = {
    title: '合成视图',
    summary: '仅检查参数解析',
    view: {
      components: [{ type: 'section', children: [{ type: 'text', text: '示例' }] }],
      actions: [{ id: 'next', label: '继续' }],
    },
    data: { canary: CANARY },
  };
  const update = { title: '合成更新', data: { revision: 2 } };
  const braceText = { ...present, summary: '字符串里的 } 还有中文' };
  const escaped = { ...present, summary: '他说 "继续"，路径 C:\\合成' };
  const json = JSON.stringify(present);
  const updateJson = JSON.stringify(update);
  const braceJson = JSON.stringify(braceText);
  const escapeJson = JSON.stringify(escaped);
  const quoteCut = escapeJson.indexOf(String.raw`\"`) + 1;
  const slashCut = escapeJson.indexOf(String.raw`\\`) + 1;
  const braceCut = braceJson.indexOf('} 还有中文') + 1;
  const closingFragments = [json.slice(0, -2), json.slice(-2, -1), json.slice(-1)];
  const truncated = json.slice(0, -1);

  const single = [{ id: 'call-present', name: 'ui_present' }];
  const pair = [...single, { id: 'call-update', name: 'ui_update' }];
  const ok = (args) => ({ outcome: 'tool-calls', args });
  const malformed = { outcome: 'MALFORMED_RESPONSE' };
  const cases = [
    { id: '01', parts: closingFragments, ...ok([present]) },
    { id: '02', parts: [braceJson.slice(0, braceCut), braceJson.slice(braceCut)], ...ok([braceText]) },
    {
      id: '03', parts: [escapeJson.slice(0, quoteCut), escapeJson.slice(quoteCut, slashCut), escapeJson.slice(slashCut)],
      ...ok([escaped]),
    },
    { id: '04', parts: [json, '}'], ...malformed },
    { id: '05', parts: [...closingFragments, closingFragments.at(-1)], ...malformed },
    { id: '06', parts: closingFragments, finishFrames: 2, ...ok([present]) },
    {
      id: '07', tools: pair,
      fragments: [[0, truncated], [1, updateJson.slice(0, -1)], [0, '}'], [1, '}']],
      ...ok([present, update]),
    },
    {
      id: '08', tools: [pair[1], pair[0]],
      fragments: [[0, updateJson.slice(0, -1)], [1, truncated], [0, '}'], [1, '}}']],
      ...malformed,
    },
    { id: '09', parts: [truncated], ...malformed },
    { id: '10', parts: [truncated], finishReason: 'length', outcome: 'max-tokens' },
    { id: '11', parts: [truncated], finishReason: null, outcome: 'TRANSPORT' },
    { id: '12', parts: [truncated], stall: 'cancel', outcome: 'ABORTED' },
    { id: '13', parts: [truncated], stall: 'idle', outcome: 'TIMEOUT' },
  ];
  return cases.map(({ parts, ...spec }) => ({
    tools: single,
    finishReason: 'tool_calls',
    finishFrames: 1,
    ...(parts ? { fragments: parts.map((part) => [0, part]) } : {}),
    ...spec,
  }));
}

function makeFrames(caseSpec) {
  const frame = (delta, finishReason = null) => `data: ${JSON.stringify({
    id: `chatcmpl-fixture-${caseSpec.id}`,
    object: 'chat.completion.chunk',
    created: 0,
    model: MODEL_ID,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
  const seen = new Set();
  const frames = caseSpec.fragments.map(([index, args]) => {
    const first = !seen.has(index);
    seen.add(index);
    const { id, name } = caseSpec.tools[index];
    return frame({ tool_calls: [{
      index,
      ...(first ? { id, type: 'function' } : {}),
      function: { ...(first ? { name } : {}), arguments: args },
    }] });
  });
  if (!caseSpec.stall && caseSpec.finishReason !== null) {
    for (let i = 0; i < caseSpec.finishFrames; i++) frames.push(frame({}, caseSpec.finishReason));
    frames.push('data: [DONE]\n\n');
  }
  return frames;
}

function makeTransport(caseSpec, signal, trace) {
  const frames = makeFrames(caseSpec);
  const encoder = new TextEncoder();
  return async (input, init) => {
    trace.requests++;
    const request = new Request(input, init);
    check(request.url === `${BASE_URL}/chat/completions` && request.method === 'POST'
      && request.headers.get('authorization') === `Bearer ${API_KEY}`, 'TRANSPORT_REQUEST');
    const body = await request.json();
    check(body.model === MODEL_ID && body.stream === true
      && body.messages?.length === 1 && body.messages[0].role === 'user' && body.messages[0].content === USER_TEXT
      && body.tools?.length === TOOLS.length && TOOLS.every((tool, i) => body.tools[i].type === 'function'
        && body.tools[i].function.name === tool.name && body.tools[i].function.parameters.type === 'object'), 'TRANSPORT_REQUEST');
    trace.accepted++;

    let onAbort;
    const stream = new ReadableStream({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        if (!caseSpec.stall) {
          controller.close();
          return;
        }
        onAbort = () => {
          trace.released = true;
          controller.error(signal.reason);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      },
      cancel() {
        if (onAbort) signal.removeEventListener('abort', onAbort);
        trace.released = true;
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
}

function appendDelta(grouped, index, id, args) {
  const previous = grouped.get(index);
  if (previous) {
    check(id === undefined || id === previous.id, 'DELTA_ID');
    previous.args += args;
  } else {
    check(typeof id === 'string' && id.length > 0, 'DELTA_ID');
    grouped.set(index, { id, args });
  }
}

function makeAdapter(runtime, caseSpec, trace) {
  const model = {
    id: MODEL_ID, name: MODEL_ID, provider: PROVIDER, api: API, baseUrl: BASE_URL,
    reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsFinishReason: true },
  };
  const onProviderStreamEvent = (event) => {
    for (const call of event.choices?.[0]?.delta?.tool_calls ?? []) {
      appendDelta(trace.provider, call.index, call.id, call.function.arguments);
    }
  };
  const inject = (protocol) => (descriptor, context, options) => protocol(descriptor, context, {
    ...options,
    fetch: makeTransport(caseSpec, options.signal, trace),
    onProviderStreamEvent,
  });
  const piProvider = {
    id: PROVIDER, name: PROVIDER, baseUrl: BASE_URL,
    getModels: () => [model],
    auth: {
      apiKey: {
        resolve: ({ credential }) => credential?.type === 'api_key' && credential.key === API_KEY
          ? { auth: { apiKey: API_KEY }, source: 'fixture' }
          : undefined,
      },
    },
    stream: inject(runtime.stream),
    streamSimple: inject(runtime.streamSimple),
  };
  const profiles = new Map([[PROVIDER, {
    provider: PROVIDER, displayName: PROVIDER, api: API, baseURL: BASE_URL, piProvider,
    modelErrors: new Map(), configuredMaxTokens: new Map(),
    streamIdleTimeoutMs: caseSpec.stall === 'idle' ? 250 : 3000,
    retryPolicy: runtime.resolveRetryPolicy(undefined, 'fixture'),
    maxRequestImageBytes: 20971520,
    maxRequestImages: 50,
    imageOffloadCountQuantum: 10,
    requestImagePixelBudget: 4194304,
    requestImageMaxBytes: 1048576,
  }]]);
  return new runtime.PiAiAdapter({
    profiles: () => profiles,
    resolveApiKey: () => API_KEY,
    // 不传凭据存储，使用 pi-ai 默认内存存储，且不提供任何环境或文件凭据。
    auth: { authContext: { env: async () => undefined, fileExists: async () => false } },
  });
}

function checkDeltas(caseSpec, provider, dsh, completed) {
  check(provider.size === caseSpec.tools.length && dsh.size === provider.size, 'DELTA_COUNT');
  const dshById = new Map(Array.from(dsh.values(), ({ id, args }) => [id, args]));
  const expected = new Map();
  for (const [index, args] of caseSpec.fragments) {
    appendDelta(expected, index, caseSpec.tools[index].id, args);
  }
  for (const [index, wire] of provider) {
    const planned = expected.get(index);
    check(planned?.id === wire.id && planned.args === wire.args && dshById.get(wire.id) === wire.args, 'DELTA_CONTENT');
  }
  for (const [index, block] of completed) {
    check(dsh.get(index)?.id === block.id, 'BLOCK_END_INDEX');
  }
}

function errorHasCanary(error) {
  for (const seen = new Set(); error && !seen.has(error); error = error.cause) {
    seen.add(error);
    if ([error, error.message, error.stack].some((value) => typeof value === 'string' && value.includes(CANARY))) return true;
  }
  return false;
}

async function runCase(runtime, caseSpec, abort) {
  const trace = { requests: 0, accepted: 0, released: false, provider: new Map() };
  const adapter = makeAdapter(runtime, caseSpec, trace);
  const assembler = new runtime.BlockAssembler();
  const accumulator = new runtime.AssistantStreamAccumulator();
  const dsh = new Map();
  const completed = new Map();
  let time = 0;
  let finish;
  let thrown;
  try {
    const { stream } = await adapter.prepareCall(PROVIDER, MODEL_ID, abort.signal);
    for await (const chunk of stream({
      provider: PROVIDER,
      model: MODEL_ID,
      signal: abort.signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: USER_TEXT }] }],
      tools: TOOLS,
    })) {
      assembler.push(chunk);
      accumulator.push({ time: ++time, chunk });
      if (chunk.type === 'tool-call-delta') {
        appendDelta(dsh, chunk.index, chunk.id, chunk.argumentsDelta);
        if (caseSpec.stall === 'cancel' && dsh.size === 1 && !abort.signal.aborted) abort.abort();
      } else if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
        check(!completed.has(chunk.index), 'BLOCK_END_INDEX');
        completed.set(chunk.index, chunk.block);
      } else if (chunk.type === 'finish') {
        check(finish === undefined, 'TERMINAL_COUNT');
        finish = chunk.reason;
      }
    }
  } catch (error) {
    if (error instanceof CheckError) throw error;
    check(error instanceof runtime.LlmError, 'ITERATION_ERROR');
    thrown = error;
  } finally {
    abort.abort();
  }

  check(trace.requests === 1 && trace.accepted === 1, 'TRANSPORT_COUNT');
  if (caseSpec.stall) check(trace.released, 'TRANSPORT_RELEASE');
  checkDeltas(caseSpec, trace.provider, dsh, completed);
  check((finish === undefined) !== (thrown === undefined), 'TERMINAL_COUNT');
  if (caseSpec.stall === 'cancel' && finish) check(finish.kind === 'aborted', 'TERMINAL_OUTCOME');
  const outcome = thrown ? thrown.code : finish.failure?.code ?? finish.kind;
  check(outcome === caseSpec.outcome, 'TERMINAL_OUTCOME');

  const summary = { case: caseSpec.id, status: 'pass', outcome, exit: thrown ? 'throw' : 'finish' };
  // 只有工具调用成功终态才视为批次完成；异常前可能已经收到合法块。
  if (outcome === 'tool-calls') {
    const expected = caseSpec.tools.map((tool, i) => ({ ...tool, arguments: caseSpec.args[i] }));
    const blocks = [...completed.values()];
    const actual = blocks.map(({ id, name, arguments: args }) => ({ id, name, arguments: JSON.parse(args) }));
    check(isDeepStrictEqual(actual, expected), 'CALL_ARGUMENTS');
    check(isDeepStrictEqual(assembler.blocks().filter((block) => block.type === 'tool-call'), blocks), 'ASSEMBLER_CALLS');
  } else {
    if (outcome === 'max-tokens') {
      check(!assembler.blocks().some((block) => block.type === 'tool-call'), 'TRUNCATED_CALL_RETAINED');
    }
    summary.errorContainsCanary = errorHasCanary(thrown ?? finish?.failure);
    // 所有坏流的合成标记均位于单个片段内，可直接观察实际持久化快照。
    summary.accumulatorContainsCanary = JSON.stringify(accumulator.snapshot()).includes(CANARY);
  }
  return summary;
}

async function runCaseWithDeadline(runtime, caseSpec) {
  const abort = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      // 先报告诊断超时，再取消传输；这不属于适配器的预期 TIMEOUT。
      reject(new CheckError('CASE_DEADLINE'));
      abort.abort();
    }, CASE_DEADLINE_MS);
  });
  try {
    return await Promise.race([runCase(runtime, caseSpec, abort), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function summarize(results) {
  let passed = 0;
  for (const result of results) {
    console.log(JSON.stringify(result));
    if (result.status === 'pass') passed++;
  }
  const failed = results.length - passed;
  console.log(JSON.stringify({ suite: 'ui-present-stream', dsh: LOCK.dsh, piAi: LOCK.piAi, total: results.length, passed, failed }));
  return failed === 0 ? 0 : 1;
}

async function main(args) {
  if (args.length !== 1 || !args[0] || args[0].startsWith('-')) {
    console.error('USAGE: node check-present-stream.mjs <runtime-root>');
    return 2;
  }
  // 在加载第三方库前移除该独立进程的环境视图，防止 SDK 回退到环境凭据或打开调试日志。
  process.env = Object.create(null);
  let networkAttempted = false;
  globalThis.fetch = async () => {
    networkAttempted = true;
    throw new CheckError('NETWORK_BLOCKED');
  };
  let runtime;
  try {
    runtime = await loadRuntime(args[0]);
  } catch (error) {
    console.error(error instanceof CheckError ? error.label : 'RUNTIME_DEPENDENCIES');
    return 2;
  }

  const results = [];
  for (const caseSpec of makeCases()) {
    networkAttempted = false;
    try {
      const result = await runCaseWithDeadline(runtime, caseSpec);
      check(!networkAttempted, 'NETWORK_BLOCKED');
      results.push(result);
    } catch (error) {
      results.push({ case: caseSpec.id, error: networkAttempted ? 'NETWORK_BLOCKED'
        : error instanceof CheckError ? error.label : 'UNEXPECTED_ERROR' });
    }
  }
  return summarize(results);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch {
  console.error('UNEXPECTED_ERROR');
  process.exitCode = 1;
}
