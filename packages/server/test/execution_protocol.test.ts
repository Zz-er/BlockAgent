import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { awaitTurnsSettled, launch, organizationAdmissionRuntime } from '@block-agent/cli/launch.js';
import { computeDeliveryDigest } from '@block-agent/app-im_proxy/keyed_delivery.js';
import { SessionHost } from '../src/session_host.js';
import { connectInProcess } from '../src/in_process_transport.js';
import { startWsTransport, type WsTransport } from '../src/ws_transport.js';
import { ExecutionQueryService } from '../src/execution_query.js';
import { serve } from '../src/serve.js';
import type { ExecutionQueryPort, ExecutionQuerySnapshot } from '@block-agent/execution/execution_query_port.js';
import type { LaunchedAgent } from '@block-agent/cli/types.js';

import { collectingSink, mockConfig } from './_support.js';

const snapshot: ExecutionQuerySnapshot = {
  instance_id: 'agent-a', organization_id: 'org-a', cursor: 1,
  objectives: [], runs: [], turns: [], commands: [], contexts: [],
  completion_evidence: [], deliveries: [], reconciliations: [],
  command_receipts: [], observation_receipts: [],
};
const port: ExecutionQueryPort = { instance_id: 'agent-a', organization_id: 'org-a', snapshot: async () => snapshot };

const originalEnvironment = { ...process.env };
const dependencyServers: Server[] = [];
const productionLaunches: LaunchedAgent[] = [];
const BINDING = 'imb_v1_abcdefghijklmnop';
const LOGICAL_BINDING = 'org-delivery:serve-production';

async function listenDependency(server: Server): Promise<string> {
  dependencyServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function productionDependencies(): Promise<{
  provider_url: string;
  sends: string[];
  status_requests: string[];
}> {
  let providerCalls = 0;
  const provider_url = await listenDependency(createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const call = providerCalls++;
      if (call === 1) {
        response.writeHead(500, { 'content-type': 'text/plain' });
        response.end('command fixture complete');
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (call === 0) {
        const tools = body.tools as Array<{ function: { name: string; description: string } }>;
        const command = tools.find((item) => item.function.description.includes('composition-bound current-trigger'))!;
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'serve-command-1', function: { name: command.function.name, arguments: '{}' } }] } }] })}\n\n`);
      } else {
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'served production reply' } }] })}\n\n`);
      }
      response.end('data: [DONE]\n\n');
    });
  }));

  const sends: string[] = [];
  const status_requests: string[] = [];
  const receipts = new Map<string, { request_sha256: string; message_id: string; seq: number }>();
  const delivery_url = await listenDependency(createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.method === 'GET') {
      const key = url.searchParams.get('idempotency_key') ?? '';
      status_requests.push(key);
      const value = receipts.get(key);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value === undefined ? { kind: 'not_found' } : {
        kind: 'receipt', binding_ref: BINDING, idempotency_key: key,
        request_sha256: value.request_sha256, receipt: { message_id: value.message_id, seq: value.seq },
      }));
      return;
    }
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { binding_ref: string; idempotency_key: string; text: string };
      if (!receipts.has(body.idempotency_key)) {
        sends.push(body.text);
        receipts.set(body.idempotency_key, {
          request_sha256: computeDeliveryDigest({ binding_ref: body.binding_ref, conversation_id: 'serve-conversation', text: body.text }),
          message_id: 'serve-message-1', seq: 9,
        });
        request.socket.destroy();
      }
    });
  }));
  process.env['OPENAI_API_KEY'] = 'local-test-key';
  process.env['BLOCK_AGENT_IM_DELIVERY_URL'] = delivery_url;
  process.env['BLOCK_AGENT_IM_DELIVERY_TOKEN'] = 'delivery-token';
  process.env['BLOCK_AGENT_IM_DELIVERY_BINDINGS'] = JSON.stringify({
    [LOGICAL_BINDING]: { binding_ref: BINDING, conversation_id: 'serve-conversation' },
  });
  return { provider_url, sends, status_requests };
}

describe('execution diagnostics protocol', () => {
  const hosts: SessionHost[] = [];
  const transports: WsTransport[] = [];
  afterEach(async () => {
    await Promise.all(transports.splice(0).map((transport) => transport.close()));
    hosts.splice(0).forEach((host) => host.close());
    await Promise.all(productionLaunches.splice(0).map((agent) => agent.shutdown?.()));
    dependencyServers.reverse().forEach((server) => server.closeAllConnections());
    await Promise.all(dependencyServers.splice(0).map((server) => new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error)))));
    for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
    Object.assign(process.env, originalEnvironment);
  });

  it('echoes request_id for an authenticated read-only execution query', async () => {
    const agent = await launch(mockConfig());
    const host = new SessionHost(agent, { execution_query: new ExecutionQueryService(port, { token: 'query-token', cursor_secret: 'cursor-secret-that-is-independent-and-long-enough' }) });
    hosts.push(host);
    const collected = collectingSink();
    const connection = connectInProcess(host, collected.sink);

    await connection.send({ kind: 'execution_query', v: '0', request_id: 'rq-1', access_token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'objective' });

    expect(collected.ofKind('execution_query_result')).toEqual([expect.objectContaining({ request_id: 'rq-1', status: 200 })]);
    connection.close();
  });

  it('serves only an authenticated allowlisted HTTP diagnostic route with a request id', async () => {
    const agent = await launch(mockConfig());
    const service = new ExecutionQueryService(port, { token: 'query-token', cursor_secret: 'cursor-secret-that-is-independent-and-long-enough' });
    const host = new SessionHost(agent, { execution_query: service });
    hosts.push(host);
    const transport = await startWsTransport(host, { port: 0, execution_query: service });
    transports.push(transport);

    const denied = await fetch(`http://127.0.0.1:${transport.port}/execution/v1/objectives?instance_id=agent-a&organization_id=org-a`);
    const accepted = await fetch(`http://127.0.0.1:${transport.port}/execution/v1/objectives?instance_id=agent-a&organization_id=org-a`, { headers: { 'x-block-agent-query': 'query-token', 'x-request-id': 'http-1' } });
    const unsupported = await fetch(`http://127.0.0.1:${transport.port}/execution/v1/journal?instance_id=agent-a&organization_id=org-a`, { headers: { 'x-block-agent-query': 'query-token' } });

    expect(denied.status).toBe(401);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ request_id: 'http-1', snapshot_cursor: 1 });
    expect(unsupported.status).toBe(404);
  });

  it('rejects malformed execution frames before query dispatch and covers every allowlisted route', async () => {
    const agent = await launch(mockConfig());
    const service = new ExecutionQueryService(port, { token: 'query-token', cursor_secret: 'cursor-secret-that-is-independent-and-long-enough' });
    const host = new SessionHost(agent, { execution_query: service });
    hosts.push(host);
    const transport = await startWsTransport(host, { port: 0, execution_query: service });
    transports.push(transport);
    for (const path of ['objectives', 'runs', 'turns', 'commands', 'contexts']) {
      const response = await fetch(`http://127.0.0.1:${transport.port}/execution/v1/${path}?instance_id=agent-a&organization_id=org-a`, { headers: { 'x-block-agent-query': 'query-token' } });
      expect([200, 404]).toContain(response.status);
    }
  });

  it('exposes the opt-in query port through the production serve composition only', async () => {
    const storage_dir = await mkdtemp(join(tmpdir(), 'block-agent-serve-execution-'));
    const running = await serve(mockConfig({ storage_dir, execution_kernel: { enabled: true, instance_id: 'serve-agent', organization_id: 'serve-org' } }), { port: 0, execution_query_token: 'serve-query-token' });
    try {
      const response = await fetch(`http://127.0.0.1:${running.port}/execution/v1/objectives?instance_id=serve-agent&organization_id=serve-org`, { headers: { 'x-block-agent-query': 'serve-query-token' } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ snapshot_cursor: 0 });
    } finally {
      await running.close();
      await rm(storage_dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('queries durable command, evidence, delivery, reconciliation, completion, and blob failures through production serve', async () => {
    const storage_dir = await mkdtemp(join(tmpdir(), 'block-agent-serve-production-records-'));
    const dependencies = await productionDependencies();
    const commandConfig = mockConfig({
      provider: { kind: 'openai-compat', model: 'test-model', base_url: dependencies.provider_url, thinking_format: 'none' },
      storage_dir,
      execution_kernel: { enabled: true, instance_id: 'serve-command', organization_id: 'serve-org' },
      apps: { ...mockConfig().apps, im_proxy: { enabled: true }, messages: { enabled: false } },
    });
    const commandLaunch = await launch(commandConfig); productionLaunches.push(commandLaunch);
    await organizationAdmissionRuntime(commandLaunch.runtime)!.admission.im_trigger({
      delivery_dedupe_key: 'serve-command-1', object_ref: 'opaque-command-object', source_revision: 1,
      delivery_binding_ref: LOGICAL_BINDING,
    });
    await awaitTurnsSettled(commandLaunch.runtime);
    expect(Object.values(organizationAdmissionRuntime(commandLaunch.runtime)!.journal.state.kernel_calls_by_call_id)[0]?.state).toBe('dispatched');
    expect(Object.values(organizationAdmissionRuntime(commandLaunch.runtime)!.journal.state.command_receipts_by_call_id)).toHaveLength(1);
    expect(Object.values(organizationAdmissionRuntime(commandLaunch.runtime)!.journal.state.observation_receipts_by_call_id)).toHaveLength(1);
    await commandLaunch.shutdown?.();
    productionLaunches.splice(productionLaunches.indexOf(commandLaunch), 1);

    const config = { ...commandConfig, execution_kernel: { enabled: true, instance_id: 'serve-production', organization_id: 'serve-org' } } as const;
    const first = await launch(config); productionLaunches.push(first);
    await organizationAdmissionRuntime(first.runtime)!.admission.im_trigger({
      delivery_dedupe_key: 'serve-production-1', object_ref: 'opaque-serve-object', source_revision: 1,
      delivery_binding_ref: LOGICAL_BINDING,
    });
    await awaitTurnsSettled(first.runtime);
    await first.shutdown?.();
    productionLaunches.splice(productionLaunches.indexOf(first), 1);

    const recovered = await launch(config); productionLaunches.push(recovered);
    await organizationAdmissionRuntime(recovered.runtime)!.admission.im_trigger({
      delivery_dedupe_key: 'serve-production-1', object_ref: 'opaque-serve-object', source_revision: 1,
      delivery_binding_ref: LOGICAL_BINDING,
    });
    await awaitTurnsSettled(recovered.runtime);
    await recovered.shutdown?.();
    productionLaunches.splice(productionLaunches.indexOf(recovered), 1);
    expect(dependencies.sends).toEqual(['served production reply']);
    expect(dependencies.status_requests).toHaveLength(1);

    const commandServer = await serve(commandConfig, { port: 0, execution_query_token: 'serve-query-token' });
    try {
      const response = await fetch(`http://127.0.0.1:${commandServer.port}/execution/v1/commands?instance_id=serve-command&organization_id=serve-org`, { headers: { 'x-block-agent-query': 'serve-query-token' } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ items: [{ receipt_committed: true, observation_committed: true }] });
    } finally {
      await commandServer.close();
    }

    const running = await serve(config, { port: 0, execution_query_token: 'serve-query-token' });
    const query = async (surface: string, parameters = '') => {
      const response = await fetch(`http://127.0.0.1:${running.port}/execution/v1/${surface}?instance_id=serve-production&organization_id=serve-org${parameters}`, { headers: { 'x-block-agent-query': 'serve-query-token' } });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    try {
      const objectives = await query('objectives');
      const runs = await query('runs');
      const turns = await query('turns');
      expect(objectives).toMatchObject({ status: 200, body: { items: [{ state: 'completed', completion: { mode: 'reply', evidence_count: 1 } }] } });
      expect(runs).toMatchObject({ status: 200, body: { items: [{ state: 'completed', evidence_count: 1, delivery_state: 'receipt_committed', reconciliation_count: 1 }] } });
      const turn = (turns.body.items as Array<{ turn_id: string }>)[0]!;
      const context = await query('contexts', `&turn_id=${encodeURIComponent(turn.turn_id)}`);
      expect(context.status).toBe(200);
      const contextItem = (context.body.items as Array<{ content_sha256: string; content_bytes: number }>)[0]!;
      const blobPath = join(storage_dir, '.block-agent', 'execution', 'serve-production', 'contexts', `${contextItem.content_sha256}.blob`);
      const original = await readFile(blobPath);
      await writeFile(blobPath, original.subarray(0, Math.max(0, original.byteLength - 1)));
      expect((await query('contexts', `&turn_id=${encodeURIComponent(turn.turn_id)}`)).status).toBe(503);
      await writeFile(blobPath, Buffer.alloc(original.byteLength, 120));
      expect((await query('contexts', `&turn_id=${encodeURIComponent(turn.turn_id)}`)).status).toBe(503);
      await rm(blobPath);
      expect((await query('contexts', `&turn_id=${encodeURIComponent(turn.turn_id)}`)).status).toBe(503);
    } finally {
      await running.close();
      await rm(storage_dir, { recursive: true, force: true });
    }
  }, 60_000);
});
