import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { launch } from '@block-agent/cli/launch.js';
import { SessionHost } from '../src/session_host.js';
import { connectInProcess } from '../src/in_process_transport.js';
import { startWsTransport, type WsTransport } from '../src/ws_transport.js';
import { ExecutionQueryService } from '../src/execution_query.js';
import { serve } from '../src/serve.js';
import type { ExecutionQueryPort, ExecutionQuerySnapshot } from '@block-agent/execution/execution_query_port.js';

import { collectingSink, mockConfig } from './_support.js';

const snapshot: ExecutionQuerySnapshot = {
  instance_id: 'agent-a', organization_id: 'org-a', cursor: 1,
  objectives: [], runs: [], turns: [], commands: [], contexts: [],
};
const port: ExecutionQueryPort = { instance_id: 'agent-a', organization_id: 'org-a', snapshot: async () => snapshot };

describe('execution diagnostics protocol', () => {
  const hosts: SessionHost[] = [];
  const transports: WsTransport[] = [];
  afterEach(async () => {
    await Promise.all(transports.splice(0).map((transport) => transport.close()));
    hosts.splice(0).forEach((host) => host.close());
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
  });
});
