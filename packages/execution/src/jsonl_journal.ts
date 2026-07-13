import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  link,
  mkdir,
  open as openNodeFile,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';

import type {
  ObjectiveAdmissionReceipt,
  ObjectiveAdmissionV1,
} from '@block-agent/core/runtime/execution_contract.js';

import { ExecutionJournal } from './journal.js';
import type { ExecutionIdKind } from './journal.js';
import {
  EXECUTION_FORMAT_VERSION,
  createExecutionState,
  immutableClone,
  reduceExecutionEvent,
  upcastExecutionEventEnvelopeAfterHashVerification,
} from './model.js';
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
  readFile(path: string): Promise<Buffer>;
  openFile(path: string, flags: string): Promise<JournalFile>;
  rename(from: string, to: string): Promise<void>;
  syncDirectory(path: string): Promise<void>;
}

export interface JsonlExecutionJournalOptions {
  journal_id: string;
  create_id?: (kind: ExecutionIdKind) => string;
  io?: JournalIo;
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

export function createNodeJournalIo(): JournalIo {
  return {
    mkdir: async (path) => { await mkdir(path, { recursive: true }); },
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
      const handle = await openNodeFile(path, fsConstants.O_RDONLY);
      try {
        try {
          await handle.sync();
        } catch (error) {
          if (!isUnsupportedWindowsDirectorySync(error)) throw error;
        }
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
  }

  static async open(
    directoryInput: string,
    options: JsonlExecutionJournalOptions,
  ): Promise<JsonlExecutionJournal> {
    assertNonEmpty(options?.journal_id, 'journal_id');
    const io = options.io ?? createNodeJournalIo();
    const directory = resolve(directoryInput);
    await io.mkdir(directory);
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
      const raw = await io.readFile(journalPath);
      const completeLength = finalCompleteLineLength(raw);
      if (completeLength !== raw.length) await file.truncate(completeLength);
      const events = parseAndVerifyJournal(raw.subarray(0, completeLength), options.journal_id);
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
  let replayState = createExecutionState();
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
    replayState = reduceExecutionEvent(replayState, event);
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
    return 0;
  }
  try {
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const snapshot = exactRecord(parsed, SNAPSHOT_KEYS, 'snapshot');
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
    return cursor;
  } catch {
    return 0;
  }
}

async function acquireWriterLock(directory: string): Promise<WriterLock> {
  const token = randomUUID();
  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\blockagent-execution-${token}`
    : join(tmpdir(), `blockagent-execution-${token}.sock`);
  const server = createServer((socket) => socket.destroy());
  await listen(server, endpoint);
  const candidate = join(directory, `.writer.${token}.candidate`);
  const lockPath = join(directory, '.writer.lock');
  const metadata = JSON.stringify({ token, endpoint });
  await writeFile(candidate, metadata, { flag: 'wx' });
  try {
    for (;;) {
      try {
        await link(candidate, lockPath);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const current = await readLockMetadata(lockPath);
        if (current === null || await endpointIsLive(current.endpoint)) {
          throw new Error('execution journal already has a live writer');
        }
        const quarantine = join(directory, `.writer.stale.${randomUUID()}`);
        try {
          await rename(lockPath, quarantine);
          await unlink(quarantine).catch(() => undefined);
        } catch (renameError) {
          const code = (renameError as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'EEXIST') throw renameError;
        }
      }
    }
    await unlink(candidate).catch(() => undefined);
  } catch (error) {
    await unlink(candidate).catch(() => undefined);
    await closeServer(server, endpoint);
    throw error;
  }

  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      try {
        const current = await readLockMetadata(lockPath);
        if (current?.token === token) await unlink(lockPath);
      } finally {
        await closeServer(server, endpoint);
      }
    },
  };
}

async function readLockMetadata(path: string): Promise<{ token: string; endpoint: string } | null> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    if (typeof value.token === 'string' && typeof value.endpoint === 'string') {
      return { token: value.token, endpoint: value.endpoint };
    }
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return null;
  }
}

async function endpointIsLive(endpoint: string): Promise<boolean> {
  return new Promise((resolveLive) => {
    const socket = createConnection(endpoint);
    socket.once('connect', () => { socket.destroy(); resolveLive(true); });
    socket.once('error', () => { socket.destroy(); resolveLive(false); });
  });
}

async function listen(server: ReturnType<typeof createServer>, endpoint: string): Promise<void> {
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => {
      server.off('error', reject);
      resolveListen();
    });
  });
}

async function closeServer(
  server: ReturnType<typeof createServer>,
  endpoint: string,
): Promise<void> {
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  if (process.platform !== 'win32') await rm(endpoint, { force: true }).catch(() => undefined);
}

function isUnsupportedWindowsDirectorySync(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return process.platform === 'win32' && (code === 'EPERM' || code === 'EINVAL');
}
