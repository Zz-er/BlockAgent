import type {
  CompletionContractV1,
  CompletionRequirementV1,
  ObjectiveAdmissionV1,
  ObjectiveSubjectV1,
} from '@block-agent/core/runtime/execution_contract.js';

export const EXECUTION_FORMAT_VERSION = { major: 1, minor: 1 } as const;

export type ObjectiveState =
  | 'accepted'
  | 'running'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'cancelled';

export type RunState =
  | 'running'
  | 'paused'
  | 'uncertain'
  | 'awaiting_delivery'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'cancelled';

export type StopReason =
  | 'completed'
  | 'yielded'
  | 'max_turns'
  | 'max_commands'
  | 'deadline_exceeded'
  | 'no_progress'
  | 'approval_required'
  | 'command_uncertain'
  | 'delivery_failed'
  | 'provider_failed'
  | 'permission_denied'
  | 'authorization_revoked'
  | 'recovery_failed'
  | 'internal_error'
  | 'cancelled';

export interface ObjectiveRecord {
  objective_id: string;
  canonical_key: string;
  subject: ObjectiveSubjectV1;
  admitted_source_revision: number;
  completion: CompletionContractV1;
  state: ObjectiveState;
  active_run_id?: string;
}

export interface TriggerRecord {
  trigger_id: string;
  delivery_dedupe_key: string;
  objective_id: string;
  source_revision: number;
  status: 'accepted' | 'stale';
  delivery_binding_ref?: string;
}

export interface RunRecord {
  run_id: string;
  objective_id: string;
  trigger_id: string;
  delivery_binding_ref?: string;
  state: RunState;
  authorization_epoch: number;
  turn_count: number;
  command_count: number;
  started_at: string;
  deadline_at: string;
  stop_reason?: StopReason;
  recovery_cursor: number;
}

export interface ObjectiveAdmittedEvent {
  type: 'objective.admitted';
  objective: ObjectiveRecord;
  trigger: TriggerRecord;
  admission: ObjectiveAdmissionV1;
}

export interface TriggerAcceptedEvent {
  type: 'trigger.accepted';
  trigger: TriggerRecord;
  admission: ObjectiveAdmissionV1;
  completion: CompletionContractV1;
}

export interface RunStartedEvent {
  type: 'run.started';
  run: RunRecord;
}

export interface RunTerminalEvent {
  type: 'run.terminal';
  run_id: string;
  state: Extract<RunState, 'completed' | 'failed' | 'blocked' | 'cancelled'>;
  stop_reason: StopReason;
}

export interface ObjectiveTerminalEvent {
  type: 'objective.terminal';
  objective_id: string;
  state: Extract<ObjectiveState, 'completed' | 'failed' | 'blocked' | 'cancelled'>;
}

export type ExecutionEventV1 =
  | ObjectiveAdmittedEvent
  | TriggerAcceptedEvent
  | RunStartedEvent
  | RunTerminalEvent
  | ObjectiveTerminalEvent;

export interface ExecutionEventEnvelopeV1 {
  format_version: typeof EXECUTION_FORMAT_VERSION;
  journal_id: string;
  seq: number;
  event_id: string;
  aggregate_id: string;
  causation_id: string;
  payload: ExecutionEventV1;
  previous_hash: string | null;
  hash: string;
}

export type UnhashedExecutionEventEnvelopeV1 = Omit<ExecutionEventEnvelopeV1, 'hash'>;

export interface ExecutionState {
  journal_id: string | null;
  seq: number;
  hash: string | null;
  objectives: Readonly<Record<string, ObjectiveRecord>>;
  triggers: Readonly<Record<string, TriggerRecord>>;
  runs: Readonly<Record<string, RunRecord>>;
  objective_ids_by_canonical_key: Readonly<Record<string, string>>;
  trigger_ids_by_delivery_dedupe_key: Readonly<Record<string, string>>;
  admission_fingerprints_by_delivery_dedupe_key: Readonly<Record<string, string>>;
}

export function createExecutionState(): ExecutionState {
  return {
    journal_id: null,
    seq: 0,
    hash: null,
    objectives: {},
    triggers: {},
    runs: {},
    objective_ids_by_canonical_key: {},
    trigger_ids_by_delivery_dedupe_key: {},
    admission_fingerprints_by_delivery_dedupe_key: {},
  };
}

export function canonicalObjectiveKey(subject: ObjectiveSubjectV1): string {
  return JSON.stringify([
    subject.authority,
    subject.organization_id ?? null,
    subject.object_type,
    subject.object_id,
  ]);
}

function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be non-empty`);
  }
}

function assertRevision(value: unknown, field: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${field} must be a nonnegative safe integer`);
  }
}

function normalizeSubject(subject: ObjectiveSubjectV1, field: string): ObjectiveSubjectV1 {
  if (typeof subject !== 'object' || subject === null) {
    throw new Error(`${field} must be an object`);
  }
  assertNonEmpty(subject.authority, `${field}.authority`);
  assertNonEmpty(subject.object_type, `${field}.object_type`);
  assertNonEmpty(subject.object_id, `${field}.object_id`);
  if (subject.organization_id !== undefined) {
    assertNonEmpty(subject.organization_id, `${field}.organization_id`);
  }
  return {
    authority: subject.authority,
    ...(subject.organization_id === undefined ? {} : { organization_id: subject.organization_id }),
    object_type: subject.object_type,
    object_id: subject.object_id,
  };
}

function normalizeRequirement(
  requirement: CompletionRequirementV1,
  index: number,
): CompletionRequirementV1 {
  const field = `completion_contract.requirements[${index}]`;
  if (typeof requirement !== 'object' || requirement === null) {
    throw new Error(`${field} must be an object`);
  }
  assertNonEmpty(requirement.requirement_id, `${field}.requirement_id`);
  if (!['delivery_receipt', 'task_terminal', 'verification_receipt'].includes(requirement.kind)) {
    throw new Error(`${field}.kind is unsupported`);
  }
  assertRevision(requirement.minimum_source_revision, `${field}.minimum_source_revision`);
  if (!Array.isArray(requirement.trusted_issuers) || requirement.trusted_issuers.length === 0) {
    throw new Error(`${field}.trusted_issuers must be non-empty`);
  }
  const trusted_issuers = requirement.trusted_issuers.map((issuer, issuerIndex) => {
    assertNonEmpty(issuer, `${field}.trusted_issuers[${issuerIndex}]`);
    return issuer;
  });
  if (requirement.expected_state !== undefined) {
    assertNonEmpty(requirement.expected_state, `${field}.expected_state`);
  }
  return {
    requirement_id: requirement.requirement_id,
    kind: requirement.kind,
    subject: normalizeSubject(requirement.subject, `${field}.subject`),
    minimum_source_revision: requirement.minimum_source_revision,
    trusted_issuers,
    ...(requirement.expected_state === undefined
      ? {}
      : { expected_state: requirement.expected_state }),
  };
}

export function normalizeAdmission(admission: ObjectiveAdmissionV1): ObjectiveAdmissionV1 {
  if (typeof admission !== 'object' || admission === null) {
    throw new Error('admission must be an object');
  }
  if (admission.version !== 1) throw new Error('admission.version must be 1');
  assertNonEmpty(admission.delivery_dedupe_key, 'delivery_dedupe_key');
  assertRevision(admission.source_revision, 'source_revision');
  if (typeof admission.completion_contract !== 'object'
      || admission.completion_contract === null) {
    throw new Error('completion_contract must be an object');
  }
  const contract = admission.completion_contract;
  if (contract.version !== 1) throw new Error('completion_contract.version must be 1');
  if (contract.mode !== 'reply' && contract.mode !== 'task') {
    throw new Error('completion_contract.mode is unsupported');
  }
  if (!Array.isArray(contract.requirements)) {
    throw new Error('completion_contract.requirements must be an array');
  }
  const delivery = admission.delivery_binding_ref ?? contract.delivery_binding_ref;
  if (admission.delivery_binding_ref !== undefined) {
    assertNonEmpty(admission.delivery_binding_ref, 'delivery_binding_ref');
  }
  if (contract.delivery_binding_ref !== undefined) {
    assertNonEmpty(contract.delivery_binding_ref, 'completion_contract.delivery_binding_ref');
  }
  if (admission.delivery_binding_ref !== undefined
      && contract.delivery_binding_ref !== undefined
      && admission.delivery_binding_ref !== contract.delivery_binding_ref) {
    throw new Error('admission delivery bindings conflict');
  }
  const requirements = contract.requirements.map(normalizeRequirement);
  const seen = new Set<string>();
  for (const current of requirements) {
    if (seen.has(current.requirement_id)) {
      throw new Error(`duplicate requirement ID ${current.requirement_id}`);
    }
    seen.add(current.requirement_id);
  }
  return {
    version: 1,
    delivery_dedupe_key: admission.delivery_dedupe_key,
    canonical_subject: normalizeSubject(admission.canonical_subject, 'canonical_subject'),
    source_revision: admission.source_revision,
    completion_contract: {
      version: 1,
      mode: contract.mode,
      requirements,
      ...(delivery === undefined ? {} : { delivery_binding_ref: delivery }),
    },
    ...(delivery === undefined ? {} : { delivery_binding_ref: delivery }),
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value !== 'object' || value === null) return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record).sort().map((key) => [key, canonicalize(record[key])]),
  );
}

export function admissionFingerprint(admission: ObjectiveAdmissionV1): string {
  return JSON.stringify(canonicalize(admission));
}

export function unionCompletionContracts(
  current: CompletionContractV1,
  incoming: CompletionContractV1,
): CompletionContractV1 {
  if (current.mode !== incoming.mode) {
    throw new Error('completion mode conflicts with the existing Objective');
  }
  if (current.delivery_binding_ref !== incoming.delivery_binding_ref) {
    throw new Error('delivery binding conflicts with the existing Objective');
  }
  const requirements = [...current.requirements];
  const byId = new Map(requirements.map((requirement) => [requirement.requirement_id, requirement]));
  for (const requirement of incoming.requirements) {
    const existing = byId.get(requirement.requirement_id);
    if (existing === undefined) {
      requirements.push(requirement);
      byId.set(requirement.requirement_id, requirement);
    } else if (JSON.stringify(canonicalize(existing)) !== JSON.stringify(canonicalize(requirement))) {
      throw new Error(
        `requirement ${requirement.requirement_id} conflicts with the existing contract`,
      );
    }
  }
  return {
    version: 1,
    mode: current.mode,
    requirements,
    ...(current.delivery_binding_ref === undefined
      ? {}
      : { delivery_binding_ref: current.delivery_binding_ref }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseFormatVersion(value: unknown): { major: number; minor: number } {
  if (typeof value === 'number') return { major: value, minor: 0 };
  if (typeof value === 'string') {
    const match = /^(\d+)\.(\d+)$/.exec(value);
    if (match !== null) return { major: Number(match[1]), minor: Number(match[2]) };
  }
  if (isRecord(value)) {
    if (typeof value.major === 'number' && typeof value.minor === 'number') {
      return { major: value.major, minor: value.minor };
    }
  }
  return { major: Number.NaN, minor: Number.NaN };
}

export function upcastExecutionEventEnvelope(input: unknown): ExecutionEventEnvelopeV1 {
  if (!isRecord(input)) throw new Error('execution event envelope must be an object');
  const version = parseFormatVersion(input.format_version);
  if (!Number.isSafeInteger(version.major)
      || !Number.isSafeInteger(version.minor)
      || version.major !== EXECUTION_FORMAT_VERSION.major
      || version.minor < 0
      || version.minor > EXECUTION_FORMAT_VERSION.minor) {
    throw new Error('unsupported execution event format');
  }
  return {
    ...input,
    format_version: EXECUTION_FORMAT_VERSION,
  } as unknown as ExecutionEventEnvelopeV1;
}

function validateEnvelope(state: ExecutionState, input: unknown): ExecutionEventEnvelopeV1 {
  const event = upcastExecutionEventEnvelope(input);
  assertNonEmpty(event.journal_id, 'journal_id');
  assertNonEmpty(event.event_id, 'event_id');
  assertNonEmpty(event.aggregate_id, 'aggregate_id');
  assertNonEmpty(event.causation_id, 'causation_id');
  assertNonEmpty(event.hash, 'hash');
  if (!Number.isSafeInteger(event.seq) || event.seq <= 0) {
    throw new Error('seq must be a positive safe integer');
  }
  if (event.seq !== state.seq + 1) {
    throw new Error(`event seq ${event.seq} does not follow cursor ${state.seq}`);
  }
  if (state.journal_id !== null && event.journal_id !== state.journal_id) {
    throw new Error('event journal_id does not match replay state');
  }
  if (event.previous_hash !== state.hash) {
    throw new Error('event previous_hash does not match replay state');
  }
  if (!isRecord(event.payload) || typeof event.payload.type !== 'string') {
    throw new Error('event payload must have a string type');
  }
  return event;
}

function assertRecord(value: unknown, field: string): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalize(left)) === JSON.stringify(canonicalize(right));
}

function assertNewId(records: Readonly<Record<string, unknown>>, id: string, field: string): void {
  assertNonEmpty(id, field);
  if (records[id] !== undefined) throw new Error(`${field} ${id} already exists`);
}

function applyCursor(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): Pick<ExecutionState, 'journal_id' | 'seq' | 'hash'> {
  return { journal_id: event.journal_id, seq: event.seq, hash: event.hash };
}

const TERMINAL_OBJECTIVE_STATES: readonly ObjectiveState[] = [
  'completed', 'failed', 'blocked', 'cancelled',
];
const TERMINAL_RUN_STATES: readonly RunState[] = [
  'completed', 'failed', 'blocked', 'cancelled',
];
const STOP_REASONS: readonly StopReason[] = [
  'completed',
  'yielded',
  'max_turns',
  'max_commands',
  'deadline_exceeded',
  'no_progress',
  'approval_required',
  'command_uncertain',
  'delivery_failed',
  'provider_failed',
  'permission_denied',
  'authorization_revoked',
  'recovery_failed',
  'internal_error',
  'cancelled',
];

function reduceObjectiveAdmitted(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as ObjectiveAdmittedEvent;
  assertRecord(payload.objective, 'objective');
  assertRecord(payload.trigger, 'trigger');
  const admission = normalizeAdmission(payload.admission);
  const objective = payload.objective;
  const trigger = payload.trigger;
  assertNewId(state.objectives, objective.objective_id, 'objective_id');
  assertNewId(state.triggers, trigger.trigger_id, 'trigger_id');
  const canonicalKey = canonicalObjectiveKey(admission.canonical_subject);
  if (state.objective_ids_by_canonical_key[canonicalKey] !== undefined) {
    throw new Error('objective.admitted duplicates a canonical Objective');
  }
  if (state.trigger_ids_by_delivery_dedupe_key[admission.delivery_dedupe_key] !== undefined) {
    throw new Error('objective.admitted duplicates a delivery dedupe key');
  }
  if (objective.canonical_key !== canonicalKey
      || !sameValue(objective.subject, admission.canonical_subject)
      || objective.admitted_source_revision !== admission.source_revision
      || !sameValue(objective.completion, admission.completion_contract)
      || objective.state !== 'accepted'
      || objective.active_run_id !== undefined) {
    throw new Error('objective.admitted Objective does not match its admission');
  }
  if (trigger.objective_id !== objective.objective_id
      || trigger.delivery_dedupe_key !== admission.delivery_dedupe_key
      || trigger.source_revision !== admission.source_revision
      || trigger.status !== 'accepted'
      || trigger.delivery_binding_ref !== admission.delivery_binding_ref) {
    throw new Error('objective.admitted Trigger does not match its admission');
  }
  if (event.aggregate_id !== objective.objective_id || event.causation_id !== trigger.trigger_id) {
    throw new Error('objective.admitted envelope IDs do not match its records');
  }
  return {
    ...state,
    ...applyCursor(state, event),
    objectives: { ...state.objectives, [objective.objective_id]: objective },
    triggers: { ...state.triggers, [trigger.trigger_id]: trigger },
    objective_ids_by_canonical_key: {
      ...state.objective_ids_by_canonical_key,
      [objective.canonical_key]: objective.objective_id,
    },
    trigger_ids_by_delivery_dedupe_key: {
      ...state.trigger_ids_by_delivery_dedupe_key,
      [trigger.delivery_dedupe_key]: trigger.trigger_id,
    },
    admission_fingerprints_by_delivery_dedupe_key: {
      ...state.admission_fingerprints_by_delivery_dedupe_key,
      [trigger.delivery_dedupe_key]: admissionFingerprint(admission),
    },
  };
}

function reduceTriggerAccepted(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as TriggerAcceptedEvent;
  assertRecord(payload.trigger, 'trigger');
  const admission = normalizeAdmission(payload.admission);
  const trigger = payload.trigger;
  assertNewId(state.triggers, trigger.trigger_id, 'trigger_id');
  const objective = state.objectives[trigger.objective_id];
  if (objective === undefined) throw new Error('trigger.accepted references an unknown Objective');
  if (TERMINAL_OBJECTIVE_STATES.includes(objective.state)) {
    throw new Error('terminal Objective cannot accept another Trigger');
  }
  if (canonicalObjectiveKey(admission.canonical_subject) !== objective.canonical_key) {
    throw new Error('trigger.accepted admission has a different canonical Objective');
  }
  if (state.trigger_ids_by_delivery_dedupe_key[admission.delivery_dedupe_key] !== undefined) {
    throw new Error('trigger.accepted duplicates a delivery dedupe key');
  }
  const completion = unionCompletionContracts(objective.completion, admission.completion_contract);
  const expectedStatus = admission.source_revision > objective.admitted_source_revision
    ? 'accepted'
    : 'stale';
  if (trigger.delivery_dedupe_key !== admission.delivery_dedupe_key
      || trigger.source_revision !== admission.source_revision
      || trigger.status !== expectedStatus
      || trigger.delivery_binding_ref !== admission.delivery_binding_ref
      || !sameValue(payload.completion, completion)) {
    throw new Error('trigger.accepted payload does not match its admission');
  }
  if (event.aggregate_id !== objective.objective_id || event.causation_id !== trigger.trigger_id) {
    throw new Error('trigger.accepted envelope IDs do not match its records');
  }
  const updatedObjective: ObjectiveRecord = {
    ...objective,
    admitted_source_revision: Math.max(
      objective.admitted_source_revision,
      trigger.source_revision,
    ),
    completion,
  };
  return {
    ...state,
    ...applyCursor(state, event),
    objectives: { ...state.objectives, [objective.objective_id]: updatedObjective },
    triggers: { ...state.triggers, [trigger.trigger_id]: trigger },
    trigger_ids_by_delivery_dedupe_key: {
      ...state.trigger_ids_by_delivery_dedupe_key,
      [trigger.delivery_dedupe_key]: trigger.trigger_id,
    },
    admission_fingerprints_by_delivery_dedupe_key: {
      ...state.admission_fingerprints_by_delivery_dedupe_key,
      [trigger.delivery_dedupe_key]: admissionFingerprint(admission),
    },
  };
}

function reduceRunStarted(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as RunStartedEvent;
  assertRecord(payload.run, 'run');
  const run = payload.run;
  assertNewId(state.runs, run.run_id, 'run_id');
  assertNonEmpty(run.objective_id, 'run.objective_id');
  assertNonEmpty(run.trigger_id, 'run.trigger_id');
  assertNonEmpty(run.started_at, 'run.started_at');
  assertNonEmpty(run.deadline_at, 'run.deadline_at');
  assertRevision(run.authorization_epoch, 'run.authorization_epoch');
  assertRevision(run.turn_count, 'run.turn_count');
  assertRevision(run.command_count, 'run.command_count');
  assertRevision(run.recovery_cursor, 'run.recovery_cursor');
  if (run.delivery_binding_ref !== undefined) {
    assertNonEmpty(run.delivery_binding_ref, 'run.delivery_binding_ref');
  }
  if (run.state !== 'running' || run.stop_reason !== undefined) {
    throw new Error('run.started must create a nonterminal running Run');
  }
  const objective = state.objectives[run.objective_id];
  if (objective === undefined) throw new Error('run.started references an unknown Objective');
  if (TERMINAL_OBJECTIVE_STATES.includes(objective.state)) {
    throw new Error('terminal Objective cannot start a Run');
  }
  if (objective.active_run_id !== undefined) {
    throw new Error('Objective already has an active Run');
  }
  const trigger = state.triggers[run.trigger_id];
  if (trigger === undefined || trigger.objective_id !== objective.objective_id) {
    throw new Error('run.started references an invalid Trigger');
  }
  if (trigger.status === 'stale') throw new Error('stale Trigger cannot start a Run');
  if (run.delivery_binding_ref !== trigger.delivery_binding_ref) {
    throw new Error('Run delivery binding must match its initiating Trigger');
  }
  if (event.aggregate_id !== objective.objective_id || event.causation_id !== trigger.trigger_id) {
    throw new Error('run.started envelope IDs do not match its records');
  }
  return {
    ...state,
    ...applyCursor(state, event),
    objectives: {
      ...state.objectives,
      [objective.objective_id]: { ...objective, state: 'running', active_run_id: run.run_id },
    },
    runs: { ...state.runs, [run.run_id]: run },
  };
}

function reduceRunTerminal(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as RunTerminalEvent;
  assertNonEmpty(payload.run_id, 'run_id');
  if (!TERMINAL_RUN_STATES.includes(payload.state)) {
    throw new Error('run.terminal state must be terminal');
  }
  if (!STOP_REASONS.includes(payload.stop_reason)) {
    throw new Error('run.terminal stop_reason is unsupported');
  }
  const run = state.runs[payload.run_id];
  if (run === undefined) throw new Error('run.terminal references an unknown Run');
  if (TERMINAL_RUN_STATES.includes(run.state)) throw new Error('terminal Run is immutable');
  const objective = state.objectives[run.objective_id];
  if (objective === undefined || objective.active_run_id !== run.run_id) {
    throw new Error('run.terminal Run is not active for its Objective');
  }
  if (event.aggregate_id !== objective.objective_id || event.causation_id !== run.run_id) {
    throw new Error('run.terminal envelope IDs do not match its Run');
  }
  const { active_run_id: _activeRunId, ...objectiveWithoutActiveRun } = objective;
  const terminalRun: RunRecord = {
    ...run,
    state: payload.state,
    stop_reason: payload.stop_reason,
  };
  return {
    ...state,
    ...applyCursor(state, event),
    objectives: {
      ...state.objectives,
      [objective.objective_id]: objectiveWithoutActiveRun,
    },
    runs: { ...state.runs, [run.run_id]: terminalRun },
  };
}

function reduceObjectiveTerminal(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as ObjectiveTerminalEvent;
  assertNonEmpty(payload.objective_id, 'objective_id');
  if (!TERMINAL_OBJECTIVE_STATES.includes(payload.state)) {
    throw new Error('objective.terminal state must be terminal');
  }
  const objective = state.objectives[payload.objective_id];
  if (objective === undefined) throw new Error('objective.terminal references an unknown Objective');
  if (TERMINAL_OBJECTIVE_STATES.includes(objective.state)) {
    throw new Error('terminal Objective is immutable');
  }
  if (objective.active_run_id !== undefined) {
    throw new Error('Objective cannot become terminal while a Run is active');
  }
  if (event.aggregate_id !== objective.objective_id) {
    throw new Error('objective.terminal aggregate_id does not match its Objective');
  }
  return {
    ...state,
    ...applyCursor(state, event),
    objectives: {
      ...state.objectives,
      [objective.objective_id]: { ...objective, state: payload.state },
    },
  };
}

export function reduceExecutionEvent(
  state: ExecutionState,
  input: unknown,
): ExecutionState {
  const event = validateEnvelope(state, input);
  const payloadType = (event.payload as { type: string }).type;
  switch (payloadType) {
    case 'objective.admitted':
      return reduceObjectiveAdmitted(state, event);
    case 'trigger.accepted':
      return reduceTriggerAccepted(state, event);
    case 'run.started':
      return reduceRunStarted(state, event);
    case 'run.terminal':
      return reduceRunTerminal(state, event);
    case 'objective.terminal':
      return reduceObjectiveTerminal(state, event);
    default:
      throw new Error(`unsupported execution event type ${payloadType}`);
  }
}
