import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  mkdir,
  open as openNodeFile,
  readFile,
  realpath,
  rename,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

import { directorySyncFor, type NodeDirectoryDurabilityOptions } from './windows_durability.js';

import type {
  ObjectiveAdmissionReceipt,
  ObjectiveAdmissionV1,
} from '@block-agent/core/runtime/execution_contract.js';

import { ExecutionJournal } from './journal.js';
import type {
  AuthoritativeEvidenceEventDraftV1,
  ExecutionIdKind,
  KernelEventDraftV1,
  KernelTerminalCommitV1,
} from './journal.js';
import {
  EXECUTION_FORMAT_VERSION,
  createExecutionState,
  immutableClone,
  reduceExecutionEvent,
  upcastExecutionEventEnvelopeAfterHashVerification,
} from './model.js';
import { ensureDurableDirectory, inspectNodeDirectory } from './durable_directory.js';
import {
  createObservationAppendAuthority,
  type ObservationAppendAuthority,
} from './observation_authority.js';
import {
  createEvidenceAttestationAuthority,
  evidenceVerifierMatchesAuthority,
  type EvidenceAttestationAuthority,
  type EvidenceVerifierHandle,
} from './evidence_authority.js';
import {
  createKernelExecutionAuthority,
  kernelHandleMatchesAuthority,
  type KernelBlockerProjectionHandle,
  type KernelExecutionAuthority,
  type KernelProgressFinalizerHandle,
  type KernelTurnFinishHandle,
  type KernelScopedHandle,
  type KernelHandleKind,
} from './kernel_authority.js';
import type {
  ExecutionEventEnvelopeV1,
  ExecutionState,
  UnhashedExecutionEventEnvelopeV1,
} from './model.js';

const JOURNAL_RECORD_KEYS = [
  'format_version',
  'journal_id',
  'seq',
  'event_id',
  'aggregate_id',
  'causation_id',
  'payload',
  'previous_hash',
  'hash',
] as const;
const SNAPSHOT_KEYS = [
  'format_version',
  'journal_id',
  'cursor',
  'cursor_hash',
  'state',
  'snapshot_hash',
] as const;
const nodeRequire = createRequire(import.meta.url);

export interface JournalFile {
  write(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<{ bytesWritten: number }>;
  datasync(): Promise<void>;
  sync(): Promise<void>;
  truncate(length: number): Promise<void>;
  close(): Promise<void>;
}

export interface JournalIo {
  mkdir(path: string): Promise<void>;
  inspectDirectory(path: string): Promise<void>;
  readFile(path: string): Promise<Buffer>;
  openFile(path: string, flags: string): Promise<JournalFile>;
  rename(from: string, to: string): Promise<void>;
  syncDirectory(path: string): Promise<void>;
}

export interface JsonlExecutionJournalOptions {
  journal_id: string;
  durability_root?: string;
  create_id?: (kind: ExecutionIdKind) => string;
  io?: JournalIo;
  observation_authority?: ObservationAppendAuthority;
  evidence_authority?: EvidenceAttestationAuthority;
  kernel_authority?: KernelExecutionAuthority;
}

interface SnapshotRecord {
  format_version: { major: 1; minor: 0 };
  journal_id: string;
  cursor: number;
  cursor_hash: string | null;
  state: ExecutionState;
  snapshot_hash: string;
}

interface WriterLock {
  release(): Promise<void>;
}

export function createNodeJournalIo(options: NodeDirectoryDurabilityOptions = {}): JournalIo {
  return {
    mkdir: async (path) => { await mkdir(path); },
    inspectDirectory: inspectNodeDirectory,
    readFile: async (path) => readFile(path),
    openFile: async (path, flags) => {
      const handle = await openNodeFile(path, flags);
      return {
        write: async (buffer, offset, length, position) => {
          const result = await handle.write(buffer, offset, length, position);
          return { bytesWritten: result.bytesWritten };
        },
        datasync: async () => handle.datasync(),
        sync: async () => handle.sync(),
        truncate: async (length) => handle.truncate(length),
        close: async () => handle.close(),
      };
    },
    rename: async (from, to) => rename(from, to),
    syncDirectory: async (path) => {
      if ((options.platform ?? process.platform) === 'win32') {
        await directorySyncFor(options)(path);
        return;
      }
      const handle = await openNodeFile(path, fsConstants.O_RDONLY);
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
  };
}

export function canonicalJournalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function hashJournalRecord(record: Record<string, unknown>): string {
  const authority = Object.fromEntries(
    Object.entries(record).filter(([key]) => key !== 'hash'),
  );
  return sha256(Buffer.from(canonicalJournalJson(authority), 'utf8'));
}

export class JsonlExecutionJournal {
  readonly #directory: string;
  readonly #journalPath: string;
  readonly #snapshotPath: string;
  readonly #snapshotTempPath: string;
  readonly #io: JournalIo;
  readonly #file: JournalFile;
  readonly #lock: WriterLock;
  readonly #journal: ExecutionJournal;
  readonly #observationAuthority: ObservationAppendAuthority;
  readonly #evidenceAuthority: EvidenceAttestationAuthority;
  readonly #kernelAuthority: KernelExecutionAuthority;
  #poisoned: Error | null = null;
  #operationQueue: Promise<void> = Promise.resolve();
  #closePromise: Promise<void> | undefined;
  #closed = false;
  #snapshotCursor: number;

  private constructor(options: {
    directory: string;
    io: JournalIo;
    file: JournalFile;
    lock: WriterLock;
    journal: ExecutionJournal;
    snapshotCursor: number;
    observationAuthority: ObservationAppendAuthority;
    evidenceAuthority: EvidenceAttestationAuthority;
    kernelAuthority: KernelExecutionAuthority;
  }) {
    this.#directory = options.directory;
    this.#journalPath = join(options.directory, 'journal.jsonl');
    this.#snapshotPath = join(options.directory, 'snapshot.json');
    this.#snapshotTempPath = join(options.directory, 'snapshot.json.tmp');
    this.#io = options.io;
    this.#file = options.file;
    this.#lock = options.lock;
    this.#journal = options.journal;
    this.#snapshotCursor = options.snapshotCursor;
    this.#observationAuthority = options.observationAuthority;
    this.#evidenceAuthority = options.evidenceAuthority;
    this.#kernelAuthority = options.kernelAuthority;
  }

  static async open(
    directoryInput: string,
    options: JsonlExecutionJournalOptions,
  ): Promise<JsonlExecutionJournal> {
    assertNonEmpty(options?.journal_id, 'journal_id');
    const io = options.io ?? createNodeJournalIo();
    const directory = resolve(directoryInput);
    await ensureDurableDirectory(options.durability_root ?? dirname(directory), directory, io);
    const canonicalDirectory = await realpath(directory);
    const lock = await acquireWriterLock(canonicalDirectory);
    let file: JournalFile | undefined;
    try {
      const journalPath = join(canonicalDirectory, 'journal.jsonl');
      try {
        file = await io.openFile(journalPath, 'r+');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        file = await io.openFile(journalPath, 'w+');
      }
      await io.syncDirectory(canonicalDirectory);
      const raw = await io.readFile(journalPath);
      const completeLength = finalCompleteLineLength(raw);
      if (completeLength !== raw.length) {
        await file.truncate(completeLength);
        await file.datasync();
      }
      const events = parseAndVerifyJournal(raw.subarray(0, completeLength), options.journal_id);
      const observationAuthority = options.observation_authority
        ?? createObservationAppendAuthority({ managed_declarations: {} });
      const evidenceAuthority = options.evidence_authority
        ?? createEvidenceAttestationAuthority({
          authority_id: 'empty', authority_version: 1,
          semantics_sha256: '0'.repeat(64), verifiers: {}, accepted_history: [],
        });
      const kernelAuthority = options.kernel_authority ?? createKernelExecutionAuthority({
        authority_id: 'empty-kernel', authority_version: 1, semantics_sha256: '0'.repeat(64),
      });
      const snapshotCursor = await validatedSnapshotCursor(
        io,
        join(canonicalDirectory, 'snapshot.json'),
        options.journal_id,
        events,
      );
      const createId = options.create_id ?? ((kind: ExecutionIdKind) => `${kind}-${randomUUID()}`);
      let appendOffset = completeLength;
      let owner: JsonlExecutionJournal | undefined;
      const journal = new ExecutionJournal({
        journal_id: options.journal_id,
        create_id: createId,
        hash_event: (event) => hashJournalRecord(event as unknown as Record<string, unknown>),
        initial_events: events,
        observation_authority: observationAuthority,
        evidence_authority: evidenceAuthority,
        kernel_authority: kernelAuthority,
        persist_event: async (event) => {
          if (owner === undefined) throw new Error('journal persistence owner is unavailable');
          if (owner.#poisoned !== null) {
            throw new Error(`execution journal is poisoned: ${owner.#poisoned.message}`);
          }
          try {
            const bytes = Buffer.from(`${canonicalJournalJson(event)}\n`, 'utf8');
            await writeAll(file!, bytes, appendOffset);
            await file!.datasync();
            appendOffset += bytes.byteLength;
          } catch (error) {
            owner.#poisoned = asError(error);
            throw error;
          }
        },
      });
      owner = new JsonlExecutionJournal({
        directory: canonicalDirectory,
        io,
        file,
        lock,
        journal,
        snapshotCursor,
        observationAuthority,
        evidenceAuthority,
        kernelAuthority,
      });
      return owner;
    } catch (error) {
      await file?.close().catch(() => undefined);
      await lock.release().catch(() => undefined);
      throw error;
    }
  }

  get events(): readonly ExecutionEventEnvelopeV1[] {
    this.assertAuthoritative();
    return this.#journal.events;
  }

  get state(): ExecutionState {
    this.assertAuthoritative();
    return this.#journal.state;
  }

  get snapshotCursor(): number {
    this.assertAuthoritative();
    return this.#snapshotCursor;
  }

  admit(admission: ObjectiveAdmissionV1): Promise<ObjectiveAdmissionReceipt> {
    let admissionSnapshot: ObjectiveAdmissionV1;
    try {
      this.assertAuthoritative();
      admissionSnapshot = immutableClone(admission);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.enqueue(() => this.#journal.admit(admissionSnapshot));
  }

  append(event: UnhashedExecutionEventEnvelopeV1): Promise<ExecutionEventEnvelopeV1> {
    let eventSnapshot: UnhashedExecutionEventEnvelopeV1;
    try {
      this.assertAuthoritative();
      eventSnapshot = immutableClone(event);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.enqueue(() => this.#journal.appendEvent(eventSnapshot));
  }

  append_authoritative(
    authority: ObservationAppendAuthority,
    event: UnhashedExecutionEventEnvelopeV1,
  ): Promise<ExecutionEventEnvelopeV1> {
    let eventSnapshot: UnhashedExecutionEventEnvelopeV1;
    try {
      this.assertAuthoritative();
      if (authority !== this.#observationAuthority) {
        throw new Error('invalid observation authoritative append capability');
      }
      eventSnapshot = immutableClone(event);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.enqueue(() => this.#journal.appendAuthoritativeEvent(
      this.#observationAuthority,
      eventSnapshot,
    ));
  }

  commitAuthoritativeEvidenceEvent(
    verifier: EvidenceVerifierHandle,
    draft: AuthoritativeEvidenceEventDraftV1,
  ): Promise<ExecutionEventEnvelopeV1> {
    let snapshot: AuthoritativeEvidenceEventDraftV1;
    try {
      this.assertAuthoritative();
      if (!evidenceVerifierMatchesAuthority(verifier, this.#evidenceAuthority)) {
        throw new Error('verifier handle does not belong to this Journal evidence authority');
      }
      snapshot = immutableClone(draft);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.enqueue(() => this.#journal.commitAuthoritativeEvidenceEvent(
      verifier,
      snapshot,
    ));
  }

  commitKernelEvent(
    handle: KernelScopedHandle,
    expectedScope: KernelHandleKind,
    draft: KernelEventDraftV1,
  ): Promise<ExecutionEventEnvelopeV1> {
    let snapshot: KernelEventDraftV1;
    try {
      this.assertAuthoritative();
      if (!kernelHandleMatchesAuthority(handle, this.#kernelAuthority, expectedScope)) {
        throw new Error(`Kernel ${expectedScope} handle does not belong to this Journal authority`);
      }
      snapshot = immutableClone(draft);
    } catch (error) { return Promise.reject(error); }
    return this.enqueue(() => this.#journal.commitKernelEvent(handle, expectedScope, snapshot));
  }

  commitKernelTerminal(
    handle: KernelScopedHandle,
    input: KernelTerminalCommitV1,
  ): Promise<readonly ExecutionEventEnvelopeV1[]> {
    let snapshot: KernelTerminalCommitV1;
    try {
      this.assertAuthoritative();
      if (!kernelHandleMatchesAuthority(handle, this.#kernelAuthority, 'terminal')) {
        throw new Error('Kernel terminal handle does not belong to this Journal authority');
      }
      snapshot = immutableClone(input);
    } catch (error) { return Promise.reject(error); }
    return this.enqueue(() => this.#journal.commitKernelTerminal(handle, snapshot));
  }

  commitTurnFinished(
    handle: KernelTurnFinishHandle,
    input: Parameters<ExecutionJournal['commitTurnFinished']>[1],
  ): Promise<ExecutionEventEnvelopeV1> {
    let snapshot: typeof input;
    try {
      this.assertAuthoritative();
      if (!kernelHandleMatchesAuthority(handle, this.#kernelAuthority, 'turn')) {
        throw new Error('turn handle does not belong to this Journal Kernel authority');
      }
      assertExactDataObject(input, ['event_id', 'objective_id', 'run_id', 'turn_id'], 'turn finish input');
      snapshot = immutableClone(input);
    } catch (error) { return Promise.reject(error); }
    return this.enqueue(() => this.#journal.commitTurnFinished(handle, snapshot));
  }

  commitTurnProgressFinished(
    handle: KernelProgressFinalizerHandle,
    input: Parameters<ExecutionJournal['commitTurnProgressFinished']>[1],
  ): Promise<ExecutionEventEnvelopeV1> {
    let snapshot: typeof input;
    try {
      this.assertAuthoritative();
      if (!kernelHandleMatchesAuthority(handle, this.#kernelAuthority, 'progress')) {
        throw new Error('progress finalizer handle does not belong to this Journal Kernel authority');
      }
      assertExactDataObject(input, ['event_id', 'objective_id', 'run_id', 'turn_id'], 'turn progress input');
      snapshot = immutableClone(input);
    } catch (error) { return Promise.reject(error); }
    return this.enqueue(() => this.#journal.commitTurnProgressFinished(handle, snapshot));
  }

  projectCompletionBlockers(
    handle: KernelBlockerProjectionHandle,
    input: Parameters<ExecutionJournal['projectCompletionBlockers']>[1],
  ): Promise<ExecutionEventEnvelopeV1> {
    let snapshot: typeof input;
    try {
      this.assertAuthoritative();
      if (!kernelHandleMatchesAuthority(handle, this.#kernelAuthority, 'blocker')) {
        throw new Error('blocker handle does not belong to this Journal Kernel authority');
      }
      assertExactDataObject(input, [
        'event_id', 'objective_id', 'pending_ids', 'uncertain_ids', 'approval_required_ids',
      ], 'blocker projection input');
      for (const field of ['pending_ids', 'uncertain_ids', 'approval_required_ids'] as const) {
        assertExactDenseArray(input[field], `blocker projection input.${field}`);
      }
      snapshot = immutableClone(input);
    } catch (error) { return Promise.reject(error); }
    return this.enqueue(() => this.#journal.projectCompletionBlockers(handle, snapshot));
  }

  writeSnapshot(): Promise<void> {
    try {
      this.assertAuthoritative();
    } catch (error) {
      return Promise.reject(error);
    }
    return this.enqueue(() => this.writeSnapshotSerialized());
  }

  private async writeSnapshotSerialized(): Promise<void> {
    const state = immutableClone(this.#journal.state);
    const authority = {
      format_version: { major: 1, minor: 0 } as const,
      journal_id: state.journal_id,
      cursor: state.seq,
      cursor_hash: state.hash,
      state,
    };
    const snapshot: SnapshotRecord = {
      ...authority,
      journal_id: authority.journal_id!,
      snapshot_hash: sha256(Buffer.from(canonicalJournalJson(authority), 'utf8')),
    };
    const file = await this.#io.openFile(this.#snapshotTempPath, 'w');
    try {
      await writeAll(file, Buffer.from(canonicalJournalJson(snapshot), 'utf8'));
      await file.sync();
    } finally {
      await file.close();
    }
    await this.#io.rename(this.#snapshotTempPath, this.#snapshotPath);
    await this.#io.syncDirectory(this.#directory);
    this.#snapshotCursor = state.seq;
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closed = true;
    this.#closePromise = this.closeAfterOperations();
    return this.#closePromise;
  }

  private async closeAfterOperations(): Promise<void> {
    await this.#operationQueue;
    let closeError: unknown;
    try {
      await this.#file.close();
    } catch (error) {
      closeError = error;
    }
    try {
      await this.#lock.release();
    } catch (error) {
      closeError ??= error;
    }
    if (closeError !== undefined) throw closeError;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private assertAuthoritative(): void {
    if (this.#closed) throw new Error('execution journal is closed');
    if (this.#poisoned !== null) {
      throw new Error(`execution journal is poisoned: ${this.#poisoned.message}`);
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#operationQueue.then(() => {
      if (this.#poisoned !== null) {
        throw new Error(`execution journal is poisoned: ${this.#poisoned.message}`);
      }
      return operation();
    });
    this.#operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonical JSON does not support non-finite numbers');
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value !== 'object') throw new Error(`canonical JSON does not support ${typeof value}`);
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map((key) => {
    if (record[key] === undefined) throw new Error(`canonical JSON key ${key} is undefined`);
    return [key, canonicalize(record[key])];
  }));
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be non-empty`);
  }
}

function assertExactDataObject(
  value: unknown,
  keys: readonly string[],
  field: string,
): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length > 0
      || Object.getOwnPropertyNames(value).length !== Object.keys(value).length
      || Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new Error(`${field} must be an exact plain object`);
  }
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable || !('value' in descriptor) || descriptor.value === undefined) {
      throw new Error(`${field}.${key} must be an enumerable data property`);
    }
  }
}

function assertExactDenseArray(value: unknown, field: string): asserts value is readonly unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
      || Object.getOwnPropertySymbols(value).length > 0 || Object.keys(value).length !== value.length) {
    throw new Error(`${field} must be an exact dense array`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = descriptors[String(index)];
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)
        || descriptor.value === undefined) {
      throw new Error(`${field}[${index}] must be an enumerable data property`);
    }
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (key !== 'length' && !/^(0|[1-9]\d*)$/.test(key)) {
      throw new Error(`${field} has unknown array key ${key}`);
    }
  }
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

async function writeAll(
  file: JournalFile,
  bytes: Uint8Array,
  position: number | null = null,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await file.write(
      bytes,
      offset,
      bytes.byteLength - offset,
      position === null ? null : position + offset,
    );
    if (!Number.isSafeInteger(bytesWritten) || bytesWritten < 0 || bytesWritten > bytes.byteLength - offset) {
      throw new Error('journal write returned an invalid byte count');
    }
    if (bytesWritten === 0) throw new Error('journal write made zero progress');
    offset += bytesWritten;
  }
}

function finalCompleteLineLength(raw: Buffer): number {
  if (raw.length === 0 || raw[raw.length - 1] === 0x0a) return raw.length;
  const newline = raw.lastIndexOf(0x0a);
  return newline < 0 ? 0 : newline + 1;
}

function parseAndVerifyJournal(
  bytes: Buffer,
  expectedJournalId: string,
): readonly ExecutionEventEnvelopeV1[] {
  if (bytes.length === 0) return Object.freeze([]);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const lines = decoder.decode(bytes).slice(0, -1).split('\n');
  const events: ExecutionEventEnvelopeV1[] = [];
  let previousHash: string | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    if (lines[index]!.trim().length === 0) throw new Error(`journal line ${lineNumber} is empty`);
    let raw: unknown;
    try {
      raw = JSON.parse(lines[index]!);
    } catch (error) {
      throw new Error(`journal line ${lineNumber} is corrupt`, { cause: error });
    }
    const record = exactRecord(raw, JOURNAL_RECORD_KEYS, `journal line ${lineNumber}`);
    if (lines[index] !== canonicalJournalJson(record)) {
      throw new Error(`journal line ${lineNumber} is not canonical JSON`);
    }
    assertNonEmpty(record.hash, `journal line ${lineNumber} hash`);
    if (record.previous_hash !== previousHash) {
      throw new Error(`journal line ${lineNumber} previous hash mismatch`);
    }
    if (record.journal_id !== expectedJournalId) {
      throw new Error(`journal line ${lineNumber} has an incompatible journal ID`);
    }
    const actualHash = hashJournalRecord(record);
    if (record.hash !== actualHash) throw new Error(`journal line ${lineNumber} hash mismatch`);

    // Hash and chain authority are established before this compatibility boundary.
    const upcasted = upcastExecutionEventEnvelopeAfterHashVerification(record);
    const event = upcasted as unknown as ExecutionEventEnvelopeV1;
    events.push(event);
    previousHash = record.hash;
  }
  return Object.freeze(events);
}

function exactRecord<const Keys extends readonly string[]>(
  value: unknown,
  keys: Keys,
  field: string,
): Record<Keys[number], unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${field} must be an object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) throw new Error(`${field} has unknown key ${key}`);
  }
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      throw new Error(`${field} is missing key ${key}`);
    }
  }
  return record as Record<Keys[number], unknown>;
}

async function validatedSnapshotCursor(
  io: JournalIo,
  path: string,
  journalId: string,
  events: readonly ExecutionEventEnvelopeV1[],
): Promise<number> {
  let bytes: Buffer;
  try {
    bytes = await io.readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed = JSON.parse(decoded);
    const snapshot = exactRecord(parsed, SNAPSHOT_KEYS, 'snapshot');
    if (decoded !== canonicalJournalJson(snapshot)) throw new Error('snapshot is not canonical JSON');
    const version = exactRecord(snapshot.format_version, ['major', 'minor'] as const, 'snapshot format');
    if (version.major !== 1 || version.minor !== 0) throw new Error('snapshot format mismatch');
    if (snapshot.journal_id !== journalId) throw new Error('snapshot journal ID mismatch');
    if (!Number.isSafeInteger(snapshot.cursor) || (snapshot.cursor as number) < 0) {
      throw new Error('snapshot cursor is invalid');
    }
    const cursor = snapshot.cursor as number;
    const expectedHash = cursor === 0 ? null : events[cursor - 1]?.hash;
    if (cursor > events.length || snapshot.cursor_hash !== expectedHash) {
      throw new Error('snapshot cursor hash mismatch');
    }
    const authority = {
      format_version: snapshot.format_version,
      journal_id: snapshot.journal_id,
      cursor: snapshot.cursor,
      cursor_hash: snapshot.cursor_hash,
      state: snapshot.state,
    };
    if (snapshot.snapshot_hash !== sha256(Buffer.from(canonicalJournalJson(authority), 'utf8'))) {
      throw new Error('snapshot hash mismatch');
    }
    const state = snapshot.state as ExecutionState;
    if (state === null || typeof state !== 'object'
        || state.journal_id !== journalId || state.seq !== cursor || state.hash !== expectedHash) {
      throw new Error('snapshot state cursor mismatch');
    }
    let expectedState = createExecutionState();
    for (const event of events.slice(0, cursor)) {
      expectedState = reduceExecutionEvent(expectedState, event);
    }
    if (canonicalJournalJson(state) !== canonicalJournalJson(expectedState)) {
      throw new Error('snapshot state does not equal reducer state at cursor');
    }
    return cursor;
  } catch {
    return 0;
  }
}

async function acquireWriterLock(directory: string): Promise<WriterLock> {
  const { DatabaseSync } = nodeRequire('node:sqlite') as typeof import('node:sqlite');
  const database = new DatabaseSync(join(directory, '.writer-lock.sqlite'), { timeout: 0 });
  try {
    database.exec(`
      PRAGMA journal_mode=DELETE;
      PRAGMA busy_timeout=0;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS writer_lock_sentinel (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        owner_pid INTEGER NOT NULL
      );
      INSERT OR REPLACE INTO writer_lock_sentinel (singleton, owner_pid) VALUES (1, ${process.pid});
    `);
  } catch (error) {
    database.close();
    if ((error as Error).message.includes('database is locked')) {
      throw new Error('execution journal already has a live writer', { cause: error });
    }
    throw error;
  }

  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      try {
        database.exec('ROLLBACK;');
      } finally {
        database.close();
      }
    },
  };
}
