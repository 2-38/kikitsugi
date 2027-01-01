import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AudioClipEmbeddingInfo,
  BudgetBreakdownItem,
  BudgetStatus,
  JobKind,
  JobRecord,
  JobStatus,
  PlaudSyncedItem,
  PlaudSyncStage,
  PlaudSyncStatusResponse,
  ProcessingMode,
  RecordingBackupRecord,
  RecordingDetail,
  RecordingInsights,
  RecordingRecord,
  RecordingSegmentRecord,
  RecordingSource,
  RecordingStatus,
  SearchChunkInput,
  SearchHit,
  TimelineInterval,
  TranscriptUtterance,
  UsageLogInput,
  UsageLogRecord,
  UsageModality,
} from '../types.ts';
import { SCHEMA_SQL } from './schema.ts';

/**
 * Produces CJK-aware bigram + ASCII word tokens so SQLite FTS5 matches Japanese
 * words (2+ chars), 1-char CJK tokens, and alphanumeric words accurately with BM25.
 */
export function tokenizeForFts(text: string): string {
  if (!text) return '';
  const tokens: string[] = [];
  const runs =
    text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+|[A-Za-z0-9_]+/gu) ?? [];
  for (const run of runs) {
    if (/^[A-Za-z0-9_]+$/.test(run)) {
      tokens.push(run.toLowerCase());
    } else {
      const chars = [...run];
      if (chars.length === 1) {
        tokens.push(chars[0]);
      } else {
        for (let i = 0; i < chars.length - 1; i++) {
          tokens.push(chars[i] + chars[i + 1]);
        }
      }
    }
  }
  return tokens.join(' ');
}

export function buildFtsMatchQuery(query: string, operator: 'AND' | 'OR' = 'AND'): string | null {
  const tokenized = tokenizeForFts(query);
  if (!tokenized) return null;
  const parts = Array.from(new Set(tokenized.split(/\s+/).filter(Boolean)));
  if (parts.length === 0) return null;
  return parts.map((p) => `"${p.replace(/"/g, '""')}"`).join(` ${operator} `);
}

export function normalizeVector(values: number[] | Float32Array): Float32Array {
  const arr = values instanceof Float32Array ? new Float32Array(values) : Float32Array.from(values);
  let sumSq = 0;
  for (let i = 0; i < arr.length; i++) {
    sumSq += arr[i] * arr[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 1e-12) {
    for (let i = 0; i < arr.length; i++) {
      arr[i] /= norm;
    }
  }
  return arr;
}

export function encodeVector(values: number[] | Float32Array): Uint8Array {
  const norm = normalizeVector(values);
  return new Uint8Array(norm.buffer, norm.byteOffset, norm.byteLength);
}

export function decodeVector(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

export function makeId(prefix: string): string {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(5).toString('hex');
  return `${prefix}_${ts}_${rand}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export interface CreateRecordingInput {
  id?: string;
  title: string;
  source: RecordingSource;
  externalId?: string | null;
  sha256?: string | null;
  originalFilename?: string | null;
  originalPath?: string | null;
  originalPaths?: string[];
  playbackPath?: string | null;
  mimeType?: string | null;
  durationMs?: number;
  trimmedDurationMs?: number;
  silenceRemovedMs?: number;
  recordedAt?: string;
  status?: RecordingStatus;
  processingMode?: ProcessingMode;
  model?: string;
  summary?: string | null;
  insights?: RecordingInsights | null;
  metadata?: Record<string, unknown>;
}

export interface ListRecordingsFilter {
  status?: RecordingStatus;
  source?: RecordingSource;
  from?: string;
  to?: string;
  query?: string;
  limit?: number;
  offset?: number;
}

export interface CreateJobInput {
  id?: string;
  recordingId: string;
  kind: JobKind;
  mode: ProcessingMode;
  model: string;
  status?: JobStatus;
  remoteJobName?: string | null;
  remoteState?: string | null;
  remoteFileNames?: string[];
  payload?: Record<string, unknown>;
  maxAttempts?: number;
}

export interface SearchOptions {
  query: string;
  queryVector?: number[] | Float32Array | null;
  mode?: 'hybrid' | 'fts' | 'vector';
  limit?: number;
  recordingId?: string;
  includeAudioEmbeddings?: boolean;
}

function buildSnippet(text: string, query: string, maxLen = 180): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const terms = query
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 1);
  let idx = -1;
  const lower = clean.toLowerCase();
  for (const term of terms) {
    const found = lower.indexOf(term.toLowerCase());
    if (found !== -1) {
      idx = found;
      break;
    }
  }
  if (idx === -1) {
    return clean.slice(0, maxLen) + '…';
  }
  const start = Math.max(0, idx - Math.floor(maxLen / 3));
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

/**
 * Splits transcript utterances into search chunks (~500 chars / <= 90s windows)
 * while keeping exact startMs and endMs pointing to the original audio timeline.
 */
export function buildSearchChunksForRecording(
  recordingId: string,
  title: string,
  utterances: TranscriptUtterance[],
  insights: RecordingInsights | null,
  speakers: Record<string, string> = {},
): SearchChunkInput[] {
  const chunks: SearchChunkInput[] = [];
  let idx = 0;

  if (insights?.summary || title) {
    const parts: string[] = [];
    if (title) parts.push(`タイトル: ${title}`);
    if (insights?.summary) parts.push(`要約: ${insights.summary}`);
    if (insights?.decisions?.length) parts.push(`決定事項: ${insights.decisions.join(' / ')}`);
    if (insights?.actionItems?.length) {
      parts.push(
        `アクション: ${insights.actionItems.map((a) => [a.task, a.owner, a.dueHint].filter(Boolean).join(' ')).join(' / ')}`,
      );
    }
    if (insights?.scheduleCandidates?.length) {
      parts.push(
        `予定候補: ${insights.scheduleCandidates.map((s) => `${s.title} (${s.datetimeHint})`).join(' / ')}`,
      );
    }
    if (insights?.atmosphereTone) parts.push(`雰囲気・トーン: ${insights.atmosphereTone}`);
    if (insights?.inferredSetting?.description) {
      parts.push(
        `推定場所・状況: ${insights.inferredSetting.description} ${insights.inferredSetting.cues.join(' ')}`,
      );
    }
    if (insights?.topics?.length) parts.push(`トピック: ${insights.topics.join(' ')}`);

    const summaryText = parts.join('\n').trim();
    if (summaryText) {
      chunks.push({
        recordingId,
        chunkType: 'summary',
        chunkIndex: idx++,
        startMs: 0,
        endMs: utterances[utterances.length - 1]?.endMs ?? 0,
        text: summaryText,
      });
    }
  }

  if (insights?.existingNote && insights.existingNote.trim()) {
    chunks.push({
      recordingId,
      chunkType: 'note',
      chunkIndex: idx++,
      startMs: 0,
      endMs: 0,
      text: insights.existingNote.trim(),
    });
  }

  // Group utterances into coherent ~500-char / <= 90s chunks, splitting at long silence pauses (>= 2.5s)
  const MAX_CHARS = 550;
  const MAX_SPAN_MS = 90_000;
  const PAUSE_SPLIT_MS = 2_500;

  let buf: TranscriptUtterance[] = [];
  let bufChars = 0;

  const flush = () => {
    if (buf.length === 0) return;
    const startMs = buf[0].startMs;
    const endMs = buf[buf.length - 1].endMs;
    const text = buf
      .map((u) => {
        const name = speakers[u.speakerKey] ?? u.speakerLabel ?? u.speakerKey;
        return name ? `${name}: ${u.text}` : u.text;
      })
      .join('\n');
    chunks.push({
      recordingId,
      chunkType: 'transcript',
      chunkIndex: idx++,
      startMs,
      endMs,
      speakerKey: buf.length === 1 ? buf[0].speakerKey : null,
      text,
    });
    buf = [];
    bufChars = 0;
  };

  for (const u of utterances) {
    const cleanText = u.text.trim();
    if (!cleanText) continue;
    const prev = buf[buf.length - 1];
    const gapMs = prev ? u.startMs - prev.endMs : 0;
    const spanIfAdded = buf.length > 0 ? u.endMs - buf[0].startMs : 0;
    if (
      buf.length > 0 &&
      (bufChars + cleanText.length > MAX_CHARS ||
        spanIfAdded > MAX_SPAN_MS ||
        gapMs >= PAUSE_SPLIT_MS)
    ) {
      flush();
    }
    buf.push(u);
    bufChars += cleanText.length + 12;
  }
  flush();

  return chunks;
}

export class KikitsugiDb {
  readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string, { readOnly = false } = {}) {
    this.dbPath = dbPath;
    if (!readOnly && dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath, { readOnly });
    if (!readOnly) this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private mapRecordingRow(row: Record<string, unknown>): RecordingRecord {
    return {
      id: String(row.id),
      title: String(row.title),
      source: String(row.source) as RecordingSource,
      externalId: row.external_id ? String(row.external_id) : null,
      sha256: row.sha256 ? String(row.sha256) : null,
      originalFilename: row.original_filename ? String(row.original_filename) : null,
      originalPath: row.original_path ? String(row.original_path) : null,
      originalPaths: JSON.parse(String(row.original_paths_json || '[]')) as string[],
      playbackPath: row.playback_path ? String(row.playback_path) : null,
      mimeType: row.mime_type ? String(row.mime_type) : null,
      durationMs: Number(row.duration_ms ?? 0),
      trimmedDurationMs: Number(row.trimmed_duration_ms ?? 0),
      silenceRemovedMs: Number(row.silence_removed_ms ?? 0),
      recordedAt: String(row.recorded_at),
      status: String(row.status) as RecordingStatus,
      processingMode: String(row.processing_mode) as ProcessingMode,
      model: String(row.model),
      errorMessage: row.error_message ? String(row.error_message) : null,
      summary: row.summary ? String(row.summary) : null,
      insights: row.insights_json
        ? (JSON.parse(String(row.insights_json)) as RecordingInsights)
        : null,
      metadata: JSON.parse(String(row.metadata_json || '{}')) as Record<string, unknown>,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapSegmentRow(row: Record<string, unknown>): RecordingSegmentRecord {
    return {
      id: Number(row.id),
      recordingId: String(row.recording_id),
      segmentIndex: Number(row.segment_index),
      filePath: String(row.file_path),
      mimeType: String(row.mime_type),
      durationTrimmedMs: Number(row.duration_trimmed_ms),
      originalStartMs: Number(row.original_start_ms),
      originalEndMs: Number(row.original_end_ms),
      timelineMap: JSON.parse(String(row.timeline_map_json)) as TimelineInterval[],
      remoteFileName: row.remote_file_name ? String(row.remote_file_name) : null,
      remoteFileUri: row.remote_file_uri ? String(row.remote_file_uri) : null,
      createdAt: String(row.created_at),
    };
  }

  private mapJobRow(row: Record<string, unknown>): JobRecord {
    return {
      id: String(row.id),
      recordingId: String(row.recording_id),
      kind: String(row.kind) as JobKind,
      mode: String(row.mode) as ProcessingMode,
      model: String(row.model),
      status: String(row.status) as JobStatus,
      remoteJobName: row.remote_job_name ? String(row.remote_job_name) : null,
      remoteState: row.remote_state ? String(row.remote_state) : null,
      remoteFileNames: JSON.parse(String(row.remote_file_names_json || '[]')) as string[],
      payload: JSON.parse(String(row.payload_json || '{}')) as Record<string, unknown>,
      resultMeta: JSON.parse(String(row.result_meta_json || '{}')) as Record<string, unknown>,
      errorMessage: row.error_message ? String(row.error_message) : null,
      attemptCount: Number(row.attempt_count ?? 0),
      maxAttempts: Number(row.max_attempts ?? 3),
      nextRetryAt: row.next_retry_at ? String(row.next_retry_at) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      completedAt: row.completed_at ? String(row.completed_at) : null,
    };
  }

  createRecording(input: CreateRecordingInput): RecordingRecord {
    const id = input.id ?? makeId('rec');
    const now = nowIso();
    const originalPaths =
      input.originalPaths ?? (input.originalPath ? [input.originalPath] : []);

    this.db
      .prepare(
        `INSERT INTO recordings (
          id, title, source, external_id, sha256, original_filename, original_path,
          original_paths_json, playback_path, mime_type, duration_ms, trimmed_duration_ms,
          silence_removed_ms, recorded_at, status, processing_mode, model,
          error_message, summary, insights_json, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title,
        input.source,
        input.externalId ?? null,
        input.sha256 ?? null,
        input.originalFilename ?? null,
        input.originalPath ?? null,
        JSON.stringify(originalPaths),
        input.playbackPath ?? null,
        input.mimeType ?? null,
        Math.round(input.durationMs ?? 0),
        Math.round(input.trimmedDurationMs ?? 0),
        Math.round(input.silenceRemovedMs ?? 0),
        input.recordedAt ?? now,
        input.status ?? 'queued',
        input.processingMode ?? 'batch',
        input.model ?? 'gemini-4-neon',
        null,
        input.summary ?? null,
        input.insights ? JSON.stringify(input.insights) : null,
        JSON.stringify(input.metadata ?? {}),
        now,
        now,
      );

    return this.getRecordingById(id)!;
  }

  updateRecording(
    id: string,
    patch: Partial<{
      title: string;
      sha256: string | null;
      originalFilename: string | null;
      originalPath: string | null;
      originalPaths: string[];
      playbackPath: string | null;
      mimeType: string | null;
      durationMs: number;
      trimmedDurationMs: number;
      silenceRemovedMs: number;
      recordedAt: string;
      status: RecordingStatus;
      processingMode: ProcessingMode;
      model: string;
      errorMessage: string | null;
      summary: string | null;
      insights: RecordingInsights | null;
      metadata: Record<string, unknown>;
    }>,
  ): RecordingRecord | null {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];

    const add = (col: string, val: string | number | null) => {
      sets.push(`${col} = ?`);
      params.push(val);
    };

    if (patch.title !== undefined) add('title', patch.title);
    if (patch.sha256 !== undefined) add('sha256', patch.sha256);
    if (patch.originalFilename !== undefined) add('original_filename', patch.originalFilename);
    if (patch.originalPath !== undefined) add('original_path', patch.originalPath);
    if (patch.originalPaths !== undefined)
      add('original_paths_json', JSON.stringify(patch.originalPaths));
    if (patch.playbackPath !== undefined) add('playback_path', patch.playbackPath);
    if (patch.mimeType !== undefined) add('mime_type', patch.mimeType);
    if (patch.durationMs !== undefined) add('duration_ms', Math.round(patch.durationMs));
    if (patch.trimmedDurationMs !== undefined)
      add('trimmed_duration_ms', Math.round(patch.trimmedDurationMs));
    if (patch.silenceRemovedMs !== undefined)
      add('silence_removed_ms', Math.round(patch.silenceRemovedMs));
    if (patch.recordedAt !== undefined) add('recorded_at', patch.recordedAt);
    if (patch.status !== undefined) add('status', patch.status);
    if (patch.processingMode !== undefined) add('processing_mode', patch.processingMode);
    if (patch.model !== undefined) add('model', patch.model);
    if (patch.errorMessage !== undefined) add('error_message', patch.errorMessage);
    if (patch.summary !== undefined) add('summary', patch.summary);
    if (patch.insights !== undefined)
      add('insights_json', patch.insights ? JSON.stringify(patch.insights) : null);
    if (patch.metadata !== undefined) add('metadata_json', JSON.stringify(patch.metadata));

    if (sets.length === 0) return this.getRecordingById(id);

    add('updated_at', nowIso());
    params.push(id);

    this.db.prepare(`UPDATE recordings SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.getRecordingById(id);
  }

  getRecordingById(id: string): RecordingRecord | null {
    const row = this.db.prepare('SELECT * FROM recordings WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRecordingRow(row) : null;
  }

  getRecordingBySha256(sha256: string): RecordingRecord | null {
    const row = this.db
      .prepare('SELECT * FROM recordings WHERE sha256 = ? LIMIT 1')
      .get(sha256) as Record<string, unknown> | undefined;
    return row ? this.mapRecordingRow(row) : null;
  }

  getRecordingByExternalId(
    source: RecordingSource,
    externalId: string,
  ): RecordingRecord | null {
    const row = this.db
      .prepare('SELECT * FROM recordings WHERE source = ? AND external_id = ? LIMIT 1')
      .get(source, externalId) as Record<string, unknown> | undefined;
    return row ? this.mapRecordingRow(row) : null;
  }

  listRecordings(filter: ListRecordingsFilter = {}): RecordingRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.source) {
      clauses.push('source = ?');
      params.push(filter.source);
    }
    if (filter.from) {
      clauses.push('recorded_at >= ?');
      params.push(filter.from);
    }
    if (filter.to) {
      clauses.push('recorded_at <= ?');
      params.push(filter.to);
    }
    if (filter.query && filter.query.trim()) {
      clauses.push('(title LIKE ? OR COALESCE(summary, \'\') LIKE ?)');
      const pat = `%${filter.query.trim()}%`;
      params.push(pat, pat);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    const offset = Math.max(0, filter.offset ?? 0);

    const rows = this.db
      .prepare(`SELECT * FROM recordings ${where} ORDER BY recorded_at DESC, created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapRecordingRow(r));
  }

  countRecordings(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM recordings').get() as { cnt: number };
    return Number(row.cnt);
  }

  deleteRecording(id: string): boolean {
    const res = this.db.prepare('DELETE FROM recordings WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  replaceSegments(
    recordingId: string,
    segments: Array<{
      segmentIndex: number;
      filePath: string;
      mimeType: string;
      durationTrimmedMs: number;
      originalStartMs: number;
      originalEndMs: number;
      timelineMap: TimelineInterval[];
    }>,
  ): RecordingSegmentRecord[] {
    const now = nowIso();
    this.transaction(() => {
      this.db.prepare('DELETE FROM recording_segments WHERE recording_id = ?').run(recordingId);
      const stmt = this.db.prepare(
        `INSERT INTO recording_segments (
          recording_id, segment_index, file_path, mime_type,
          duration_trimmed_ms, original_start_ms, original_end_ms,
          timeline_map_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const seg of segments) {
        stmt.run(
          recordingId,
          seg.segmentIndex,
          seg.filePath,
          seg.mimeType,
          Math.round(seg.durationTrimmedMs),
          Math.round(seg.originalStartMs),
          Math.round(seg.originalEndMs),
          JSON.stringify(seg.timelineMap),
          now,
        );
      }
    });
    return this.getSegments(recordingId);
  }

  getSegments(recordingId: string): RecordingSegmentRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM recording_segments WHERE recording_id = ? ORDER BY segment_index ASC')
      .all(recordingId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSegmentRow(r));
  }

  updateSegmentRemoteFile(
    segmentId: number,
    remoteFileName: string | null,
    remoteFileUri: string | null,
  ): void {
    this.db
      .prepare('UPDATE recording_segments SET remote_file_name = ?, remote_file_uri = ? WHERE id = ?')
      .run(remoteFileName, remoteFileUri, segmentId);
  }

  getSpeakers(recordingId: string): Record<string, string> {
    const rows = this.db
      .prepare('SELECT speaker_key, display_name FROM recording_speakers WHERE recording_id = ?')
      .all(recordingId) as Array<{ speaker_key: string; display_name: string }>;
    const map: Record<string, string> = {};
    for (const r of rows) {
      map[r.speaker_key] = r.display_name;
    }
    return map;
  }

  renameSpeaker(recordingId: string, speakerKey: string, displayName: string): Record<string, string> {
    const trimmed = displayName.trim();
    if (!trimmed) {
      this.db
        .prepare('DELETE FROM recording_speakers WHERE recording_id = ? AND speaker_key = ?')
        .run(recordingId, speakerKey);
    } else {
      this.db
        .prepare(
          `INSERT INTO recording_speakers (recording_id, speaker_key, display_name)
           VALUES (?, ?, ?)
           ON CONFLICT(recording_id, speaker_key) DO UPDATE SET display_name = excluded.display_name`,
        )
        .run(recordingId, speakerKey, trimmed);
    }
    // Re-index search chunks so renamed speaker names are searchable via FTS5 immediately
    const rec = this.getRecordingById(recordingId);
    if (rec) {
      const utterances = this.getTranscript(recordingId);
      const speakers = this.getSpeakers(recordingId);
      const newChunks = buildSearchChunksForRecording(
        recordingId,
        rec.title,
        utterances,
        rec.insights,
        speakers,
      );
      this.replaceTextSearchChunksPreservingVectorsIfUnchanged(recordingId, newChunks);
    }
    return this.getSpeakers(recordingId);
  }

  replaceTranscript(recordingId: string, utterances: TranscriptUtterance[]): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM transcript_utterances WHERE recording_id = ?').run(recordingId);
      const stmt = this.db.prepare(
        `INSERT INTO transcript_utterances (
          recording_id, segment_index, utterance_index, start_ms, end_ms, speaker_key, text
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      utterances.forEach((u, i) => {
        stmt.run(
          recordingId,
          u.segmentIndex ?? 0,
          u.utteranceIndex ?? i,
          Math.round(u.startMs),
          Math.round(u.endMs),
          u.speakerKey || '話者A',
          u.text,
        );
      });
    });
  }

  getTranscript(recordingId: string): TranscriptUtterance[] {
    const speakers = this.getSpeakers(recordingId);
    const rows = this.db
      .prepare(
        `SELECT * FROM transcript_utterances
         WHERE recording_id = ?
         ORDER BY start_ms ASC, utterance_index ASC, id ASC`,
      )
      .all(recordingId) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const speakerKey = String(r.speaker_key);
      return {
        id: Number(r.id),
        recordingId: String(r.recording_id),
        segmentIndex: Number(r.segment_index),
        utteranceIndex: Number(r.utterance_index),
        startMs: Number(r.start_ms),
        endMs: Number(r.end_ms),
        speakerKey,
        speakerLabel: speakers[speakerKey] ?? speakerKey,
        text: String(r.text),
      };
    });
  }

  replaceTextSearchChunks(
    recordingId: string,
    chunks: SearchChunkInput[],
  ): Array<{ id: number; chunk: SearchChunkInput }> {
    const now = nowIso();
    const inserted: Array<{ id: number; chunk: SearchChunkInput }> = [];
    this.transaction(() => {
      // Preserve audio_clip chunks when regenerating text chunks
      this.db
        .prepare("DELETE FROM search_chunks WHERE recording_id = ? AND chunk_type != 'audio_clip'")
        .run(recordingId);
      const stmt = this.db.prepare(
        `INSERT INTO search_chunks (
          recording_id, chunk_type, chunk_index, start_ms, end_ms,
          speaker_key, text, indexed_text, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const c of chunks) {
        const res = stmt.run(
          recordingId,
          c.chunkType,
          c.chunkIndex,
          Math.round(c.startMs),
          Math.round(c.endMs),
          c.speakerKey ?? null,
          c.text,
          tokenizeForFts(c.text),
          now,
        );
        inserted.push({ id: Number(res.lastInsertRowid), chunk: c });
      }
    });
    return inserted;
  }

  private replaceTextSearchChunksPreservingVectorsIfUnchanged(
    recordingId: string,
    chunks: SearchChunkInput[],
  ): void {
    const existing = this.db
      .prepare(
        `SELECT id, chunk_type, chunk_index FROM search_chunks
         WHERE recording_id = ? AND chunk_type != 'audio_clip'
         ORDER BY chunk_index ASC`,
      )
      .all(recordingId) as Array<{ id: number; chunk_type: string; chunk_index: number }>;

    if (existing.length === chunks.length) {
      this.transaction(() => {
        const upd = this.db.prepare(
          'UPDATE search_chunks SET text = ?, indexed_text = ? WHERE id = ?',
        );
        for (let i = 0; i < chunks.length; i++) {
          upd.run(chunks[i].text, tokenizeForFts(chunks[i].text), existing[i].id);
        }
      });
      return;
    }
    this.replaceTextSearchChunks(recordingId, chunks);
  }

  getTextSearchChunks(recordingId: string): Array<{
    id: number;
    chunkType: string;
    chunkIndex: number;
    startMs: number;
    endMs: number;
    text: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, chunk_type, chunk_index, start_ms, end_ms, text
         FROM search_chunks
         WHERE recording_id = ? AND chunk_type != 'audio_clip'
         ORDER BY chunk_index ASC`,
      )
      .all(recordingId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      chunkType: String(r.chunk_type),
      chunkIndex: Number(r.chunk_index),
      startMs: Number(r.start_ms),
      endMs: Number(r.end_ms),
      text: String(r.text),
    }));
  }

  addAudioClipEmbedding(input: {
    recordingId: string;
    startMs: number;
    endMs: number;
    label: string;
    model: string;
    vector: number[] | Float32Array;
  }): AudioClipEmbeddingInfo {
    const now = nowIso();
    const encoded = encodeVector(input.vector);
    const dims = input.vector.length;

    let chunkId = 0;
    this.transaction(() => {
      const countRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM search_chunks WHERE recording_id = ? AND chunk_type = 'audio_clip'")
        .get(input.recordingId) as { cnt: number };
      const res = this.db
        .prepare(
          `INSERT INTO search_chunks (
            recording_id, chunk_type, chunk_index, start_ms, end_ms,
            speaker_key, text, indexed_text, created_at
          ) VALUES (?, 'audio_clip', ?, ?, ?, NULL, ?, ?, ?)`,
        )
        .run(
          input.recordingId,
          Number(countRow.cnt),
          Math.round(input.startMs),
          Math.round(input.endMs),
          input.label,
          tokenizeForFts(input.label),
          now,
        );
      chunkId = Number(res.lastInsertRowid);
      this.db
        .prepare(
          `INSERT INTO embeddings (chunk_id, recording_id, modality, model, dimensions, vector, created_at)
           VALUES (?, ?, 'audio', ?, ?, ?, ?)`,
        )
        .run(chunkId, input.recordingId, input.model, dims, encoded, now);
    });

    return {
      id: chunkId,
      recordingId: input.recordingId,
      startMs: Math.round(input.startMs),
      endMs: Math.round(input.endMs),
      label: input.label,
      model: input.model,
      dimensions: dims,
      createdAt: now,
    };
  }

  getAudioClipEmbeddings(recordingId: string): AudioClipEmbeddingInfo[] {
    const rows = this.db
      .prepare(
        `SELECT sc.id, sc.recording_id, sc.start_ms, sc.end_ms, sc.text AS label,
                e.model, e.dimensions, e.created_at
         FROM search_chunks sc
         JOIN embeddings e ON e.chunk_id = sc.id AND e.modality = 'audio'
         WHERE sc.recording_id = ? AND sc.chunk_type = 'audio_clip'
         ORDER BY sc.start_ms ASC`,
      )
      .all(recordingId) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: Number(r.id),
      recordingId: String(r.recording_id),
      startMs: Number(r.start_ms),
      endMs: Number(r.end_ms),
      label: String(r.label),
      model: String(r.model),
      dimensions: Number(r.dimensions),
      createdAt: String(r.created_at),
    }));
  }

  upsertEmbeddings(
    items: Array<{
      chunkId: number;
      recordingId: string;
      modality: 'text' | 'audio';
      model: string;
      vector: number[] | Float32Array;
    }>,
  ): void {
    if (items.length === 0) return;
    const now = nowIso();
    this.transaction(() => {
      const stmt = this.db.prepare(
        `INSERT INTO embeddings (chunk_id, recording_id, modality, model, dimensions, vector, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chunk_id, modality, model) DO UPDATE SET
           dimensions = excluded.dimensions,
           vector = excluded.vector,
           created_at = excluded.created_at`,
      );
      for (const item of items) {
        stmt.run(
          item.chunkId,
          item.recordingId,
          item.modality,
          item.model,
          item.vector.length,
          encodeVector(item.vector),
          now,
        );
      }
    });
  }

  saveRecordingBackup(input: {
    recordingId: string;
    backupKind: string;
    title?: string | null;
    summary?: string | null;
    existingNote?: string | null;
    transcript?: TranscriptUtterance[];
    insights?: RecordingInsights | null;
    metadata?: Record<string, unknown>;
  }): RecordingBackupRecord {
    const now = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO recording_backups (
          recording_id, backup_kind, title, summary, existing_note,
          transcript_json, insights_json, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.recordingId,
        input.backupKind,
        input.title ?? null,
        input.summary ?? null,
        input.existingNote ?? null,
        JSON.stringify(input.transcript ?? []),
        input.insights ? JSON.stringify(input.insights) : null,
        JSON.stringify(input.metadata ?? {}),
        now,
      );

    return {
      id: Number(res.lastInsertRowid),
      recordingId: input.recordingId,
      backupKind: input.backupKind,
      title: input.title ?? null,
      summary: input.summary ?? null,
      existingNote: input.existingNote ?? null,
      transcript: input.transcript ?? [],
      insights: input.insights ?? null,
      metadata: input.metadata ?? {},
      createdAt: now,
    };
  }

  getRecordingBackups(recordingId: string, backupKind?: string): RecordingBackupRecord[] {
    const rows = (
      backupKind
        ? this.db
            .prepare(
              `SELECT * FROM recording_backups
               WHERE recording_id = ? AND backup_kind = ?
               ORDER BY created_at DESC, id DESC`,
            )
            .all(recordingId, backupKind)
        : this.db
            .prepare(
              `SELECT * FROM recording_backups
               WHERE recording_id = ?
               ORDER BY created_at DESC, id DESC`,
            )
            .all(recordingId)
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: Number(r.id),
      recordingId: String(r.recording_id),
      backupKind: String(r.backup_kind),
      title: r.title ? String(r.title) : null,
      summary: r.summary ? String(r.summary) : null,
      existingNote: r.existing_note ? String(r.existing_note) : null,
      transcript: JSON.parse(String(r.transcript_json || '[]')) as TranscriptUtterance[],
      insights: r.insights_json
        ? (JSON.parse(String(r.insights_json)) as RecordingInsights)
        : null,
      metadata: JSON.parse(String(r.metadata_json || '{}')) as Record<string, unknown>,
      createdAt: String(r.created_at),
    }));
  }

  hasRecordingBackup(recordingId: string, backupKind: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS ok FROM recording_backups WHERE recording_id = ? AND backup_kind = ? LIMIT 1')
      .get(recordingId, backupKind) as { ok?: number } | undefined;
    return Boolean(row?.ok);
  }

  /**
   * Saves a recording backup or supplements an existing incomplete backup (e.g. when a Plaud
   * item was first imported with a note only and its transcript arrived in a later index_existing pass).
   */
  upsertRecordingBackup(input: {
    recordingId: string;
    backupKind: string;
    title?: string | null;
    summary?: string | null;
    existingNote?: string | null;
    transcript?: TranscriptUtterance[];
    insights?: RecordingInsights | null;
    metadata?: Record<string, unknown>;
  }): RecordingBackupRecord {
    const existing = this.getRecordingBackups(input.recordingId, input.backupKind)[0];
    if (!existing) {
      return this.saveRecordingBackup(input);
    }

    const mergedTranscript =
      existing.transcript.length > 0 ? existing.transcript : (input.transcript ?? []);
    const mergedNote = existing.existingNote || input.existingNote || null;
    const mergedSummary = existing.summary || input.summary || null;
    const mergedTitle = existing.title || input.title || null;
    const mergedInsights = existing.insights ?? input.insights ?? null;
    const mergedMeta = { ...existing.metadata, ...(input.metadata ?? {}) };

    const needsUpdate =
      (existing.transcript.length === 0 && mergedTranscript.length > 0) ||
      (!existing.existingNote && Boolean(mergedNote)) ||
      (!existing.summary && Boolean(mergedSummary)) ||
      (!existing.insights && Boolean(mergedInsights));

    if (!needsUpdate) {
      return existing;
    }

    this.db
      .prepare(
        `UPDATE recording_backups
         SET title = ?, summary = ?, existing_note = ?, transcript_json = ?, insights_json = ?, metadata_json = ?
         WHERE id = ?`,
      )
      .run(
        mergedTitle,
        mergedSummary,
        mergedNote,
        JSON.stringify(mergedTranscript),
        mergedInsights ? JSON.stringify(mergedInsights) : null,
        JSON.stringify(mergedMeta),
        existing.id,
      );

    return this.getRecordingBackups(input.recordingId, input.backupKind)[0]!;
  }

  computePlaudStage(rec: RecordingRecord, jobs?: JobRecord[]): PlaudSyncStage {
    const recJobs = jobs ?? this.listJobsByRecording(rec.id);
    const transcribeJobs = recJobs.filter(
      (j) => j.kind === 'transcribe_batch' || j.kind === 'transcribe_instant',
    );

    if (
      transcribeJobs.some((j) => j.status === 'succeeded') ||
      rec.metadata.plaudStage === 'completed_neon'
    ) {
      return 'completed_neon';
    }

    if (
      transcribeJobs.some(
        (j) => j.status === 'pending' || j.status === 'submitted' || j.status === 'running',
      ) ||
      rec.status === 'queued' ||
      rec.status === 'preprocessing' ||
      rec.status === 'batch_pending' ||
      rec.status === 'batch_running' ||
      rec.status === 'processing'
    ) {
      return 'queued_batch';
    }

    if (rec.status === 'failed') {
      return 'failed';
    }

    return 'indexed_existing';
  }

  getPlaudSyncStatus(filter: { stage?: PlaudSyncStage } = {}): PlaudSyncStatusResponse {
    const rows = this.db
      .prepare(
        `SELECT * FROM recordings
         WHERE source = 'plaud' AND external_id IS NOT NULL
         ORDER BY recorded_at DESC, created_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;

    const counts: Record<PlaudSyncStage, number> = {
      indexed_existing: 0,
      queued_batch: 0,
      completed_neon: 0,
      failed: 0,
    };

    const allItems: PlaudSyncedItem[] = [];
    for (const row of rows) {
      const rec = this.mapRecordingRow(row);
      if (!rec.externalId) continue;
      const jobs = this.listJobsByRecording(rec.id);
      const stage = this.computePlaudStage(rec, jobs);
      counts[stage]++;

      const hasAudio = Boolean(
        (rec.playbackPath && fs.existsSync(rec.playbackPath)) ||
          (rec.originalPath && fs.existsSync(rec.originalPath)),
      );
      const upgradeable = stage === 'indexed_existing' && hasAudio;
      const hasBackupPlaudData = this.hasRecordingBackup(rec.id, 'plaud_original');

      allItems.push({
        externalId: rec.externalId,
        recordingId: rec.id,
        title: rec.title,
        recordedAt: rec.recordedAt,
        durationMs: rec.durationMs,
        stage,
        status: rec.status,
        model: rec.model,
        hasAudio,
        upgradeable,
        hasBackupPlaudData,
        updatedAt: rec.updatedAt,
      });
    }

    const filteredItems = filter.stage
      ? allItems.filter((item) => item.stage === filter.stage)
      : allItems;

    return {
      total: allItems.length,
      counts,
      upgradeableCount: allItems.filter((item) => item.upgradeable).length,
      externalIds: filteredItems.map((item) => item.externalId),
      items: filteredItems,
    };
  }

  listUpgradeableRecordings(options: {
    source?: RecordingSource | 'all';
    oldestFirst?: boolean;
  } = {}): RecordingRecord[] {
    const source = options.source ?? 'plaud';
    const order = options.oldestFirst ? 'ASC' : 'DESC';
    const rows = (
      source === 'all'
        ? this.db
            .prepare(`SELECT * FROM recordings ORDER BY recorded_at ${order}, created_at ${order}`)
            .all()
        : this.db
            .prepare(
              `SELECT * FROM recordings WHERE source = ? ORDER BY recorded_at ${order}, created_at ${order}`,
            )
            .all(source)
    ) as Array<Record<string, unknown>>;

    const candidates: RecordingRecord[] = [];
    for (const row of rows) {
      const rec = this.mapRecordingRow(row);
      const jobs = this.listJobsByRecording(rec.id);
      const stage = this.computePlaudStage(rec, jobs);
      if (stage === 'indexed_existing') {
        candidates.push(rec);
      }
    }
    return candidates;
  }

  getRecordingDetail(id: string): RecordingDetail | null {
    const rec = this.getRecordingById(id);
    if (!rec) return null;
    return {
      ...rec,
      speakers: this.getSpeakers(id),
      transcript: this.getTranscript(id),
      segments: this.getSegments(id),
      jobs: this.listJobsByRecording(id),
      audioClips: this.getAudioClipEmbeddings(id),
      backups: this.getRecordingBackups(id),
    };
  }

  /**
   * Hybrid search combining SQLite FTS5 BM25 keyword search + cosine vector similarity search.
   */
  search(options: SearchOptions): SearchHit[] {
    const query = options.query.trim();
    const mode = options.mode ?? 'hybrid';
    const limit = Math.max(1, Math.min(100, options.limit ?? 20));
    const includeAudio = options.includeAudioEmbeddings ?? true;

    interface Candidate {
      chunkId: number;
      recordingId: string;
      recordingTitle: string;
      recordedAt: string;
      recordingStatus: RecordingStatus;
      chunkType: 'transcript' | 'summary' | 'note' | 'audio_clip';
      startMs: number;
      endMs: number;
      text: string;
      ftsScore: number;
      ftsRank: number | null;
      vectorScore: number;
      vectorRank: number | null;
      matchSources: Set<'fts' | 'vector' | 'audio_vector'>;
    }

    const candidates = new Map<number, Candidate>();

    // 1. FTS5 keyword search
    if (query && (mode === 'hybrid' || mode === 'fts')) {
      const runFts = (matchExpr: string): Array<Record<string, unknown>> => {
        const recFilter = options.recordingId ? 'AND sc.recording_id = ?' : '';
        const params: Array<string | number> = [matchExpr];
        if (options.recordingId) params.push(options.recordingId);
        params.push(limit * 4);

        return this.db
          .prepare(
            `SELECT sc.id AS chunk_id, sc.recording_id, sc.chunk_type, sc.start_ms, sc.end_ms, sc.text,
                    r.title AS recording_title, r.recorded_at, r.status AS recording_status,
                    bm25(search_chunks_fts) AS bm25_score
             FROM search_chunks_fts
             JOIN search_chunks sc ON sc.id = search_chunks_fts.rowid
             JOIN recordings r ON r.id = sc.recording_id
             WHERE search_chunks_fts MATCH ? ${recFilter}
             ORDER BY bm25_score ASC
             LIMIT ?`,
          )
          .all(...params) as Array<Record<string, unknown>>;
      };

      const andExpr = buildFtsMatchQuery(query, 'AND');
      let ftsRows = andExpr ? runFts(andExpr) : [];
      if (ftsRows.length === 0) {
        const orExpr = buildFtsMatchQuery(query, 'OR');
        if (orExpr && orExpr !== andExpr) {
          ftsRows = runFts(orExpr);
        }
      }

      // Fallback LIKE search if FTS5 yielded nothing (e.g. punctuation/symbols)
      if (ftsRows.length === 0) {
        const recFilter = options.recordingId ? 'AND sc.recording_id = ?' : '';
        const params: Array<string | number> = [`%${query}%`];
        if (options.recordingId) params.push(options.recordingId);
        params.push(limit * 2);
        ftsRows = this.db
          .prepare(
            `SELECT sc.id AS chunk_id, sc.recording_id, sc.chunk_type, sc.start_ms, sc.end_ms, sc.text,
                    r.title AS recording_title, r.recorded_at, r.status AS recording_status,
                    -0.5 AS bm25_score
             FROM search_chunks sc
             JOIN recordings r ON r.id = sc.recording_id
             WHERE sc.text LIKE ? ${recFilter}
             LIMIT ?`,
          )
          .all(...params) as Array<Record<string, unknown>>;
      }

      ftsRows.forEach((row, idx) => {
        const chunkId = Number(row.chunk_id);
        const bm25Raw = Number(row.bm25_score ?? 0);
        // SQLite bm25 is negative (more negative = better)
        const normalizedFts = Math.min(1, Math.max(0.05, -bm25Raw / (1 + Math.abs(bm25Raw))));
        candidates.set(chunkId, {
          chunkId,
          recordingId: String(row.recording_id),
          recordingTitle: String(row.recording_title),
          recordedAt: String(row.recorded_at),
          recordingStatus: String(row.recording_status) as RecordingStatus,
          chunkType: String(row.chunk_type) as Candidate['chunkType'],
          startMs: Number(row.start_ms),
          endMs: Number(row.end_ms),
          text: String(row.text),
          ftsScore: normalizedFts,
          ftsRank: idx + 1,
          vectorScore: 0,
          vectorRank: null,
          matchSources: new Set(['fts']),
        });
      });
    }

    // 2. Cosine similarity vector search
    if (options.queryVector && options.queryVector.length > 0 && (mode === 'hybrid' || mode === 'vector')) {
      const qNorm = normalizeVector(options.queryVector);
      const clauses = ['e.dimensions = ?'];
      const params: Array<string | number> = [qNorm.length];
      if (!includeAudio) {
        clauses.push("e.modality = 'text'");
      }
      if (options.recordingId) {
        clauses.push('e.recording_id = ?');
        params.push(options.recordingId);
      }

      const vecRows = this.db
        .prepare(
          `SELECT e.chunk_id, e.modality, e.vector,
                  sc.recording_id, sc.chunk_type, sc.start_ms, sc.end_ms, sc.text,
                  r.title AS recording_title, r.recorded_at, r.status AS recording_status
           FROM embeddings e
           JOIN search_chunks sc ON sc.id = e.chunk_id
           JOIN recordings r ON r.id = sc.recording_id
           WHERE ${clauses.join(' AND ')}`,
        )
        .all(...params) as Array<Record<string, unknown>>;

      const scored: Array<{ row: Record<string, unknown>; sim: number }> = [];
      for (const row of vecRows) {
        const vec = decodeVector(row.vector as Uint8Array);
        const sim = dotProduct(qNorm, vec);
        if (sim > 0.05) {
          scored.push({ row, sim });
        }
      }
      scored.sort((a, b) => b.sim - a.sim);

      const topVec = scored.slice(0, limit * 4);
      topVec.forEach(({ row, sim }, idx) => {
        const chunkId = Number(row.chunk_id);
        const sourceTag: 'vector' | 'audio_vector' =
          String(row.modality) === 'audio' ? 'audio_vector' : 'vector';
        const existing = candidates.get(chunkId);
        if (existing) {
          if (sim > existing.vectorScore) {
            existing.vectorScore = sim;
            existing.vectorRank = idx + 1;
          }
          existing.matchSources.add(sourceTag);
        } else {
          candidates.set(chunkId, {
            chunkId,
            recordingId: String(row.recording_id),
            recordingTitle: String(row.recording_title),
            recordedAt: String(row.recorded_at),
            recordingStatus: String(row.recording_status) as RecordingStatus,
            chunkType: String(row.chunk_type) as Candidate['chunkType'],
            startMs: Number(row.start_ms),
            endMs: Number(row.end_ms),
            text: String(row.text),
            ftsScore: 0,
            ftsRank: null,
            vectorScore: sim,
            vectorRank: idx + 1,
            matchSources: new Set([sourceTag]),
          });
        }
      });
    }

    // 3. Hybrid ranking (RRF + direct relevance blend)
    const RRF_K = 40;
    const results: SearchHit[] = [];
    for (const c of candidates.values()) {
      let score = 0;
      if (mode === 'fts') {
        score = c.ftsScore;
      } else if (mode === 'vector') {
        score = c.vectorScore;
      } else {
        const rrfFts = c.ftsRank !== null ? 1 / (RRF_K + c.ftsRank) : 0;
        const rrfVec = c.vectorRank !== null ? 1 / (RRF_K + c.vectorRank) : 0;
        const directFts = c.ftsScore;
        const directVec = Math.max(0, c.vectorScore);
        // Blend rank stability (RRF) with semantic/BM25 magnitude, rewarding dual matches
        score = 0.45 * directVec + 0.35 * directFts + 12 * (0.55 * rrfVec + 0.45 * rrfFts);
      }
      results.push({
        recordingId: c.recordingId,
        recordingTitle: c.recordingTitle,
        recordedAt: c.recordedAt,
        recordingStatus: c.recordingStatus,
        chunkId: c.chunkId,
        chunkType: c.chunkType,
        startMs: c.startMs,
        endMs: c.endMs,
        snippet: buildSnippet(c.text, query),
        score: Number(score.toFixed(6)),
        ftsScore: Number(c.ftsScore.toFixed(6)),
        vectorScore: Number(c.vectorScore.toFixed(6)),
        matchSources: Array.from(c.matchSources),
      });
    }

    results.sort((a, b) => b.score - a.score || a.startMs - b.startMs);

    // Deduplicate overlapping summary/note hits at the same (recordingId, startMs) while keeping distinct audio timestamps
    const deduped: SearchHit[] = [];
    const seenRecTs = new Set<string>();
    for (const hit of results) {
      const key = `${hit.recordingId}:${hit.chunkType === 'audio_clip' ? 'audio' : 'text'}:${hit.startMs}`;
      if (seenRecTs.has(key)) continue;
      seenRecTs.add(key);
      deduped.push(hit);
      if (deduped.length >= limit) break;
    }
    return deduped;
  }

  // --- Jobs ---

  createJob(input: CreateJobInput): JobRecord {
    const id = input.id ?? makeId('job');
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO jobs (
          id, recording_id, kind, mode, model, status,
          remote_job_name, remote_state, remote_file_names_json,
          payload_json, result_meta_json, error_message,
          attempt_count, max_attempts, next_retry_at,
          created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', NULL, 0, ?, NULL, ?, ?, NULL)`,
      )
      .run(
        id,
        input.recordingId,
        input.kind,
        input.mode,
        input.model,
        input.status ?? 'pending',
        input.remoteJobName ?? null,
        input.remoteState ?? null,
        JSON.stringify(input.remoteFileNames ?? []),
        JSON.stringify(input.payload ?? {}),
        input.maxAttempts ?? 3,
        now,
        now,
      );
    return this.getJobById(id)!;
  }

  getJobById(id: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapJobRow(row) : null;
  }

  listJobsByRecording(recordingId: string): JobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM jobs WHERE recording_id = ? ORDER BY created_at DESC')
      .all(recordingId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJobRow(r));
  }

  listActiveJobs(): JobRecord[] {
    const now = nowIso();
    const rows = this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE status IN ('pending', 'submitted', 'running')
           AND (next_retry_at IS NULL OR next_retry_at <= ?)
         ORDER BY created_at ASC`,
      )
      .all(now) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJobRow(r));
  }

  listAllInFlightJobs(): JobRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE status IN ('pending', 'submitted', 'running')
         ORDER BY created_at ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJobRow(r));
  }

  updateJob(
    id: string,
    patch: Partial<{
      status: JobStatus;
      remoteJobName: string | null;
      remoteState: string | null;
      remoteFileNames: string[];
      payload: Record<string, unknown>;
      resultMeta: Record<string, unknown>;
      errorMessage: string | null;
      attemptCount: number;
      nextRetryAt: string | null;
      completedAt: string | null;
    }>,
  ): JobRecord | null {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    const add = (col: string, val: string | number | null) => {
      sets.push(`${col} = ?`);
      params.push(val);
    };

    if (patch.status !== undefined) add('status', patch.status);
    if (patch.remoteJobName !== undefined) add('remote_job_name', patch.remoteJobName);
    if (patch.remoteState !== undefined) add('remote_state', patch.remoteState);
    if (patch.remoteFileNames !== undefined)
      add('remote_file_names_json', JSON.stringify(patch.remoteFileNames));
    if (patch.payload !== undefined) add('payload_json', JSON.stringify(patch.payload));
    if (patch.resultMeta !== undefined) add('result_meta_json', JSON.stringify(patch.resultMeta));
    if (patch.errorMessage !== undefined) add('error_message', patch.errorMessage);
    if (patch.attemptCount !== undefined) add('attempt_count', patch.attemptCount);
    if (patch.nextRetryAt !== undefined) add('next_retry_at', patch.nextRetryAt);
    if (patch.completedAt !== undefined) add('completed_at', patch.completedAt);

    if (sets.length === 0) return this.getJobById(id);
    add('updated_at', nowIso());
    params.push(id);

    this.db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.getJobById(id);
  }

  // --- Usage & Budget ---

  recordUsage(input: UsageLogInput): UsageLogRecord {
    const now = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO usage_logs (
          recording_id, job_id, model, mode, modality, operation,
          input_tokens, output_tokens, thought_tokens, cached_tokens, total_tokens,
          estimated_usd, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.recordingId ?? null,
        input.jobId ?? null,
        input.model,
        input.mode,
        input.modality,
        input.operation,
        Math.round(input.inputTokens),
        Math.round(input.outputTokens),
        Math.round(input.thoughtTokens),
        Math.round(input.cachedTokens),
        Math.round(input.totalTokens),
        input.estimatedUsd,
        JSON.stringify(input.metadata ?? {}),
        now,
      );

    return {
      ...input,
      id: Number(res.lastInsertRowid),
      createdAt: now,
    };
  }

  listUsageLogs(limit = 50, recordingId?: string): UsageLogRecord[] {
    const where = recordingId ? 'WHERE recording_id = ?' : '';
    const params: Array<string | number> = recordingId ? [recordingId, limit] : [limit];
    const rows = this.db
      .prepare(`SELECT * FROM usage_logs ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: Number(r.id),
      recordingId: r.recording_id ? String(r.recording_id) : null,
      jobId: r.job_id ? String(r.job_id) : null,
      model: String(r.model),
      mode: String(r.mode) as ProcessingMode,
      modality: String(r.modality) as UsageModality,
      operation: String(r.operation),
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      thoughtTokens: Number(r.thought_tokens),
      cachedTokens: Number(r.cached_tokens),
      totalTokens: Number(r.total_tokens),
      estimatedUsd: Number(r.estimated_usd),
      metadata: JSON.parse(String(r.metadata_json || '{}')) as Record<string, unknown>,
      createdAt: String(r.created_at),
    }));
  }

  getBudgetStatus(capUsd: number, month?: string): BudgetStatus {
    const targetMonth = month ?? new Date().toISOString().slice(0, 7); // YYYY-MM
    const likePrefix = `${targetMonth}-%`;

    const rows = this.db
      .prepare(
        `SELECT model, mode, modality,
                COUNT(*) AS calls,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(thought_tokens), 0) AS thought_tokens,
                COALESCE(SUM(estimated_usd), 0) AS estimated_usd
         FROM usage_logs
         WHERE created_at LIKE ?
         GROUP BY model, mode, modality
         ORDER BY estimated_usd DESC`,
      )
      .all(likePrefix) as Array<Record<string, unknown>>;

    const breakdown: BudgetBreakdownItem[] = rows.map((r) => ({
      model: String(r.model),
      mode: String(r.mode) as ProcessingMode,
      modality: String(r.modality) as UsageModality,
      calls: Number(r.calls),
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      thoughtTokens: Number(r.thought_tokens),
      estimatedUsd: Number(Number(r.estimated_usd).toFixed(6)),
    }));

    const spentUsd = Number(
      breakdown.reduce((acc, item) => acc + item.estimatedUsd, 0).toFixed(6),
    );
    const remainingUsd = Number(Math.max(0, capUsd - spentUsd).toFixed(6));
    const percentUsed = capUsd > 0 ? Number(((spentUsd / capUsd) * 100).toFixed(2)) : 0;

    return {
      month: targetMonth,
      capUsd,
      spentUsd,
      remainingUsd,
      percentUsed,
      totalCalls: breakdown.reduce((acc, item) => acc + item.calls, 0),
      totalInputTokens: breakdown.reduce((acc, item) => acc + item.inputTokens, 0),
      totalOutputTokens: breakdown.reduce((acc, item) => acc + item.outputTokens, 0),
      totalThoughtTokens: breakdown.reduce((acc, item) => acc + item.thoughtTokens, 0),
      breakdown,
    };
  }
}
