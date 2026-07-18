import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DurableOrganizationTaskAuthority,
  createOrganizationTaskHttpHandler,
  type OrganizationTaskAuthentication,
} from '@block-agent/app-organization_assistant/task_authority.js';
import { computeDeliveryDigest } from '@block-agent/app-im_proxy/keyed_delivery.js';

import { awaitTurnsSettled, executionKernelRuntime, launch, organizationAdmissionRuntime } from '../src/launch.js';
import { loadConfig } from '../src/config.js';
import { makeCliChannel } from '../src/cli_channel.js';
import type { LauncherConfig } from '../src/types.js';

const roots: string[] = [];
const servers: Server[] = [];
const closeables: Array<{ close(): void }> = [];
const journals: Array<{ close(): Promise<void> }> = [];
const originalEnvironment = { ...process.env };
afterEach(async () => {
  await Promise.all(journals.splice(0).map((journal) => journal.close()));
  servers.reverse().forEach((server) => server.closeAllConnections());
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) =>
    server.close((error) => error === undefined ? resolve() : reject(error)))));
  closeables.splice(0).forEach((value) => value.close());
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

function config(storage_dir: string, execution_kernel?: LauncherConfig['execution_kernel']): LauncherConfig {
  return {
    provider: { kind: 'mock', model: 'mock' }, storage_dir, ...(execution_kernel === undefined ? {} : { execution_kernel }),
    apps: {
      agent_identity: { enabled: false }, messages: { enabled: false }, memory: { enabled: false }, base: { enabled: false },
      memory_letta: { enabled: false }, task: { enabled: false }, stats: { enabled: false }, skill: { enabled: false },
      im_proxy: { enabled: false }, oa_proxy: { enabled: false }, task_proxy: { enabled: false },
    },
  };
}

function productionConfig(storage_dir: string, providerBase: string): LauncherConfig {
  const value = config(storage_dir, { enabled: true, instance_id: 'agent-production', organization_id: 'org-production' });
  value.provider = { kind: 'openai-compat', model: 'test-model', base_url: providerBase, thinking_format: 'none' };
  value.apps.organization_assistant = { enabled: true };
  return value;
}

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function openAiEndpoint(turn: 'terminal' | 'final'): Promise<{ base: string; requests: Array<Record<string, unknown>> }> {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      requests.push(body);
      let event: string;
      if (turn === 'terminal') {
        const tools = body.tools as Array<{ function: { name: string; description: string } }>;
        const command = tools.find((item) => item.function.description.includes('Kernel-only keyed'));
        if (command === undefined) {
          event = '';
        } else {
          event = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'terminal-call', function: { name: command.function.name, arguments: JSON.stringify({ operation: 'complete', task_ref: 'opaque-production-task', terminal_state: 'done' }) } }] } }] })}\n\n`;
        }
      } else {
        event = `data: ${JSON.stringify({ choices: [{ delta: { content: 'production reply bytes' } }] })}\n\n`;
      }
      const payload = `${event}data: [DONE]\n\n`;
      response.writeHead(200, {
        'connection': 'close',
        'content-length': Buffer.byteLength(payload),
        'content-type': 'text/event-stream',
      });
      response.end(payload);
    });
  });
  return { base: await listen(server), requests };
}

async function blockedTerminalEndpoint(): Promise<{
  base: string;
  started: Promise<void>;
  release(): void;
}> {
  const started = deferred();
  const released = deferred();
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => void (async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        tools: Array<{ function: { name: string; description: string } }>;
      };
      const command = body.tools.find((item) => item.function.description.includes('Kernel-only keyed'));
      if (command === undefined) throw new Error('production Organization command is unavailable');
      started.resolve();
      await released.promise;
      const event = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{
        index: 0, id: 'blocked-terminal-call', function: {
          name: command.function.name,
          arguments: JSON.stringify({ operation: 'complete', task_ref: 'opaque-production-task', terminal_state: 'done' }),
        },
      }] } }] })}\n\n`;
      const payload = `${event}data: [DONE]\n\n`;
      response.writeHead(200, {
        'connection': 'close',
        'content-length': Buffer.byteLength(payload),
        'content-type': 'text/event-stream',
      });
      response.end(payload);
    })().catch((error) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    }));
  });
  return { base: await listen(server), started: started.promise, release: released.resolve };
}

async function organizationAuthority(sourceRevision: number): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), 'block-agent-organization-authority-'));
  roots.push(directory);
  const evidenceKey = Buffer.alloc(32, 7);
  const authority = new DurableOrganizationTaskAuthority({
    dir: directory,
    evidence_key: evidenceKey,
    mutate: async () => ({ source_revision: sourceRevision, receipt_id: `receipt-${sourceRevision}` }),
  });
  closeables.push(authority);
  const authentication: OrganizationTaskAuthentication = {
    organization_id: 'org-production', scope: 'execution-kernel', session_id: 'production-session',
  };
  const handler = createOrganizationTaskHttpHandler({
    authority,
    authenticate: async (request) => request.headers.authorization === 'Bearer production-session'
      ? authentication : undefined,
  });
  process.env['ORGANIZATION_NODE_SESSION'] = 'production-session';
  process.env['ORGANIZATION_NODE_EVIDENCE_KEY'] = evidenceKey.toString('base64');
  process.env['ORGANIZATION_NODE_ORGANIZATION_ID'] = 'org-production';
  const base = await listen(createServer((request, response) => {
    if (request.url === '/api/org/v1/agent-svc/organization/context') {
      if (request.headers.authorization !== 'Bearer production-session') {
        response.writeHead(401); response.end(); return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        assignment: { id: 'assignment-production', principal_id: 'agent-production', version: 1 },
        policy: { allowed_capabilities: [], approval_required_capabilities: [], max_actions_per_hour: 1, version: 1 },
        attention_items: [], action_requests: [], briefings: [],
      }));
      return;
    }
    void handler(request, response);
  }));
  process.env['ORGANIZATION_NODE_URL'] = base;
  process.env['OPENAI_API_KEY'] = 'local-test-key';
  return base;
}

async function tamperingProxy(upstream: string): Promise<string> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => void (async () => {
      const body = Buffer.concat(chunks);
      const target = new URL(request.url ?? '/', upstream);
      const upstreamResponse = await fetch(target, {
        ...(request.method === undefined ? {} : { method: request.method }),
        headers: { authorization: request.headers.authorization ?? '', 'content-type': 'application/json' },
        ...(body.byteLength === 0 ? {} : { body }),
      });
      const value = await upstreamResponse.json() as Record<string, unknown>;
      const receipt = value.receipt as { result?: Record<string, unknown> } | undefined;
      if (receipt?.result !== undefined) receipt.result.object_ref = 'tampered-object';
      response.writeHead(upstreamResponse.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    })().catch(() => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    }));
  });
  return listen(server);
}

function executionDirectory(root: string, instanceId: string): string {
  return join(root, '.block-agent', 'execution', instanceId);
}

const REPLY_BINDING = 'imb_v1_abcdefghijklmnop';
const REPLY_LOGICAL = 'org-delivery:production-reply';

async function imDeliveryEndpoint(dropFirstResponse = false): Promise<{
  base: string;
  sends: Array<{ text: string; idempotency_key: string }>;
  status_requests: string[];
}> {
  const sends: Array<{ text: string; idempotency_key: string }> = [];
  const status_requests: string[] = [];
  const receipts = new Map<string, { message_id: string; seq: number; request_sha256: string }>();
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.headers.authorization !== 'Bearer delivery-token') {
      response.writeHead(401).end(JSON.stringify({ kind: 'failed', code: 'authentication_failed' }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/im/delivery/v1/status') {
      const key = url.searchParams.get('idempotency_key') ?? '';
      status_requests.push(key);
      const receipt = receipts.get(key);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(receipt === undefined ? { kind: 'not_found' } : {
        kind: 'receipt', binding_ref: REPLY_BINDING, idempotency_key: key,
        request_sha256: receipt.request_sha256, receipt: { message_id: receipt.message_id, seq: receipt.seq },
      }));
      return;
    }
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        binding_ref: string; idempotency_key: string; text: string;
      };
      let receipt = receipts.get(body.idempotency_key);
      if (receipt === undefined) {
        sends.push({ text: body.text, idempotency_key: body.idempotency_key });
        receipt = {
          message_id: 'remote-message-1', seq: 41,
          request_sha256: computeDeliveryDigest({
            binding_ref: body.binding_ref, conversation_id: 'opaque-conversation-1', text: body.text,
          }),
        };
        receipts.set(body.idempotency_key, receipt);
        if (dropFirstResponse) {
          request.socket.destroy();
          return;
        }
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        kind: 'receipt', binding_ref: body.binding_ref, idempotency_key: body.idempotency_key,
        request_sha256: receipt.request_sha256, receipt: { message_id: receipt.message_id, seq: receipt.seq },
      }));
    });
  });
  const base = await listen(server);
  process.env['BLOCK_AGENT_IM_DELIVERY_URL'] = base;
  process.env['BLOCK_AGENT_IM_DELIVERY_TOKEN'] = 'delivery-token';
  process.env['BLOCK_AGENT_IM_DELIVERY_BINDINGS'] = JSON.stringify({
    [REPLY_LOGICAL]: { binding_ref: REPLY_BINDING, conversation_id: 'opaque-conversation-1' },
  });
  process.env['OPENAI_API_KEY'] = 'local-test-key';
  return { base, sends, status_requests };
}

function replyProductionConfig(storage_dir: string, providerBase: string): LauncherConfig {
  const value = productionConfig(storage_dir, providerBase);
  value.apps.organization_assistant = { enabled: false };
  value.apps.im_proxy = { enabled: true };
  return value;
}

describe('execution kernel launch composition', () => {
  it('keeps direct legacy fixtures explicit and creates one durable query runtime when configured', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-launch-'));
    roots.push(root);
    const legacy = await launch(config(root));
    expect(executionKernelRuntime(legacy.runtime)).toBeUndefined();

    const enabled = await launch(config(root, { enabled: true, instance_id: 'agent-a', organization_id: 'org-a' }));
    const query = executionKernelRuntime(enabled.runtime)!;
    expect(query.instance_id).toBe('agent-a');
    expect(query.organization_id).toBe('org-a');
    expect((await query.snapshot()).cursor).toBe(0);
    const composition = organizationAdmissionRuntime(enabled.runtime)!;
    await composition.admission.task_event({
      delivery_dedupe_key: 'restart-nonempty-1', object_ref: 'opaque-restart', source_revision: 1,
    });
    await awaitTurnsSettled(enabled.runtime);
    const before = await query.snapshot();
    expect(before.cursor).toBeGreaterThan(0);
    expect(before.objectives).toHaveLength(1);
    expect(before.runs).toHaveLength(1);
    await composition.journal.close();

    const restarted = await launch(config(root, { enabled: true, instance_id: 'agent-a', organization_id: 'org-a' }));
    const after = await executionKernelRuntime(restarted.runtime)!.snapshot();
    expect(after.cursor).toBe(before.cursor);
    expect(after.objectives.map((value) => value.objective_id)).toEqual(before.objectives.map((value) => value.objective_id));
    expect(after.runs.map((value) => value.run_id)).toEqual(before.runs.map((value) => value.run_id));
    await organizationAdmissionRuntime(restarted.runtime)!.journal.close();
  }, 30_000);

  it('launches the compiled default through the Kernel and honors only the explicit rollback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-default-'));
    roots.push(root);
    const enabledConfig = loadConfig(['--dry-run'], {}, { rootDir: root, rootExplicit: true });
    const enabled = await launch(enabledConfig);
    try {
      expect(executionKernelRuntime(enabled.runtime)?.instance_id).toBe('default');
      await expect(makeCliChannel(enabled).submit('legacy wake must not bypass admission'))
        .rejects.toThrow('managed execution requires an explicit execution_admission event');
    } finally {
      await enabled.shutdown?.();
    }

    const rollbackConfig = loadConfig(['--dry-run', '--execution-kernel=false'], {}, {
      rootDir: root,
      rootExplicit: true,
    });
    const rollback = await launch(rollbackConfig);
    expect(rollbackConfig.execution_legacy_rollback).toBe(true);
    expect(executionKernelRuntime(rollback.runtime)).toBeUndefined();
  });

  it('drives a production opt-in admission into durable objective, run, turn, and context records', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-live-'));
    roots.push(root);
    const enabled = await launch(config(root, { enabled: true, instance_id: 'agent-live', organization_id: 'org-live' }));
    const composition = organizationAdmissionRuntime(enabled.runtime)!;

    await composition.admission.task_event({
      delivery_dedupe_key: 'live-admission-1', object_ref: 'opaque-live-task', source_revision: 1,
    });
    await awaitTurnsSettled(enabled.runtime);

    const snapshot = await executionKernelRuntime(enabled.runtime)!.snapshot();
    expect(snapshot.objectives).toHaveLength(1);
    expect(snapshot.runs).toHaveLength(1);
    expect(snapshot.turns).toHaveLength(1);
    expect(snapshot.contexts).toHaveLength(1);
    await composition.journal.close();
  });

  it('automatically attests an authenticated Organization terminal receipt before completing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-production-terminal-'));
    roots.push(root);
    const provider = await openAiEndpoint('terminal');
    await organizationAuthority(3);
    const launchConfig = productionConfig(root, provider.base);
    launchConfig.apps.task.enabled = true;
    const enabled = await launch(launchConfig);
    const composition = organizationAdmissionRuntime(enabled.runtime)!;
    journals.push(composition.journal);

    await composition.admission.task_event({
      delivery_dedupe_key: 'production-terminal-1', object_ref: 'opaque-production-task', source_revision: 3,
    });
    await awaitTurnsSettled(enabled.runtime);

    const snapshot = await executionKernelRuntime(enabled.runtime)!.snapshot();
    expect(snapshot.runs, JSON.stringify(composition.journal.events.map((event) => event.payload.type))).toHaveLength(1);
    const durableOutcomes = Object.values(composition.journal.state.kernel_turns_by_turn_id)
      .map((turn) => turn.outcome);
    expect(snapshot.runs[0]?.stop_reason, JSON.stringify(durableOutcomes)).toBe('completed');
    expect(snapshot.runs[0]?.state).toBe('completed');
    expect(snapshot.objectives[0]?.state).toBe('completed');
    expect(snapshot.commands).toHaveLength(1);
    expect(provider.requests).toHaveLength(1);
    expect(Object.values(composition.journal.state.completion_evidence_by_id)).toHaveLength(1);
    const types = composition.journal.events.map((event) => event.payload.type);
    const ordered = ['command.receipt_committed', 'completion.evidence_attested', 'completion.blockers_projected', 'run.terminal', 'objective.terminal'];
    const positions = ordered.map((type) => types.lastIndexOf(type as never));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
    expect(existsSync(join(root, '.block-agent', 'apps', 'task', 'tasks.jsonl'))).toBe(false);
    journals.splice(journals.indexOf(composition.journal), 1);
    await composition.journal.close();
  });

  it('does not attest or complete from a stale authoritative terminal receipt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-production-stale-'));
    roots.push(root);
    const provider = await openAiEndpoint('terminal');
    await organizationAuthority(2);
    const enabled = await launch(productionConfig(root, provider.base));
    const composition = organizationAdmissionRuntime(enabled.runtime)!;
    journals.push(composition.journal);

    await composition.admission.task_event({
      delivery_dedupe_key: 'production-stale-1', object_ref: 'opaque-production-task', source_revision: 3,
    });
    await awaitTurnsSettled(enabled.runtime);

    expect(Object.values(composition.journal.state.completion_evidence_by_id)).toHaveLength(0);
    expect(Object.values(composition.journal.state.objectives)[0]?.state).not.toBe('completed');
    expect(Object.values(composition.journal.state.runs)[0]?.state).not.toBe('completed');
    journals.splice(journals.indexOf(composition.journal), 1);
    await composition.journal.close();
  });

  it('rejects a tampered Organization terminal receipt before local evidence or completion', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-production-tampered-'));
    roots.push(root);
    const provider = await openAiEndpoint('terminal');
    const authority = await organizationAuthority(3);
    process.env['ORGANIZATION_NODE_URL'] = await tamperingProxy(authority);
    const enabled = await launch(productionConfig(root, provider.base));
    const composition = organizationAdmissionRuntime(enabled.runtime)!;
    journals.push(composition.journal);

    await composition.admission.task_event({
      delivery_dedupe_key: 'production-tampered-1', object_ref: 'opaque-production-task', source_revision: 3,
    });
    await awaitTurnsSettled(enabled.runtime);

    expect(Object.values(composition.journal.state.command_receipts_by_call_id)).toHaveLength(0);
    expect(Object.values(composition.journal.state.completion_evidence_by_id)).toHaveLength(0);
    expect(Object.values(composition.journal.state.objectives)[0]?.state).not.toBe('completed');
    journals.splice(journals.indexOf(composition.journal), 1);
    await composition.journal.close();
  });

  it('cancels production Organization work while provider generation is in flight', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-production-cancel-'));
    roots.push(root);
    const provider = await blockedTerminalEndpoint();
    await organizationAuthority(2);
    const enabled = await launch(productionConfig(root, provider.base));
    const composition = organizationAdmissionRuntime(enabled.runtime)!;
    journals.push(composition.journal);

    await composition.admission.task_event({
      delivery_dedupe_key: 'production-cancel-start', object_ref: 'opaque-production-task', source_revision: 1,
    });
    await provider.started;
    const originalTrigger = Object.values(composition.journal.state.triggers)[0]!;
    await composition.admission.task_event({
      delivery_dedupe_key: 'production-cancel-control', object_ref: 'opaque-production-task', source_revision: 2,
      terminal_operation: 'cancel',
    });
    provider.release();
    await awaitTurnsSettled(enabled.runtime);

    const run = Object.values(composition.journal.state.runs)[0]!;
    const triggers = Object.values(composition.journal.state.triggers);
    expect(triggers).toHaveLength(2);
    expect(run.trigger_id).toBe(originalTrigger.trigger_id);
    expect(triggers[1]?.termination_intent).toBe('cancel');
    expect(run.authorization_epoch).toBeGreaterThan(0);
    expect(run.state).toBe('cancelled');
    expect(run.stop_reason).toBe('cancelled');
    expect(Object.values(composition.journal.state.kernel_calls_by_call_id)).toEqual([
      expect.objectContaining({ state: 'skipped', reason: 'authorization epoch changed' }),
    ]);
    expect(Object.values(composition.journal.state.command_receipts_by_call_id)).toHaveLength(0);
    expect(Object.values(composition.journal.state.completion_evidence_by_id)).toHaveLength(0);
    journals.splice(journals.indexOf(composition.journal), 1);
    await composition.journal.close();
  });

  it('fences production Organization work when authorization is revoked during generation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-production-revoke-'));
    roots.push(root);
    const provider = await blockedTerminalEndpoint();
    await organizationAuthority(1);
    const enabled = await launch(productionConfig(root, provider.base));
    const composition = organizationAdmissionRuntime(enabled.runtime)!;
    journals.push(composition.journal);

    await composition.admission.task_event({
      delivery_dedupe_key: 'production-revoke-start', object_ref: 'opaque-production-task', source_revision: 1,
    });
    await provider.started;
    const run = Object.values(composition.journal.state.runs)[0]!;
    await composition.kernel!.revoke_authorization({
      version: 1, run_id: run.run_id, request_id: 'production-revoke-control', reason: 'release-gate revocation',
    });
    provider.release();
    await awaitTurnsSettled(enabled.runtime);

    const revoked = composition.journal.state.runs[run.run_id]!;
    expect(revoked.authorization_epoch).toBeGreaterThan(0);
    expect(revoked.state).toBe('blocked');
    expect(revoked.stop_reason).toBe('authorization_revoked');
    expect(Object.values(composition.journal.state.kernel_calls_by_call_id)).toHaveLength(0);
    expect(Object.values(composition.journal.state.completion_evidence_by_id)).toHaveLength(0);
    journals.splice(journals.indexOf(composition.journal), 1);
    await composition.journal.close();
  });

  it('delivers a production reply exactly once and completes from durable receipt evidence', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-production-reply-'));
    roots.push(root);
    const provider = await openAiEndpoint('final');
    const delivery = await imDeliveryEndpoint();
    const enabled = await launch(replyProductionConfig(root, provider.base));
    const composition = organizationAdmissionRuntime(enabled.runtime)!;
    journals.push(composition.journal);

    await composition.admission.im_trigger({
      delivery_dedupe_key: 'production-reply-1', object_ref: 'opaque-production-task',
      source_revision: 1, delivery_binding_ref: REPLY_LOGICAL,
    });
    await awaitTurnsSettled(enabled.runtime);

    const snapshot = await executionKernelRuntime(enabled.runtime)!.snapshot();
    expect(delivery.sends).toEqual([{ text: 'production reply bytes', idempotency_key: expect.any(String) }]);
    expect(snapshot.objectives[0]?.completion.mode).toBe('reply');
    expect(snapshot.objectives[0]?.state).toBe('completed');
    expect(snapshot.runs[0]?.state).toBe('completed');
    const trigger = Object.values(composition.journal.state.triggers)[0]!;
    const run = Object.values(composition.journal.state.runs)[0]!;
    const deliveryRecord = Object.values(composition.journal.state.kernel_deliveries_by_run_id)[0]!;
    expect(deliveryRecord.state).toBe('receipt_committed');
    expect(new Set([trigger.trigger_id, run.run_id, deliveryRecord.delivery_id]).size).toBe(3);
    expect(run.trigger_id).toBe(trigger.trigger_id);
    expect(deliveryRecord.run_id).toBe(run.run_id);
    expect(Object.values(composition.journal.state.completion_evidence_by_id)[0]?.kind).toBe('delivery_receipt');
    const types = composition.journal.events.map((event) => event.payload.type);
    expect(types.indexOf('trigger.accepted')).toBe(-1);
    expect(types.indexOf('run.started')).toBeLessThan(types.indexOf('delivery.prepared'));
    expect(types.indexOf('delivery.receipt_committed')).toBeLessThan(types.indexOf('completion.evidence_attested'));
    expect(types.indexOf('completion.evidence_attested')).toBeLessThan(types.indexOf('run.terminal'));
    journals.splice(journals.indexOf(composition.journal), 1);
    await composition.journal.close();
  });

  it('restarts and reconciles a remote delivery commit before the local receipt without resending', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-production-reconcile-'));
    roots.push(root);
    const provider = await openAiEndpoint('final');
    const delivery = await imDeliveryEndpoint(true);
    const launchConfig = replyProductionConfig(root, provider.base);
    const first = await launch(launchConfig);
    const firstComposition = organizationAdmissionRuntime(first.runtime)!;
    await firstComposition.admission.im_trigger({
      delivery_dedupe_key: 'production-reply-recovery-1', object_ref: 'opaque-production-task',
      source_revision: 1, delivery_binding_ref: REPLY_LOGICAL,
    });
    await awaitTurnsSettled(first.runtime);
    expect(delivery.sends).toHaveLength(1);
    expect(Object.values(firstComposition.journal.state.runs)[0]?.state).not.toBe('completed');
    await firstComposition.journal.close();
    const diagnosticTrace = join(root, '.block-agent', 'apps', 'turn_log', 'runtime_log.jsonl');
    writeFileSync(diagnosticTrace, '{"diagnostic_only":true}\n');
    expect(existsSync(diagnosticTrace)).toBe(true);
    rmSync(diagnosticTrace);
    expect(existsSync(diagnosticTrace)).toBe(false);

    const restarted = await launch(launchConfig);
    const recovered = organizationAdmissionRuntime(restarted.runtime)!;
    journals.push(recovered.journal);
    await recovered.admission.im_trigger({
      delivery_dedupe_key: 'production-reply-recovery-1', object_ref: 'opaque-production-task',
      source_revision: 1, delivery_binding_ref: REPLY_LOGICAL,
    });
    await awaitTurnsSettled(restarted.runtime);

    expect(delivery.sends).toHaveLength(1);
    expect(delivery.status_requests).toHaveLength(1);
    expect(Object.values(recovered.journal.state.objectives)[0]?.state).toBe('completed');
    expect(Object.values(recovered.journal.state.runs)[0]?.state).toBe('completed');
    const types = recovered.journal.events.map((event) => event.payload.type);
    expect(types).toContain('delivery.reconcile_started');
    expect(types.indexOf('delivery.reconcile_started')).toBeLessThan(types.indexOf('delivery.receipt_committed'));
    expect(types.indexOf('delivery.receipt_committed')).toBeLessThan(types.indexOf('completion.evidence_attested'));
    journals.splice(journals.indexOf(recovered.journal), 1);
    await recovered.journal.close();
  });

  it('isolates runtime directories by safe instance id and rejects organization mismatch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-isolation-'));
    roots.push(root);
    const first = await launch(config(root, { enabled: true, instance_id: 'agent-one', organization_id: 'org-one' }));
    const second = await launch(config(root, { enabled: true, instance_id: 'agent-two', organization_id: 'org-two' }));
    await organizationAdmissionRuntime(first.runtime)!.admission.task_event({ delivery_dedupe_key: 'first-only', object_ref: 'opaque-first', source_revision: 1 });
    await awaitTurnsSettled(first.runtime);
    expect((await executionKernelRuntime(first.runtime)!.snapshot()).objectives).toHaveLength(1);
    expect((await executionKernelRuntime(second.runtime)!.snapshot()).objectives).toHaveLength(0);
    await organizationAdmissionRuntime(first.runtime)!.journal.close();
    await organizationAdmissionRuntime(second.runtime)!.journal.close();

    await expect(launch(config(root, { enabled: true, instance_id: '../unsafe', organization_id: 'org-one' }))).rejects.toThrow('execution_kernel configuration is invalid');
  });

  it.each(['corrupt', 'truncated'] as const)('fails launch closed for a %s durable Journal record', async (failure) => {
    const root = mkdtempSync(join(tmpdir(), `block-agent-execution-${failure}-`));
    roots.push(root);
    const launchConfig = config(root, { enabled: true, instance_id: `agent-${failure}`, organization_id: 'org-corrupt' });
    const enabled = await launch(launchConfig);
    const composition = organizationAdmissionRuntime(enabled.runtime)!;
    await composition.admission.task_event({
      delivery_dedupe_key: `${failure}-journal-1`, object_ref: 'opaque-corrupt', source_revision: 1,
    });
    await awaitTurnsSettled(enabled.runtime);
    await composition.journal.close();
    const path = join(executionDirectory(root, `agent-${failure}`), 'journal.jsonl');
    if (failure === 'corrupt') {
      appendFileSync(path, '{"not":"an execution event"}\n');
    } else {
      const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
      lines[0] = lines[0]!.slice(0, -8);
      writeFileSync(path, `${lines.join('\n')}\n`);
    }

    await expect(launch(launchConfig)).rejects.toThrow();
  });

  it('fails closed for reply admission when the composition has no authenticated opaque delivery binding', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-delivery-denied-'));
    roots.push(root);
    const enabled = await launch(config(root, { enabled: true, instance_id: 'agent-delivery', organization_id: 'org-delivery' }));
    expect(() => organizationAdmissionRuntime(enabled.runtime)!.admission.im_trigger({
      delivery_dedupe_key: 'reply-1', object_ref: 'opaque-conversation', source_revision: 1,
      delivery_binding_ref: 'org-delivery:missing-binding',
    })).toThrow('composition-issued handle');
    await organizationAdmissionRuntime(enabled.runtime)!.journal.close();
  });

  it('fails launch closed for partial IM delivery configuration', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-delivery-config-'));
    roots.push(root);
    const previous = process.env['BLOCK_AGENT_IM_DELIVERY_URL'];
    process.env['BLOCK_AGENT_IM_DELIVERY_URL'] = 'http://127.0.0.1:1';
    try {
      await expect(launch(config(root, { enabled: true, instance_id: 'agent-config', organization_id: 'org-config' })))
        .rejects.toThrow('IM delivery runtime configuration is incomplete');
    } finally {
      if (previous === undefined) delete process.env['BLOCK_AGENT_IM_DELIVERY_URL'];
      else process.env['BLOCK_AGENT_IM_DELIVERY_URL'] = previous;
    }
  });
});
