import { createHash } from 'node:crypto';

import type { EvidenceVerifierPolicyV1 } from './evidence_authority.js';
import type { CompletionEvidenceAttestor } from './completion.js';
import type { ExecutionJournal } from './journal.js';
import type { JsonlExecutionJournal } from './jsonl_journal.js';
import type { KernelDeliveryRecordV1 } from './model.js';

type DeliveryJournal = ExecutionJournal | JsonlExecutionJournal;

export interface DeliveryEvidenceAttestorOptions {
  readonly journal: DeliveryJournal;
  readonly attestor: CompletionEvidenceAttestor;
}

export class DeliveryEvidenceAttestor {
  readonly #journal: DeliveryJournal;
  readonly #attestor: CompletionEvidenceAttestor;
  constructor(options: DeliveryEvidenceAttestorOptions) {
    assertExact(options, ['journal', 'attestor'], 'delivery evidence attestor options');
    this.#journal = options.journal; this.#attestor = options.attestor;
  }
  async attest(delivery: KernelDeliveryRecordV1): Promise<void> {
    if (delivery.state !== 'receipt_committed' || delivery.receipt === undefined) {
      throw new Error('delivery evidence requires a durable receipt');
    }
    const objective = this.#journal.state.objectives[delivery.objective_id];
    if (objective === undefined) throw new Error('delivery evidence objective is missing');
    const eventId = Object.entries(this.#journal.state.event_seq_by_id)
      .find(([, seq]) => seq === delivery.journal_seq)?.[0];
    if (eventId === undefined || this.#journal.state.event_type_by_id[eventId] !== 'delivery.receipt_committed') {
      throw new Error('delivery receipt event is not durable');
    }
    for (const requirement of objective.completion.requirements.filter((item) => item.kind === 'delivery_receipt')) {
      await this.#attestor.attest({
        version: 1, evidence_id: `delivery-evidence:${delivery.delivery_id}:${requirement.requirement_id}`,
        objective_id: delivery.objective_id, run_id: delivery.run_id,
        requirement_id: requirement.requirement_id,
        source: {
          event_id: eventId, journal_seq: delivery.journal_seq,
          event_family: 'delivery.receipt_committed', receipt_id: delivery.receipt.message_id,
        },
      });
    }
  }
}

export function createDeliveryEvidenceVerifierPolicy(): EvidenceVerifierPolicyV1 {
  return {
    completion_kinds: ['delivery_receipt'], progress_kinds: ['required_delivery_receipt'],
    resolver_id: 'im-delivery-v1', resolver_version: 1,
    resolver_semantics_sha256: createHash('sha256').update('im-delivery-v1').digest('hex'),
    resolve_source: ({ state, provenance }) => {
      if (provenance.event_family !== 'delivery.receipt_committed'
          || state.event_seq_by_id[provenance.event_id] !== provenance.journal_seq
          || state.event_type_by_id[provenance.event_id] !== provenance.event_family) return undefined;
      const delivery = Object.values(state.kernel_deliveries_by_run_id).find((item) =>
        item.journal_seq === provenance.journal_seq && item.state === 'receipt_committed'
        && item.receipt?.message_id === provenance.receipt_id);
      if (delivery === undefined || delivery.receipt === undefined) return undefined;
      const objective = state.objectives[delivery.objective_id];
      if (objective === undefined) return undefined;
      return {
        version: 1, resolver_id: 'im-delivery-v1', resolver_version: 1,
        resolver_semantics_sha256: createHash('sha256').update('im-delivery-v1').digest('hex'),
        event_id: provenance.event_id, journal_seq: provenance.journal_seq,
        event_family: provenance.event_family, objective_id: delivery.objective_id,
        run_id: delivery.run_id, call_id: delivery.delivery_id,
        receipt_id: delivery.receipt.message_id, kind: 'delivery_receipt',
        subject: objective.subject, source_revision: objective.admitted_source_revision,
        attested_state: { kind: 'delivered', state: 'sent', delivery_binding_ref: delivery.binding_ref },
        delivery_binding_ref: delivery.binding_ref,
        fingerprint_sha256: createHash('sha256').update(JSON.stringify([
          delivery.binding_ref, delivery.request_sha256, delivery.receipt.message_id, delivery.receipt.seq,
        ])).digest('hex'),
        proof_key: `delivery:${delivery.binding_ref}:${delivery.receipt.message_id}`,
        progress_semantics: { receipt_id: delivery.receipt.message_id },
      };
    },
  };
}

function assertExact(value: unknown, keys: readonly string[], field: string): asserts value is Record<string, any> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
      || Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new Error(`${field} must be an exact object`);
  }
}
