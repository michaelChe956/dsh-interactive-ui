import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStageServer } from './server.mjs';

async function startServer() {
  const dir = mkdtempSync(join(tmpdir(), 'kg-stage-test-'));
  const statePath = join(dir, 'state.json');
  const server = createStageServer({ statePath, tokenFile: '' });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    statePath,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

async function postJson(url, body, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { response, text, json };
}

async function initialize(base) {
  const initialized = await postJson(`${base}/mcp`, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'kg-stage-test', version: '1.0.0' } }
  });
  assert.equal(initialized.response.status, 200);
  const session = initialized.response.headers.get('mcp-session-id');
  assert.ok(session);
  return session;
}

async function rpc(base, session, id, method, params) {
  const result = await postJson(
    `${base}/mcp`,
    { jsonrpc: '2.0', id, method, params },
    { 'Mcp-Session-Id': session }
  );
  assert.equal(result.response.status, 200);
  return result.json;
}

async function callTool(base, session, id, name, args) {
  const reply = await rpc(base, session, id, 'tools/call', { name, arguments: args });
  return reply.result;
}

test('三阶段幼儿信息收集：next_stage、幂等和最终回执', async () => {
  const server = await startServer();
  try {
    const health = await fetch(`${server.base}/healthz`);
    assert.deepEqual(await health.json(), { status: 'ok' });

    const session = await initialize(server.base);
    const tools = await rpc(server.base, session, 2, 'tools/list', {});
    assert.deepEqual(tools.result.tools.map((tool) => tool.name), ['submit_stage', 'stage_status']);

    const stage1 = await callTool(server.base, session, 3, 'submit_stage', {
      stage: 1,
      request_id: 'req-stage-1',
      fields: {
        child_name: '林小满',
        birth_date: '2022-08-20',
        gender: '女',
        class_name: '中班'
      }
    });
    assert.equal(stage1.isError, false);
    const data1 = stage1.structuredContent;
    assert.equal(data1.status, 'in_progress');
    assert.equal(data1.next_stage.stage, 2);
    assert.equal(data1.next_stage.schema.properties.siblings_count.type, 'number');
    assert.equal(data1.next_stage.defaults.siblings_count, 1);
    assert.deepEqual(data1.next_stage.read_paths, [
      '/stage2/guardian_name',
      '/stage2/guardian_relation',
      '/stage2/guardian_phone',
      '/stage2/siblings_count'
    ]);
    assert.match(data1.flow_id, /^flow_/);

    const stage2 = await callTool(server.base, session, 4, 'submit_stage', {
      flow_id: data1.flow_id,
      stage: 2,
      request_id: 'req-stage-2',
      fields: {
        guardian_name: '林海',
        guardian_relation: '父亲',
        guardian_phone: '138-0000-0000',
        siblings_count: 1
      }
    });
    assert.equal(stage2.isError, false);
    const data2 = stage2.structuredContent;
    assert.equal(data2.status, 'in_progress');
    assert.equal(data2.next_stage.stage, 3);
    assert.equal(data2.next_stage.schema.properties.meal_preference.enum.includes('普通餐'), true);

    const stage3Args = {
      flow_id: data1.flow_id,
      stage: 3,
      request_id: 'req-stage-3',
      fields: {
        allergy_note: '无已知过敏（合成）',
        health_note: '健康，无特殊照护（合成）',
        pickup_person: '林海',
        meal_preference: '普通餐'
      }
    };
    const stage3 = await callTool(server.base, session, 5, 'submit_stage', stage3Args);
    assert.equal(stage3.isError, false);
    const data3 = stage3.structuredContent;
    assert.equal(data3.status, 'completed');
    assert.equal(data3.next_stage, null);
    assert.equal(data3.final_receipt.completed_stages, 3);
    assert.equal(data3.final_receipt.completed_fields, 12);
    assert.equal(data3.final_receipt.child_name, '林小满');
    assert.equal(data3.final_receipt.guardian_name, '林海');
    assert.match(data3.final_receipt.enrollment_id, /^enroll_/);

    const replay = await callTool(server.base, session, 6, 'submit_stage', stage3Args);
    assert.equal(replay.isError, false);
    assert.deepEqual(replay.structuredContent, data3);
    assert.equal(Object.keys(JSON.parse(readFileSync(server.statePath, 'utf8')).enrollments).length, 1);

    const status = await callTool(server.base, session, 7, 'stage_status', { flow_id: data1.flow_id });
    assert.equal(status.isError, false);
    assert.equal(status.structuredContent.status, 'completed');
    assert.equal(status.structuredContent.last_stage, 3);
    assert.equal(status.structuredContent.enrollment_id, data3.final_receipt.enrollment_id);

    const statusByRequest = await callTool(server.base, session, 8, 'stage_status', { request_id: 'req-stage-3' });
    assert.equal(statusByRequest.isError, false);
    assert.equal(statusByRequest.structuredContent.flow_id, data1.flow_id);
  } finally {
    await server.close();
  }
});

test('三阶段幼儿信息收集：类型冲突、乱序与幂等冲突会拒绝', async () => {
  const server = await startServer();
  try {
    const session = await initialize(server.base);
    const invalid = await callTool(server.base, session, 2, 'submit_stage', {
      stage: 1,
      request_id: 'bad-type',
      fields: {
        child_name: '林小满',
        birth_date: '2022-08-20',
        gender: '女',
        class_name: 5
      }
    });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.structuredContent.error, 'INVALID_FIELDS');

    const outOfOrder = await callTool(server.base, session, 3, 'submit_stage', {
      stage: 2,
      flow_id: 'flow_missing',
      request_id: 'missing-flow',
      fields: {
        guardian_name: '林海',
        guardian_relation: '父亲',
        guardian_phone: '138-0000-0000',
        siblings_count: 1
      }
    });
    assert.equal(outOfOrder.isError, true);
    assert.equal(outOfOrder.structuredContent.error, 'FLOW_NOT_FOUND');

    const first = await callTool(server.base, session, 4, 'submit_stage', {
      stage: 1,
      request_id: 'dup-stage-1',
      fields: {
        child_name: '林小满',
        birth_date: '2022-08-20',
        gender: '女',
        class_name: '中班'
      }
    });
    assert.equal(first.isError, false);

    const conflict = await callTool(server.base, session, 5, 'submit_stage', {
      stage: 1,
      request_id: 'dup-stage-1',
      fields: {
        child_name: '王小明',
        birth_date: '2022-08-20',
        gender: '女',
        class_name: '中班'
      }
    });
    assert.equal(conflict.isError, true);
    assert.equal(conflict.structuredContent.error, 'IDEMPOTENCY_CONFLICT');

    const skipped = await callTool(server.base, session, 6, 'submit_stage', {
      flow_id: first.structuredContent.flow_id,
      stage: 3,
      request_id: 'skip-stage-3',
      fields: {
        allergy_note: '无已知过敏（合成）',
        health_note: '健康，无特殊照护（合成）',
        pickup_person: '林海',
        meal_preference: '普通餐'
      }
    });
    assert.equal(skipped.isError, true);
    assert.equal(skipped.structuredContent.error, 'STAGE_OUT_OF_ORDER');
  } finally {
    await server.close();
  }
});
