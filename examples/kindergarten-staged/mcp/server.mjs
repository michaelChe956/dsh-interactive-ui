// Synthetic three-stage kindergarten collection MCP example. Synthetic data only.
// Run with: node examples/kindergarten-staged/mcp/server.mjs
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PROTOCOL_VERSIONS = ['2025-03-26', '2025-11-25'];
export const TOOL_NAMES = ['submit_stage', 'stage_status'];

function emptyState() {
  return { flows: {}, requests: {}, enrollments: {} };
}

function normalizeState(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return emptyState();
  const object = (value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {});
  return {
    flows: object(raw.flows),
    requests: object(raw.requests),
    enrollments: object(raw.enrollments)
  };
}

function createStore(statePath) {
  return {
    read() {
      try {
        return normalizeState(JSON.parse(readFileSync(statePath, 'utf8')));
      } catch (error) {
        if (error && error.code === 'ENOENT') return emptyState();
        throw error;
      }
    },
    write(state) {
      mkdirSync(dirname(statePath), { recursive: true });
      const tmp = `${statePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      renameSync(tmp, statePath);
    }
  };
}

function id(prefix) {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

function jsonText(value) {
  return JSON.stringify(value, null, 2);
}

function stage1Spec() {
  return {
    stage: 1,
    title: '阶段 1/3 · 幼儿基本信息',
    summary: '请核对并填写幼儿基本信息。确认后只提交阶段 1，监护人字段由业务 MCP 返回。',
    schema: {
      type: 'object',
      required: ['child_name', 'birth_date', 'gender', 'class_name'],
      properties: {
        child_name: { type: 'string', title: '幼儿姓名' },
        birth_date: { type: 'string', format: 'date', title: '出生日期' },
        gender: { type: 'string', title: '性别', enum: ['男', '女'] },
        class_name: { type: 'string', title: '班级名称' }
      }
    },
    defaults: {
      child_name: '林小满',
      birth_date: '2022-08-20',
      gender: '女',
      class_name: '中班'
    },
    submit_label: '确认并提交阶段 1'
  };
}

function stage2Spec(fields1) {
  const properties = {
    guardian_name: { type: 'string', title: '监护人姓名' },
    guardian_relation: { type: 'string', title: '与幼儿关系', enum: ['父亲', '母亲', '其他监护人'] },
    guardian_phone: { type: 'string', title: '联系电话' },
    siblings_count: { type: 'number', title: '兄弟姐妹数量' }
  };
  return {
    stage: 2,
    title: '阶段 2/3 · 监护人信息',
    summary: `已接收${fields1.class_name}幼儿 ${fields1.child_name} 的基本信息，请补充监护人信息。`,
    schema: { type: 'object', required: Object.keys(properties), properties },
    defaults: {
      guardian_name: '林海',
      guardian_relation: '父亲',
      guardian_phone: '138-0000-0000',
      siblings_count: 1
    },
    submit_label: '确认并提交阶段 2'
  };
}

function stage3Spec(fields2) {
  const properties = {
    allergy_note: { type: 'string', title: '过敏史（合成）' },
    health_note: { type: 'string', title: '健康备注（合成）' },
    pickup_person: { type: 'string', title: '接送人' },
    meal_preference: { type: 'string', title: '餐食偏好', enum: ['普通餐', '素食', '清真餐'] }
  };
  return {
    stage: 3,
    title: '阶段 3/3 · 健康与接送信息',
    summary: `已接收监护人 ${fields2.guardian_name}（${fields2.guardian_relation}）信息，请补充健康与接送信息。`,
    schema: { type: 'object', required: Object.keys(properties), properties },
    defaults: {
      allergy_note: '无已知过敏（合成）',
      health_note: '健康，无特殊照护（合成）',
      pickup_person: '林海',
      meal_preference: '普通餐'
    },
    submit_label: '确认并提交阶段 3'
  };
}

function specFor(stage, flow) {
  if (stage === 1) return stage1Spec();
  if (stage === 2) return stage2Spec(flow.fields_by_stage['1']);
  if (stage === 3) return stage3Spec(flow.fields_by_stage['2']);
  throw new Error(`unknown stage ${stage}`);
}

function expectedFor(stage, flow) {
  return Object.keys(specFor(stage, flow).schema.properties);
}

function validateFields(stage, fields, flow) {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) return 'fields must be an object';
  const expected = expectedFor(stage, flow);
  const actual = Object.keys(fields).sort();
  const want = [...expected].sort();
  if (actual.length !== want.length || actual.some((key, index) => key !== want[index])) {
    return `fields must contain exactly ${want.length} keys for stage ${stage}: expected ${want.join(', ')}; got ${actual.join(', ')}`;
  }
  const props = specFor(stage, flow).schema.properties;
  for (const key of expected) {
    const prop = props[key];
    const value = fields[key];
    if (prop.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
      return `${key} must be a number`;
    }
    if (prop.type === 'string' && (typeof value !== 'string' || !value.trim())) {
      return `${key} must be a non-empty string`;
    }
    if (prop.format === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return `${key} must use YYYY-MM-DD format`;
    }
    if (prop.enum && !prop.enum.includes(value)) {
      return `${key} must be one of ${prop.enum.join(', ')}`;
    }
  }
  return null;
}

function digestOf(stage, fields) {
  return JSON.stringify({ stage, fields });
}

function toolSuccess(value) {
  return {
    content: [{ type: 'text', text: jsonText(value) }],
    structuredContent: value,
    isError: false
  };
}

function toolError(code, message) {
  const value = { error: code, message };
  return {
    content: [{ type: 'text', text: jsonText(value) }],
    structuredContent: value,
    isError: true
  };
}

function submitStage(state, args, now) {
  const stage = Number(args.stage);
  const requestId = typeof args.request_id === 'string' ? args.request_id.trim() : '';
  if (!Number.isInteger(stage) || stage < 1 || stage > 3) {
    return toolError('INVALID_STAGE', 'stage must be 1..3');
  }
  if (!requestId) return toolError('INVALID_REQUEST_ID', 'request_id is required');

  let flow = null;
  if (typeof args.flow_id === 'string' && args.flow_id.trim()) {
    flow = state.flows[args.flow_id.trim()] ?? null;
    if (!flow) return toolError('FLOW_NOT_FOUND', `flow not found: ${args.flow_id}`);
  } else if (stage !== 1) {
    return toolError('FLOW_REQUIRED', 'flow_id is required for stage > 1');
  }

  const fields = args.fields;
  const prior = state.requests[requestId];
  if (prior) {
    if (prior.digest !== digestOf(stage, fields)) {
      return toolError('IDEMPOTENCY_CONFLICT', 'same request_id has different payload');
    }
    return toolSuccess(prior.result);
  }

  if (flow && flow.status === 'completed') {
    return toolError('FLOW_COMPLETED', 'flow is already completed');
  }
  const expectedStage = flow ? flow.last_stage + 1 : 1;
  if (stage !== expectedStage) {
    return toolError('STAGE_OUT_OF_ORDER', `expected stage ${expectedStage}, got ${stage}`);
  }

  const checkFlow = flow ?? { fields_by_stage: {} };
  const invalid = validateFields(stage, fields, checkFlow);
  if (invalid) return toolError('INVALID_FIELDS', invalid);

  if (!flow) {
    flow = {
      flow_id: id('flow'),
      status: 'in_progress',
      last_stage: 0,
      fields_by_stage: {},
      created_at: now()
    };
    state.flows[flow.flow_id] = flow;
  }

  flow.fields_by_stage[String(stage)] = fields;
  flow.last_stage = stage;
  let result;

  if (stage < 3) {
    const next = specFor(stage + 1, flow);
    const nextKeys = Object.keys(next.schema.properties);
    result = {
      flow_id: flow.flow_id,
      stage,
      status: 'in_progress',
      summary: `阶段 ${stage} 已受理，共 ${Object.keys(fields).length} 个字段；请继续填写下一阶段。`,
      next_stage: {
        ...next,
        read_paths: nextKeys.map((key) => `/stage${next.stage}/${key}`)
      }
    };
  } else {
    flow.status = 'completed';
    flow.completed_at = now();
    const f1 = flow.fields_by_stage['1'];
    const f2 = flow.fields_by_stage['2'];
    const f3 = flow.fields_by_stage['3'];
    const enrollmentId = id('enroll');
    flow.enrollment_id = enrollmentId;
    state.enrollments[enrollmentId] = {
      enrollment_id: enrollmentId,
      flow_id: flow.flow_id,
      child_name: f1.child_name,
      birth_date: f1.birth_date,
      gender: f1.gender,
      class_name: f1.class_name,
      guardian_name: f2.guardian_name,
      guardian_relation: f2.guardian_relation,
      guardian_phone: f2.guardian_phone,
      siblings_count: f2.siblings_count,
      allergy_note: f3.allergy_note,
      health_note: f3.health_note,
      pickup_person: f3.pickup_person,
      meal_preference: f3.meal_preference,
      completed_at: flow.completed_at
    };
    result = {
      flow_id: flow.flow_id,
      stage,
      status: 'completed',
      next_stage: null,
      final_receipt: {
        receipt_id: id('receipt'),
        flow_id: flow.flow_id,
        enrollment_id: enrollmentId,
        status: 'completed',
        completed_stages: 3,
        completed_fields: Object.values(flow.fields_by_stage).reduce((sum, item) => sum + Object.keys(item).length, 0),
        child_name: f1.child_name,
        birth_date: f1.birth_date,
        class_name: f1.class_name,
        guardian_name: f2.guardian_name,
        guardian_relation: f2.guardian_relation,
        meal_preference: f3.meal_preference,
        completed_at: flow.completed_at
      }
    };
  }

  state.requests[requestId] = {
    flow_id: flow.flow_id,
    stage,
    digest: digestOf(stage, fields),
    result
  };
  return toolSuccess(result);
}

function toolDefs() {
  return [
    {
      name: 'submit_stage',
      description: '提交三阶段幼儿信息收集的一个阶段。阶段 1 不传 flow_id；后续阶段必须传上一阶段返回的 flow_id。阶段 2-3 的字段由上一阶段返回的 next_stage 决定。',
      inputSchema: {
        type: 'object',
        required: ['stage', 'request_id', 'fields'],
        properties: {
          flow_id: { type: 'string', description: '阶段 1 可省略；阶段 2-3 必须使用上一阶段返回的 flow_id。' },
          stage: { type: 'integer', minimum: 1, maximum: 3 },
          request_id: { type: 'string', description: '该阶段的稳定幂等键；同一个 request_id 重放返回相同结果。' },
          fields: { type: 'object', description: '当前阶段的字段，键名必须与当前阶段 schema.properties 的键完全一致。' }
        }
      }
    },
    {
      name: 'stage_status',
      description: '只读查询三阶段幼儿信息收集流程当前进度。',
      inputSchema: {
        type: 'object',
        properties: {
          flow_id: { type: 'string', description: '流程编号；与 request_id 二选一。' },
          request_id: { type: 'string', description: '某一阶段的请求编号；与 flow_id 二选一。' }
        }
      }
    }
  ];
}

function writeRPC(res, idValue, result) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: idValue, result }));
}

function writeError(res, idValue, code, message) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: idValue, error: { code, message } }));
}

function wantsSSE(accept) {
  const value = (accept || '').toLowerCase();
  return value.includes('text/event-stream') && !value.includes('application/json');
}

function authorized(req, expectedToken) {
  if (!expectedToken) return true;
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return false;
  const provided = header.slice('Bearer '.length);
  const a = Buffer.from(provided);
  const b = Buffer.from(expectedToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createStageServer(options = {}) {
  const statePath = options.statePath ?? process.env.KG_STAGE_STORE_PATH ?? './kindergarten-staged-state.json';
  const tokenFile = options.tokenFile ?? process.env.KG_STAGE_TOKEN_FILE ?? '';
  const expectedToken = tokenFile ? readFileSync(tokenFile, 'utf8').trim() : '';
  if (tokenFile && !expectedToken) throw new Error('KG_STAGE_TOKEN_FILE is empty');
  const now = options.now ?? (() => new Date().toISOString());
  const store = createStore(statePath);
  const sessions = new Map();

  async function handleMcp(req, res) {
    if (!authorized(req, expectedToken)) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('unauthorized');
      return;
    }
    if (req.method === 'GET') {
      const sid = req.headers['mcp-session-id'];
      if (!sid || !sessions.has(sid)) {
        res.writeHead(400);
        res.end();
        return;
      }
      if (!(req.headers.accept || '').includes('text/event-stream')) {
        res.writeHead(406);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(': connected\n\n');
      req.on('close', () => res.end());
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let msg;
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400);
      res.end('invalid json');
      return;
    }
    const { id: idValue, method, params } = msg;
    if (method === 'notifications/initialized') {
      const sid = req.headers['mcp-session-id'];
      if (!sid || !sessions.has(sid)) {
        res.writeHead(400);
        res.end('valid session required');
        return;
      }
      res.writeHead(202);
      res.end();
      return;
    }
    if (idValue === undefined || idValue === null) {
      res.writeHead(400);
      res.end('id required');
      return;
    }
    let result;
    if (method === 'initialize') {
      if (req.headers['mcp-session-id']) {
        writeError(res, idValue, -32600, 'initialize must not include session');
        return;
      }
      const version = params?.protocolVersion;
      if (!PROTOCOL_VERSIONS.includes(version)) {
        writeError(res, idValue, -32602, 'unsupported protocolVersion');
        return;
      }
      const sid = id('mcpsess');
      sessions.set(sid, Date.now());
      res.setHeader('Mcp-Session-Id', sid);
      result = {
        protocolVersion: version,
        capabilities: { tools: {}, prompts: {} },
        serverInfo: { name: 'kindergarten-staged-mcp-example', version: '1.0.0' }
      };
    } else {
      const sid = req.headers['mcp-session-id'];
      if (!sid || !sessions.has(sid)) {
        res.writeHead(400);
        res.end('valid session required');
        return;
      }
      if (method === 'tools/list') {
        result = { tools: toolDefs() };
      } else if (method === 'prompts/list') {
        result = { prompts: [] };
      } else if (method === 'tools/call') {
        const name = params?.name;
        const args = params?.arguments || {};
        if (!TOOL_NAMES.includes(name)) {
          writeError(res, idValue, -32602, `unknown tool ${name}`);
          return;
        }
        const state = store.read();
        if (name === 'submit_stage') {
          result = submitStage(state, args, now);
          if (!result.isError) store.write(state);
        } else {
          const flowId = typeof args.flow_id === 'string' ? args.flow_id.trim() : '';
          const requestId = typeof args.request_id === 'string' ? args.request_id.trim() : '';
          let flow = flowId ? state.flows[flowId] : undefined;
          if (!flow && requestId && state.requests[requestId]) {
            flow = state.flows[state.requests[requestId].flow_id];
          }
          result = flow
            ? toolSuccess({
                flow_id: flow.flow_id,
                status: flow.status,
                last_stage: flow.last_stage,
                fields_by_stage: flow.fields_by_stage,
                enrollment_id: flow.enrollment_id ?? null
              })
            : toolError('FLOW_NOT_FOUND', 'flow not found');
        }
      } else if (method === 'ping') {
        result = {};
      } else {
        writeError(res, idValue, -32601, 'method not found');
        return;
      }
    }
    if (wantsSSE(req.headers.accept)) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: idValue, result })}\n\n`);
    } else {
      writeRPC(res, idValue, result);
    }
  }

  return http.createServer(async (req, res) => {
    if (req.url === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    if (req.url === '/mcp') {
      await handleMcp(req, res);
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.KG_STAGE_HOST || '127.0.0.1';
  const port = Number(process.env.KG_STAGE_PORT || 18082);
  const server = createStageServer({
    statePath: process.env.KG_STAGE_STORE_PATH || './kindergarten-staged-state.json',
    tokenFile: process.env.KG_STAGE_TOKEN_FILE || ''
  });
  server.listen(port, host, () => {
    console.log(`kindergarten-staged-mcp listening ${host}:${port}`);
  });
}
