/**
 * 按契约实现的假 Studio 服务，供 P08-A5 的浏览器往返用例使用。
 *
 * 只实现卡片链路需要的部分：读快照、按变更编号保存、预检、按操作编号提交、按操作编号查询、
 * 会话事件流与材料接口。业务调用次数、卡片版本与回执账都记在内存里，用调试接口供用例断言。
 * 服务里没有任何真实业务数据、凭据或用户资料。
 */
import http from 'node:http';

const PORT = Number(process.env.IUI_FAKE_STUDIO_PORT ?? 5183);
const HOST = '127.0.0.1';

const VIEW = {
  modes: ['inline'],
  root: 'main',
  components: [
    { id: 'main', type: 'Stack', children: ['period'] },
    {
      id: 'period',
      type: 'Choice',
      label: '时间范围',
      bind: '/period',
      options: [
        { value: '7d', label: '近七天' },
        { value: '30d', label: '近三十天' },
      ],
    },
  ],
  actions: [{ id: 'analyze', kind: 'agent', read: ['/period'] }],
};

const state = {
  surface: {
    protocol: 'iui/1.0',
    catalog: 'base/1',
    surfaceId: 'sf_e2e1',
    revision: 1,
    status: 'open',
    title: '选择对比范围',
    summary: '选择时间范围后继续分析。',
    view: VIEW,
    data: { period: '7d' },
    actions: [
      {
        id: 'analyze',
        kind: 'agent',
        prepare: 'none',
        executable: true,
        terminal: false,
        read: ['/period'],
      },
    ],
    receipts: [],
  },
  /** 操作账：操作编号 -> 操作记录。 */
  operations: new Map(),
  /** 业务调用次数；用例据此断言同一次提交只生效一次。 */
  businessCalls: 0,
  /** 已发出的会话事件帧。 */
  frames: [],
  frameSeq: 0,
  /** 当前连接的 SSE 客户端。 */
  clients: new Set(),
  /** 收到的 Last-Event-ID，供用例断言续订确实带游标。 */
  lastEventIds: [],
};

function envelopeOk(data, status = 200) {
  return {
    body: {
      status: 'ok',
      code: 'success',
      message: '',
      data,
      trace_id: 'trace-fake-studio',
      timestamp: new Date().toISOString(),
    },
    rawStatus: status,
  };
}

function envelopeFail(code, message, data = {}, status = 500) {
  return {
    status,
    body: {
      status: 'failed',
      code,
      message,
      data: { failure_kind: 'conflict', ...data },
      trace_id: 'trace-fake-studio',
      timestamp: new Date().toISOString(),
    },
    rawStatus: status,
  };
}

/** 发出一个会话事件帧；帧号单调递增，供断点续订。 */
function pushFrame(event, data) {
  state.frameSeq += 1;
  const frame = { id: String(state.frameSeq), event, data };
  state.frames.push(frame);
  for (const client of state.clients) {
    writeFrame(client, frame);
  }
  return frame;
}

function writeFrame(client, frame) {
  client.write(`id: ${frame.id}\n`);
  client.write(`event: ${frame.event}\n`);
  client.write(`data: ${JSON.stringify(frame.data)}\n\n`);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  if (chunks.length === 0) {
    return {};
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

function writePath(data, path, value) {
  const key = path.slice(1).replace(/~1/g, '/').replace(/~0/g, '~');
  data[key] = value;
}

/** 应用变更：set、reset 与整卡还原。 */
function applyChanges(data, changes) {
  const next = { ...data };
  const changed = [];
  for (const change of changes) {
    if (change.op === 'resetAll') {
      for (const key of Object.keys(next)) {
        delete next[key];
      }
      changed.push('*');
      continue;
    }
    if (typeof change.path !== 'string') {
      continue;
    }
    if (change.op === 'reset') {
      delete next[change.path.slice(1)];
      changed.push(change.path);
      continue;
    }
    if (change.op === 'set') {
      writePath(next, change.path, change.value);
      changed.push(change.path);
    }
  }
  return { data: next, changed };
}

const SURFACE_PATH = /^\/api\/v1\/conversations\/([^/]+)\/ui\/surfaces\/([^/]+)(\/.*)?$/;

async function handleApi(req, res, url) {
  const match = SURFACE_PATH.exec(url.pathname);
  if (match === null) {
    return false;
  }
  const surfaceId = decodeURIComponent(match[2]);
  const tail = match[3] ?? '';
  const surface = state.surface;

  if (surfaceId !== surface.surfaceId) {
    send(res, envelopeFail('surface_not_found', '卡片不属于该会话', {}, 500));
    return true;
  }

  // GET S
  if (req.method === 'GET' && tail === '') {
    send(res, envelopeOk(surface));
    return true;
  }

  // PATCH S
  if (req.method === 'PATCH' && tail === '') {
    const body = await readJsonBody(req);
    if (body === null) {
      send(res, envelopeFail('invalid_field', '请求体不是合法 JSON', {}, 500));
      return true;
    }
    const idempotencyKey = req.headers['idempotency-key'];
    if (typeof idempotencyKey !== 'string' || idempotencyKey === '') {
      send(res, envelopeFail('missing_idempotency_key', '缺少幂等头', {}, 500));
      return true;
    }
    if (idempotencyKey !== body.mutationId) {
      send(res, envelopeFail('idempotency_mismatch', '幂等头与请求体不一致', {}, 500));
      return true;
    }
    if (body.baseRevision !== surface.revision) {
      send(
        res,
        envelopeFail('revision_conflict', '基线版本落后', { current_revision: surface.revision }, 500),
      );
      return true;
    }
    const applied = applyChanges(surface.data, Array.isArray(body.changes) ? body.changes : []);
    surface.data = applied.data;
    surface.revision += 1;
    pushFrame('ui_updated', {
      surface_id: surface.surfaceId,
      revision: surface.revision,
      status: surface.status,
    });
    // 按契约只返回获准字段与新版本，完整快照由 GET S 取。
    send(
      res,
      envelopeOk({
        surface_id: surface.surfaceId,
        revision: surface.revision,
        changed: applied.changed,
        data: surface.data,
      }),
    );
    return true;
  }

  // POST S/prepare
  if (req.method === 'POST' && tail === '/prepare') {
    const body = await readJsonBody(req);
    if (body === null || typeof body.actionId !== 'string') {
      send(res, envelopeFail('invalid_field', '预检参数不合法', {}, 500));
      return true;
    }
    send(
      res,
      envelopeOk({
        action_id: body.actionId,
        prepare_id: 'pre_fake_1',
        revision: surface.revision,
        summary: '可以提交',
        issues: [],
        warnings: [],
        confirmation_ref: 'confirm_fake_1',
        confirmation_expires_at: new Date(Date.now() + 300_000).toISOString(),
      }),
    );
    return true;
  }

  // POST S/actions
  if (req.method === 'POST' && tail === '/actions') {
    const body = await readJsonBody(req);
    if (body === null || typeof body.operationId !== 'string') {
      send(res, envelopeFail('invalid_field', '操作参数不合法', {}, 500));
      return true;
    }
    const idempotencyKey = req.headers['idempotency-key'];
    if (typeof idempotencyKey !== 'string' || idempotencyKey === '') {
      send(res, envelopeFail('missing_idempotency_key', '缺少幂等头', {}, 500));
      return true;
    }
    if (idempotencyKey !== body.operationId) {
      send(res, envelopeFail('idempotency_mismatch', '幂等头与请求体不一致', {}, 500));
      return true;
    }
    const existing = state.operations.get(body.operationId);
    if (existing !== undefined) {
      // 同一操作编号重试：返回同一操作记录，不再执行业务。
      send(res, envelopeOk(existing, 202));
      return true;
    }
    state.businessCalls += 1;
    const record = {
      operation_id: body.operationId,
      surface_id: surface.surfaceId,
      action_id: body.actionId,
      kind: 'agent',
      status: 'succeeded',
      status_version: 1,
      revision: surface.revision,
      input: body.input ?? {},
      receipt: { summary: '已完成' },
    };
    state.operations.set(body.operationId, record);
    surface.receipts.push(record);
    pushFrame('ui_operation', {
      surface_id: surface.surfaceId,
      operation_id: record.operation_id,
      action_id: record.action_id,
      status: record.status,
      status_version: record.status_version,
      revision: record.revision,
    });
    send(res, envelopeOk(record, 202));
    return true;
  }

  // GET S/operations/{operationId}
  const operationMatch = /^\/operations\/([^/]+)$/.exec(tail);
  if (req.method === 'GET' && operationMatch !== null) {
    const operationId = decodeURIComponent(operationMatch[1]);
    const record = state.operations.get(operationId);
    if (record === undefined) {
      // 未知操作不表示失败：返回结果未知。
      send(
        res,
        envelopeOk({
          operation_id: operationId,
          surface_id: surface.surfaceId,
          action_id: '',
          kind: 'agent',
          status: 'unknown',
          status_version: 0,
          revision: surface.revision,
          input: {},
        }),
      );
      return true;
    }
    send(res, envelopeOk(record));
    return true;
  }

  send(res, envelopeFail('invalid_field', '未知路径', {}, 500));
  return true;
}

function send(res, result) {
  res.writeHead(result.rawStatus, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(result.body));
}

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>假 Studio 往返页</title>
  </head>
  <body>
    <main id="root">假 Studio 往返页</main>
  </body>
</html>
`;

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PAGE_HTML);
    return;
  }

  // 调试接口：供用例观察服务端状态与触发断连。
  if (url.pathname === '/__state') {
    send(res, envelopeOk({
      businessCalls: state.businessCalls,
      revision: state.surface.revision,
      receipts: state.surface.receipts,
      frames: state.frames.map((frame) => ({ id: frame.id, event: frame.event })),
      lastEventIds: state.lastEventIds,
    }));
    return;
  }
  if (url.pathname === '/__disconnect') {
    for (const client of state.clients) {
      client.end();
    }
    state.clients.clear();
    send(res, envelopeOk({ closed: true }));
    return;
  }

  // 会话事件流
  if (url.pathname.endsWith('/events/stream')) {
    const lastEventId = req.headers['last-event-id'];
    state.lastEventIds.push(typeof lastEventId === 'string' ? lastEventId : '');
    if (!state.frames.some((frame) => frame.event === 'ui_created')) {
      // 首建卡片在真实链路里由工具通道创建；假服务在第一次订阅时给出唯一锚点。
      pushFrame('ui_created', {
        surface_id: state.surface.surfaceId,
        revision: state.surface.revision,
        status: state.surface.status,
        anchor_seq: 1,
      });
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const startIndex =
      typeof lastEventId === 'string' && lastEventId !== ''
        ? Math.max(
            0,
            state.frames.findIndex((frame) => frame.id === lastEventId),
          )
        : 0;
    // 续订时重放最后一条已确认的帧：真实投递是至少一次语义，客户端必须自己去重。
    for (const frame of state.frames.slice(startIndex)) {
      writeFrame(res, frame);
    }
    state.clients.add(res);
    req.on('close', () => {
      state.clients.delete(res);
    });
    return;
  }

  // 材料接口：只提供选择与下载，不带连接器或工具名。
  if (url.pathname.includes('/materials')) {
    if (req.method === 'POST') {
      send(res, envelopeOk({ items: [{ id: 'm_fake_1', name: '说明.txt', mime_type: 'text/plain' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('假材料内容');
    return;
  }

  handleApi(req, res, url).then((handled) => {
    if (!handled) {
      send(res, envelopeFail('invalid_field', '未知路径', {}, 500));
    }
  });
});

server.listen(PORT, HOST, () => {
  process.stdout.write(`fake studio studio listening on http://${HOST}:${PORT}\n`);
});
