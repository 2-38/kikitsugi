import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeSha256,
  extensionForMimeType,
  guessAudioMimeType,
  isSupportedAudioFile,
  probeAudio,
  transcodePlaybackM4a,
} from '../audio/ffmpeg.ts';
import type { AppConfig } from '../config.ts';
import { buildSearchChunksForRecording, makeId, nowIso, type KikitsugiDb } from '../db/database.ts';
import { estimateTranscriptionCostUsd } from '../pricing.ts';
import type {
  PlaudImportItem,
  PlaudImportMode,
  PlaudTranscriptItem,
  ProcessingMode,
  RecordingInsights,
  RecordingRecord,
  RecordingSource,
  ThinkingLevelOption,
  TranscriptUtterance,
  VadEngine,
} from '../types.ts';
import { preprocessAudioForRecording } from './ingest.ts';
import type { KikitsugiWorker } from './worker.ts';

export interface PlaudImportDeps {
  config: AppConfig;
  db: KikitsugiDb;
  worker?: KikitsugiWorker;
}

export interface PlaudImportOptions {
  mode: PlaudImportMode;
  model?: string;
  thinkingLevel?: ThinkingLevelOption;
  vadEngine?: VadEngine;
  embedExisting?: boolean;
  embedMode?: ProcessingMode;
  forceRequeue?: boolean;
}

export interface UpgradeBatchOptions {
  limit?: number;
  maxMonthlyUsd?: number;
  source?: RecordingSource | 'all';
  oldestFirst?: boolean;
  model?: string;
  thinkingLevel?: ThinkingLevelOption;
  vadEngine?: VadEngine;
  dryRun?: boolean;
  submitNow?: boolean;
}

export interface UpgradeBatchQueuedItem {
  recordingId: string;
  externalId: string | null;
  title: string;
  recordedAt: string;
  durationMs: number;
  trimmedDurationMs: number;
  estimatedUsd: number;
  jobId: string | null;
}

export interface UpgradeBatchSkippedItem {
  recordingId: string;
  externalId: string | null;
  title: string;
  reason: 'no_audio' | 'budget_exceeded' | 'error';
  estimatedUsd?: number;
  message?: string;
}

export interface UpgradeBatchSummary {
  maxMonthlyUsd: number;
  spentUsd: number;
  pendingEstimatedUsd: number;
  queuedEstimatedUsd: number;
  projectedTotalUsd: number;
  remainingBudgetUsd: number;
  model: string;
  thinkingLevel: ThinkingLevelOption;
  vadEngine: VadEngine;
  source: RecordingSource | 'all';
  oldestFirst: boolean;
  dryRun: boolean;
  candidatesFound: number;
  queuedCount: number;
  skippedBudgetCount: number;
  skippedNoAudioCount: number;
  queued: UpgradeBatchQueuedItem[];
  skipped: UpgradeBatchSkippedItem[];
}

export interface PlaudImportItemResult {
  externalId: string;
  recordingId: string;
  action: 'created' | 'updated' | 'skipped';
  mode: PlaudImportMode;
  jobId: string | null;
  error?: string;
}

export interface PlaudImportSummary {
  total: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  results: PlaudImportItemResult[];
}

function parseTimestampTokenToMs(token: string): number | null {
  const parts = token.split(':').map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) {
    return Math.round((parts[0] * 60 + parts[1]) * 1000);
  }
  if (parts.length === 3) {
    return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000);
  }
  return null;
}

export function parseExistingTranscript(
  recordingId: string,
  raw: string | PlaudTranscriptItem[] | undefined,
  totalDurationMs = 0,
): TranscriptUtterance[] {
  if (!raw) return [];

  if (Array.isArray(raw)) {
    return raw
      .filter((item) => item && typeof item.text === 'string' && item.text.trim())
      .map((item, idx) => {
        const startMs =
          item.start_ms !== undefined
            ? Math.max(0, Math.round(item.start_ms))
            : item.start_sec !== undefined
              ? Math.max(0, Math.round(item.start_sec * 1000))
              : idx * 5000;
        const endMs =
          item.end_ms !== undefined
            ? Math.max(startMs, Math.round(item.end_ms))
            : item.end_sec !== undefined
              ? Math.max(startMs, Math.round(item.end_sec * 1000))
              : startMs + 4000;
        return {
          recordingId,
          segmentIndex: 0,
          utteranceIndex: idx,
          startMs,
          endMs,
          speakerKey: item.speaker?.trim() || '話者A',
          text: item.text.trim(),
        };
      });
  }

  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];

  const utterances: TranscriptUtterance[] = [];
  let cursorMs = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Matches patterns like "[00:12] 話者A: こんにちは" or "00:01:23 Speaker 1: Hello"
    const m = line.match(
      /^(?:\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?\s+)?(?:([^:：]{1,24})[:：]\s+)?(.+)$/,
    );
    const tsStr = m?.[1];
    const speakerRaw = m?.[2];
    const text = (m?.[3] ?? line).trim();
    if (!text) continue;

    const parsedMs = tsStr ? parseTimestampTokenToMs(tsStr) : null;
    const startMs = parsedMs !== null ? parsedMs : cursorMs;
    const estDur = Math.max(2000, Math.min(15000, text.length * 120));
    const endMs = totalDurationMs > 0 ? Math.min(totalDurationMs, startMs + estDur) : startMs + estDur;
    cursorMs = endMs;

    utterances.push({
      recordingId,
      segmentIndex: 0,
      utteranceIndex: utterances.length,
      startMs,
      endMs: Math.max(startMs, endMs),
      speakerKey: speakerRaw?.trim() || '話者A',
      text,
    });
  }

  // Fix endMs to not overlap next utterance when timestamps were explicitly provided
  for (let i = 0; i < utterances.length - 1; i++) {
    if (utterances[i + 1].startMs > utterances[i].startMs) {
      utterances[i].endMs = Math.min(utterances[i].endMs, utterances[i + 1].startMs);
    }
  }

  return utterances;
}

function buildInsightsFromExistingNote(
  note: string | undefined,
  tags: string[] | undefined,
): RecordingInsights | null {
  const cleanNote = note?.trim() ?? '';
  const cleanTags = (tags ?? []).map((t) => t.trim()).filter(Boolean);
  if (!cleanNote && cleanTags.length === 0) return null;

  const firstParagraph =
    cleanNote
      .split(/\n{2,}/)
      .map((p) => p.replace(/^#+\s*/, '').trim())
      .find(Boolean) ?? '';

  return {
    summary: firstParagraph.slice(0, 400),
    atmosphereTone: '',
    inferredSetting: {
      description: 'Plaud既存データ移行（音声理解未実行）',
      cues: [],
      confidence: 'low',
      isInferred: true,
    },
    decisions: [],
    actionItems: [],
    scheduleCandidates: [],
    topics: cleanTags,
    existingNote: cleanNote || null,
  };
}

async function acquirePlaudAudioFile(
  item: PlaudImportItem,
  recordingId: string,
  config: AppConfig,
): Promise<{ storedOriginalPath: string; originalFilename: string; sha256: string; mimeType: string } | null> {
  const localPath = item.audio_path?.trim();
  const url = (item.audio_url || item.presigned_url)?.trim();

  if (localPath && fs.existsSync(localPath)) {
    const sha256 = await computeSha256(localPath);
    const originalFilename = path.basename(localPath);
    const ext = extensionForMimeType(undefined, originalFilename);
    const storedOriginalPath = path.join(config.originalsDir, `${recordingId}${ext}`);
    await fs.promises.mkdir(config.originalsDir, { recursive: true });
    await fs.promises.copyFile(localPath, storedOriginalPath);
    return {
      storedOriginalPath,
      originalFilename,
      sha256,
      mimeType: guessAudioMimeType(storedOriginalPath),
    };
  }

  if (url) {
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to download Plaud audio (${resp.status} ${resp.statusText})`);
    }
    const contentType = resp.headers.get('content-type');
    const urlPath = new URL(url).pathname;
    const baseFromUrl = path.basename(urlPath) || `${item.external_id}.mp3`;
    const ext = extensionForMimeType(contentType, baseFromUrl);
    const tmpPath = path.join(os.tmpdir(), `plaud-dl-${recordingId}-${Date.now()}${ext}`);
    const arrayBuf = await resp.arrayBuffer();
    await fs.promises.writeFile(tmpPath, Buffer.from(arrayBuf));

    try {
      const sha256 = await computeSha256(tmpPath);
      const storedOriginalPath = path.join(config.originalsDir, `${recordingId}${ext}`);
      await fs.promises.mkdir(config.originalsDir, { recursive: true });
      await fs.promises.copyFile(tmpPath, storedOriginalPath);
      return {
        storedOriginalPath,
        originalFilename: baseFromUrl,
        sha256,
        mimeType: contentType?.split(';')[0].trim() || guessAudioMimeType(storedOriginalPath),
      };
    } finally {
      await fs.promises.unlink(tmpPath).catch(() => {});
    }
  }

  return null;
}

/**
 * Idempotent Plaud migration importer keyed by (source='plaud', external_id).
 */
export async function importPlaudItems(
  deps: PlaudImportDeps,
  items: PlaudImportItem[],
  options: PlaudImportOptions,
): Promise<PlaudImportSummary> {
  const { config, db, worker } = deps;
  const results: PlaudImportItemResult[] = [];
  let created = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;

  for (const item of items) {
    const externalId = String(item.external_id || '').trim();
    if (!externalId) {
      failed++;
      results.push({
        externalId: '',
        recordingId: '',
        action: 'skipped',
        mode: options.mode,
        jobId: null,
        error: 'Missing external_id',
      });
      continue;
    }

    try {
      const existing = db.getRecordingByExternalId('plaud', externalId);
      const model = options.model || config.defaultModel;
      const thinkingLevel = options.thinkingLevel ?? config.thinkingLevel;

      if (existing) {
        // Idempotent handling:
        // - In index_existing: attach missing audio or missing transcript if provided; otherwise skip
        // - In queue_batch/instant: only queue if not already upgraded or if forceRequeue=true
        const existingUtterances = db.getTranscript(existing.id);
        const alreadyHasAudio = Boolean(existing.playbackPath && fs.existsSync(existing.playbackPath));

        if (options.mode === 'index_existing') {
          let didUpdate = false;
          let attachedAudio = alreadyHasAudio;

          if (!alreadyHasAudio && (item.audio_path || item.audio_url || item.presigned_url)) {
            const acquired = await acquirePlaudAudioFile(item, existing.id, config);
            if (acquired) {
              const playbackPath = path.join(config.playbackDir, `${existing.id}.m4a`);
              await transcodePlaybackM4a(acquired.storedOriginalPath, playbackPath);
              const probe = await probeAudio(playbackPath);
              db.updateRecording(existing.id, {
                sha256: acquired.sha256,
                originalFilename: acquired.originalFilename,
                originalPath: acquired.storedOriginalPath,
                originalPaths: [acquired.storedOriginalPath],
                playbackPath,
                mimeType: acquired.mimeType,
                durationMs: probe.durationMs > 0 ? probe.durationMs : existing.durationMs,
                metadata: {
                  ...existing.metadata,
                  plaudStage: 'indexed_existing',
                  upgradeable: true,
                },
              });
              attachedAudio = true;
              didUpdate = true;
            }
          }

          if (existingUtterances.length === 0 && item.existing_transcript) {
            const refreshed = db.getRecordingById(existing.id)!;
            const utterances = parseExistingTranscript(
              existing.id,
              item.existing_transcript,
              refreshed.durationMs || item.duration_ms || 0,
            );
            if (utterances.length > 0) {
              const insights =
                refreshed.insights ?? buildInsightsFromExistingNote(item.existing_note, item.tags);
              db.replaceTranscript(existing.id, utterances);
              db.updateRecording(existing.id, {
                summary: insights?.summary || refreshed.summary,
                insights,
                status: 'completed',
                metadata: {
                  ...refreshed.metadata,
                  plaudStage: 'indexed_existing',
                  upgradeable: attachedAudio,
                },
              });
              const chunks = buildSearchChunksForRecording(
                existing.id,
                refreshed.title,
                utterances,
                insights,
                db.getSpeakers(existing.id),
              );
              db.replaceTextSearchChunks(existing.id, chunks);
              db.upsertRecordingBackup({
                recordingId: existing.id,
                backupKind: 'plaud_original',
                title: refreshed.title,
                summary: insights?.summary || refreshed.summary,
                existingNote: insights?.existingNote ?? item.existing_note ?? null,
                transcript: utterances,
                insights,
                metadata: { plaudImportMode: 'index_existing' },
              });
              didUpdate = true;
            }
          }

          if (!didUpdate) {
            skipped++;
            results.push({
              externalId,
              recordingId: existing.id,
              action: 'skipped',
              mode: options.mode,
              jobId: null,
            });
            continue;
          }

          updated++;
          results.push({
            externalId,
            recordingId: existing.id,
            action: 'updated',
            mode: options.mode,
            jobId: null,
          });
          continue;
        }

        // queue_batch or instant upgrade of an already imported Plaud record
        const hasPendingOrDoneGeminiJob = db
          .listJobsByRecording(existing.id)
          .some(
            (j) =>
              (j.kind === 'transcribe_batch' || j.kind === 'transcribe_instant') &&
              (j.status === 'pending' ||
                j.status === 'submitted' ||
                j.status === 'running' ||
                j.status === 'succeeded'),
          );

        if (hasPendingOrDoneGeminiJob && !options.forceRequeue) {
          skipped++;
          results.push({
            externalId,
            recordingId: existing.id,
            action: 'skipped',
            mode: options.mode,
            jobId: null,
          });
          continue;
        }

        // Backup or supplement original Plaud transcript/note before upgrading
        const priorNote = existing.insights?.existingNote ?? item.existing_note ?? null;
        if (existingUtterances.length > 0 || priorNote || existing.summary) {
          db.upsertRecordingBackup({
            recordingId: existing.id,
            backupKind: 'plaud_original',
            title: existing.title,
            summary: existing.summary,
            existingNote: priorNote,
            transcript: existingUtterances,
            insights: existing.insights,
            metadata: { plaudImportMode: existing.metadata.plaudImportMode ?? 'index_existing' },
          });
        }

        if (!alreadyHasAudio) {
          const acquired = await acquirePlaudAudioFile(item, existing.id, config);
          if (!acquired) {
            throw new Error(
              `Cannot run ${options.mode} for Plaud item ${externalId}: no audio_url or audio_path available`,
            );
          }
          const playbackPath = path.join(config.playbackDir, `${existing.id}.m4a`);
          await transcodePlaybackM4a(acquired.storedOriginalPath, playbackPath);
          db.updateRecording(existing.id, {
            sha256: acquired.sha256,
            originalFilename: acquired.originalFilename,
            originalPath: acquired.storedOriginalPath,
            originalPaths: [acquired.storedOriginalPath],
            playbackPath,
            mimeType: acquired.mimeType,
          });
          await preprocessAudioForRecording({ config, db }, existing.id, playbackPath, {
            vadEngine: options.vadEngine,
          });
        } else if (db.getSegments(existing.id).length === 0 || options.vadEngine) {
          await preprocessAudioForRecording({ config, db }, existing.id, existing.playbackPath!, {
            vadEngine: options.vadEngine,
          });
        }

        let jobId: string | null = null;
        if (options.mode === 'instant' && worker) {
          await worker.processRecordingInstant(existing.id, {
            model,
            thinkingLevel,
            vadEngine: options.vadEngine,
          });
          const latestJob = db.listJobsByRecording(existing.id)[0];
          jobId = latestJob?.id ?? null;
        } else {
          const job = db.createJob({
            recordingId: existing.id,
            kind: options.mode === 'instant' ? 'transcribe_instant' : 'transcribe_batch',
            mode: options.mode === 'instant' ? 'instant' : 'batch',
            model,
            status: 'pending',
            payload: {
              thinkingLevel,
              ...(options.vadEngine ? { vadEngine: options.vadEngine } : {}),
            },
          });
          jobId = job.id;
          const refreshed = db.getRecordingById(existing.id) ?? existing;
          db.updateRecording(existing.id, {
            status: options.mode === 'instant' ? 'processing' : 'queued',
            processingMode: options.mode === 'instant' ? 'instant' : 'batch',
            model,
            metadata: {
              ...refreshed.metadata,
              thinkingLevel,
              plaudStage: 'queued_batch',
              upgradeable: false,
            },
          });
        }

        updated++;
        results.push({
          externalId,
          recordingId: existing.id,
          action: 'updated',
          mode: options.mode,
          jobId,
        });
        continue;
      }

      // Brand new Plaud record
      const recordingId = makeId('rec');
      const acquired = await acquirePlaudAudioFile(item, recordingId, config);
      let playbackPath: string | null = null;
      let durationMs = item.duration_ms ?? 0;

      if (acquired) {
        playbackPath = path.join(config.playbackDir, `${recordingId}.m4a`);
        await transcodePlaybackM4a(acquired.storedOriginalPath, playbackPath);
        const probe = await probeAudio(playbackPath);
        if (probe.durationMs > 0) durationMs = probe.durationMs;
      } else if (options.mode !== 'index_existing') {
        throw new Error(
          `Plaud item ${externalId} requires audio_url or audio_path for mode=${options.mode}`,
        );
      }

      const recordedAt =
        item.recorded_at && !Number.isNaN(Date.parse(item.recorded_at))
          ? new Date(item.recorded_at).toISOString()
          : new Date().toISOString();

      const insights = buildInsightsFromExistingNote(item.existing_note, item.tags);
      const title = item.title?.trim() || `Plaud ${externalId}`;
      const isStage1 = options.mode === 'index_existing';

      const rec: RecordingRecord = db.createRecording({
        id: recordingId,
        title,
        source: 'plaud',
        externalId,
        sha256: acquired?.sha256 ?? null,
        originalFilename: acquired?.originalFilename ?? null,
        originalPath: acquired?.storedOriginalPath ?? null,
        originalPaths: acquired ? [acquired.storedOriginalPath] : [],
        playbackPath,
        mimeType: acquired?.mimeType ?? null,
        durationMs,
        recordedAt,
        status: isStage1 ? 'completed' : 'queued',
        processingMode: options.mode === 'instant' ? 'instant' : 'batch',
        model,
        summary: insights?.summary ?? null,
        insights,
        metadata: {
          ...(item.metadata ?? {}),
          thinkingLevel,
          plaudImportedAt: new Date().toISOString(),
          plaudImportMode: options.mode,
          plaudStage: isStage1 ? 'indexed_existing' : 'queued_batch',
          upgradeable: isStage1 && Boolean(playbackPath),
        },
      });

      // Always store existing transcript/note immediately as baseline (zero data loss)
      const utterances = parseExistingTranscript(
        rec.id,
        item.existing_transcript,
        durationMs,
      );
      if (utterances.length > 0) {
        db.replaceTranscript(rec.id, utterances);
      }
      const chunks = buildSearchChunksForRecording(rec.id, rec.title, utterances, insights);
      if (chunks.length > 0) {
        db.replaceTextSearchChunks(rec.id, chunks);
      }

      // Preserve immutable Plaud original backup right away so later upgrades never lose it
      if (utterances.length > 0 || insights?.existingNote || insights?.summary) {
        db.saveRecordingBackup({
          recordingId: rec.id,
          backupKind: 'plaud_original',
          title: rec.title,
          summary: insights?.summary ?? null,
          existingNote: insights?.existingNote ?? item.existing_note ?? null,
          transcript: utterances,
          insights,
          metadata: { plaudImportMode: options.mode },
        });
      }

      let jobId: string | null = null;

      if (isStage1) {
        const shouldEmbed = options.embedExisting === true;
        if (shouldEmbed && chunks.length > 0) {
          const embedMode: ProcessingMode = options.embedMode ?? 'batch';
          const embedJob = db.createJob({
            recordingId: rec.id,
            kind: embedMode === 'instant' ? 'embed_instant' : 'embed_batch',
            mode: embedMode,
            model: config.embeddingModel,
            status: 'pending',
          });
          jobId = embedJob.id;
          if (embedMode === 'instant' && worker) {
            await worker.runTextEmbeddingInstantJob(embedJob);
          }
        }
      } else {
        // Preprocess audio for Gemini Batch or Instant re-transcription
        await preprocessAudioForRecording({ config, db }, rec.id, playbackPath!, {
          vadEngine: options.vadEngine,
        });
        if (options.mode === 'instant' && worker) {
          await worker.processRecordingInstant(rec.id, {
            model,
            thinkingLevel,
            vadEngine: options.vadEngine,
          });
          const latestJob = db.listJobsByRecording(rec.id)[0];
          jobId = latestJob?.id ?? null;
        } else {
          const job = db.createJob({
            recordingId: rec.id,
            kind: options.mode === 'instant' ? 'transcribe_instant' : 'transcribe_batch',
            mode: options.mode === 'instant' ? 'instant' : 'batch',
            model,
            status: 'pending',
            payload: {
              thinkingLevel,
              ...(options.vadEngine ? { vadEngine: options.vadEngine } : {}),
            },
          });
          jobId = job.id;
          db.updateRecording(rec.id, {
            status: options.mode === 'instant' ? 'processing' : 'queued',
          });
        }
      }

      created++;
      results.push({
        externalId,
        recordingId: rec.id,
        action: 'created',
        mode: options.mode,
        jobId,
      });
    } catch (err) {
      failed++;
      results.push({
        externalId,
        recordingId: '',
        action: 'skipped',
        mode: options.mode,
        jobId: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    total: items.length,
    created,
    updated,
    skipped,
    failed,
    results,
  };
}

const upgradeBatchLocks = new Map<string, Promise<void>>();

function computeLivePendingEstimatedUsd(db: KikitsugiDb, defaultThinking: ThinkingLevelOption): number {
  let pendingEstimatedUsd = 0;
  for (const job of db.listAllInFlightJobs()) {
    if (job.kind !== 'transcribe_batch' && job.kind !== 'transcribe_instant') continue;
    const jobRec = db.getRecordingById(job.recordingId);
    if (!jobRec) continue;
    const durMs = jobRec.trimmedDurationMs > 0 ? jobRec.trimmedDurationMs : jobRec.durationMs;
    const jobThinking =
      typeof job.payload.thinkingLevel === 'string'
        ? (job.payload.thinkingLevel as ThinkingLevelOption)
        : defaultThinking;
    pendingEstimatedUsd += estimateTranscriptionCostUsd({
      durationMs: durMs,
      model: job.model,
      mode: job.mode,
      thinkingLevel: jobThinking,
    });
  }
  return Number(pendingEstimatedUsd.toFixed(6));
}

async function withUpgradeBatchLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = upgradeBatchLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  upgradeBatchLocks.set(lockKey, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (upgradeBatchLocks.get(lockKey) === chained) {
      upgradeBatchLocks.delete(lockKey);
    }
  }
}

/**
 * Stage 2 budget-guarded batch upgrader:
 * Serialized per database and atomically re-validating eligibility and budget inside a SQLite
 * transaction before queuing each job so overlapping callers cannot double-queue or overrun budget.
 */
export async function upgradeExistingRecordingsBatch(
  deps: PlaudImportDeps,
  options: UpgradeBatchOptions = {},
): Promise<UpgradeBatchSummary> {
  return withUpgradeBatchLock(deps.db.dbPath, () =>
    runUpgradeExistingRecordingsBatchLocked(deps, options),
  );
}

async function runUpgradeExistingRecordingsBatchLocked(
  deps: PlaudImportDeps,
  options: UpgradeBatchOptions = {},
): Promise<UpgradeBatchSummary> {
  const { config, db, worker } = deps;
  const maxMonthlyUsd = Math.max(0, options.maxMonthlyUsd ?? config.monthlyBudgetUsd);
  const limit =
    options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : 20;
  const source: RecordingSource | 'all' = options.source ?? 'plaud';
  const oldestFirst = Boolean(options.oldestFirst);
  const model = options.model || config.defaultModel;
  const thinkingLevel: ThinkingLevelOption = options.thinkingLevel ?? config.thinkingLevel;
  const vadEngine: VadEngine = options.vadEngine ?? config.vadEngine;
  const dryRun = Boolean(options.dryRun);

  const initialBudget = db.getBudgetStatus(maxMonthlyUsd);
  const spentUsd = initialBudget.spentUsd;
  const pendingEstimatedUsd = computeLivePendingEstimatedUsd(db, config.thinkingLevel);

  const candidates = db.listUpgradeableRecordings({ source, oldestFirst });
  const queued: UpgradeBatchQueuedItem[] = [];
  const skipped: UpgradeBatchSkippedItem[] = [];
  let queuedEstimatedUsd = 0;
  let skippedBudgetCount = 0;
  let skippedNoAudioCount = 0;

  for (const rec of candidates) {
    if (queued.length >= limit) break;

    const audioPath =
      rec.playbackPath && fs.existsSync(rec.playbackPath)
        ? rec.playbackPath
        : rec.originalPath && fs.existsSync(rec.originalPath)
          ? rec.originalPath
          : null;

    if (!audioPath) {
      skippedNoAudioCount++;
      skipped.push({
        recordingId: rec.id,
        externalId: rec.externalId,
        title: rec.title,
        reason: 'no_audio',
        message: 'No local audio file attached',
      });
      continue;
    }

    // Fast-fail before running CPU VAD if live spend + pending already reaches cap
    const preCheckSpent = db.getBudgetStatus(maxMonthlyUsd).spentUsd;
    const preCheckPending = computeLivePendingEstimatedUsd(db, config.thinkingLevel);
    if (preCheckSpent + preCheckPending >= maxMonthlyUsd) {
      skippedBudgetCount++;
      skipped.push({
        recordingId: rec.id,
        externalId: rec.externalId,
        title: rec.title,
        reason: 'budget_exceeded',
        message: `Monthly budget cap ($${maxMonthlyUsd.toFixed(2)}) reached`,
      });
      continue;
    }

    try {
      let effectiveDurationMs = rec.trimmedDurationMs > 0 ? rec.trimmedDurationMs : rec.durationMs;
      let latestRec = rec;

      if (!dryRun) {
        const existingSegs = db.getSegments(rec.id);
        const existingVadEngine = (rec.metadata?.vad as { engine?: string } | undefined)?.engine;
        const needPreprocess =
          existingSegs.length === 0 ||
          !existingSegs.every((s) => fs.existsSync(s.filePath)) ||
          (options.vadEngine !== undefined && existingVadEngine !== options.vadEngine);

        if (needPreprocess) {
          const pre = await preprocessAudioForRecording({ config, db }, rec.id, audioPath, {
            vadEngine,
          });
          effectiveDurationMs = pre.trimmedDurationMs > 0 ? pre.trimmedDurationMs : pre.durationMs;
          latestRec = db.getRecordingById(rec.id) ?? rec;
        }
      }

      const estimatedUsd = estimateTranscriptionCostUsd({
        durationMs: effectiveDurationMs,
        model,
        mode: 'batch',
        thinkingLevel,
      });

      if (dryRun) {
        const projectedWithItem = spentUsd + pendingEstimatedUsd + queuedEstimatedUsd + estimatedUsd;
        if (projectedWithItem > maxMonthlyUsd) {
          skippedBudgetCount++;
          skipped.push({
            recordingId: rec.id,
            externalId: rec.externalId,
            title: rec.title,
            reason: 'budget_exceeded',
            estimatedUsd,
            message: `Projected $${projectedWithItem.toFixed(4)} exceeds cap $${maxMonthlyUsd.toFixed(2)}`,
          });
          continue;
        }
        queuedEstimatedUsd = Number((queuedEstimatedUsd + estimatedUsd).toFixed(6));
        queued.push({
          recordingId: rec.id,
          externalId: rec.externalId,
          title: latestRec.title,
          recordedAt: latestRec.recordedAt,
          durationMs: latestRec.durationMs,
          trimmedDurationMs: effectiveDurationMs,
          estimatedUsd,
          jobId: null,
        });
        continue;
      }

      // Atomically re-verify eligibility & shared budget inside SQLite transaction before creating the job
      const txOutcome = db.transaction(
        ():
          | { status: 'queued'; jobId: string }
          | { status: 'already_claimed' }
          | { status: 'budget_exceeded'; projected: number } => {
          const freshRec = db.getRecordingById(rec.id);
          if (!freshRec) return { status: 'already_claimed' };
          const freshJobs = db.listJobsByRecording(rec.id);
          if (db.computePlaudStage(freshRec, freshJobs) !== 'indexed_existing') {
            return { status: 'already_claimed' };
          }

          const liveSpent = db.getBudgetStatus(maxMonthlyUsd).spentUsd;
          const livePending = computeLivePendingEstimatedUsd(db, config.thinkingLevel);
          const projectedWithItem = liveSpent + livePending + estimatedUsd;
          if (projectedWithItem > maxMonthlyUsd) {
            return { status: 'budget_exceeded', projected: projectedWithItem };
          }

          // Backup or supplement original Plaud transcript/note before queuing upgrade
          const existingTranscript = db.getTranscript(rec.id);
          const existingNote = freshRec.insights?.existingNote ?? null;
          if (existingTranscript.length > 0 || existingNote || freshRec.summary) {
            db.upsertRecordingBackup({
              recordingId: rec.id,
              backupKind: 'plaud_original',
              title: freshRec.title,
              summary: freshRec.summary,
              existingNote,
              transcript: existingTranscript,
              insights: freshRec.insights,
              metadata: {
                plaudImportMode: freshRec.metadata.plaudImportMode ?? 'index_existing',
                capturedAtUpgradeQueue: nowIso(),
              },
            });
          }

          const job = db.createJob({
            recordingId: rec.id,
            kind: 'transcribe_batch',
            mode: 'batch',
            model,
            status: 'pending',
            payload: {
              thinkingLevel,
              vadEngine,
              upgradeFromStage: 'indexed_existing',
            },
          });

          db.updateRecording(rec.id, {
            status: 'queued',
            processingMode: 'batch',
            model,
            errorMessage: null,
            metadata: {
              ...freshRec.metadata,
              thinkingLevel,
              plaudStage: 'queued_batch',
              upgradeable: false,
              upgradeQueuedAt: nowIso(),
            },
          });

          return { status: 'queued', jobId: job.id };
        },
      );

      if (txOutcome.status === 'already_claimed') {
        continue;
      }
      if (txOutcome.status === 'budget_exceeded') {
        skippedBudgetCount++;
        skipped.push({
          recordingId: rec.id,
          externalId: rec.externalId,
          title: rec.title,
          reason: 'budget_exceeded',
          estimatedUsd,
          message: `Projected $${txOutcome.projected.toFixed(4)} exceeds cap $${maxMonthlyUsd.toFixed(2)}`,
        });
        continue;
      }

      queuedEstimatedUsd = Number((queuedEstimatedUsd + estimatedUsd).toFixed(6));
      queued.push({
        recordingId: rec.id,
        externalId: rec.externalId,
        title: latestRec.title,
        recordedAt: latestRec.recordedAt,
        durationMs: latestRec.durationMs,
        trimmedDurationMs: effectiveDurationMs,
        estimatedUsd,
        jobId: txOutcome.jobId,
      });
    } catch (err) {
      skipped.push({
        recordingId: rec.id,
        externalId: rec.externalId,
        title: rec.title,
        reason: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (!dryRun && options.submitNow !== false && worker && queued.length > 0) {
    await worker.tick().catch(() => {});
  }

  const projectedTotalUsd = Number((spentUsd + pendingEstimatedUsd + queuedEstimatedUsd).toFixed(6));
  const remainingBudgetUsd = Number(Math.max(0, maxMonthlyUsd - projectedTotalUsd).toFixed(6));

  return {
    maxMonthlyUsd,
    spentUsd,
    pendingEstimatedUsd,
    queuedEstimatedUsd,
    projectedTotalUsd,
    remainingBudgetUsd,
    model,
    thinkingLevel,
    vadEngine,
    source,
    oldestFirst,
    dryRun,
    candidatesFound: candidates.length,
    queuedCount: queued.length,
    skippedBudgetCount,
    skippedNoAudioCount,
    queued,
    skipped,
  };
}

/**
 * Loads Plaud items from a JSON manifest file (either an array or { items/recordings: [...] }).
 */
export async function loadPlaudManifestFile(manifestPath: string): Promise<PlaudImportItem[]> {
  const raw = await fs.promises.readFile(manifestPath, 'utf8');
  const parsed = JSON.parse(raw) as
    | PlaudImportItem[]
    | { items?: PlaudImportItem[]; recordings?: PlaudImportItem[] };

  const rawItems = Array.isArray(parsed)
    ? parsed
    : (parsed.items ?? parsed.recordings ?? []);

  const manifestDir = path.dirname(path.resolve(manifestPath));
  return rawItems.map((item) => ({
    ...item,
    audio_path:
      item.audio_path && !path.isAbsolute(item.audio_path)
        ? path.resolve(manifestDir, item.audio_path)
        : item.audio_path,
  }));
}

/**
 * Scans a local directory of Plaud exported files (audio + sibling .txt/.md/.json)
 * and constructs normalized PlaudImportItem records keyed by JSON id or relative stem.
 */
export async function loadPlaudExportDirectory(dirPath: string): Promise<PlaudImportItem[]> {
  const root = path.resolve(dirPath);
  const groups = new Map<
    string,
    {
      stem: string;
      audioPath?: string;
      txtPath?: string;
      mdPath?: string;
      jsonPath?: string;
    }
  >();

  const walk = async (dir: string) => {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;

      const ext = path.extname(entry.name).toLowerCase();
      const relNoExt = path.relative(root, full).slice(0, -ext.length);
      // Strip common Plaud export suffixes like "_transcript" or "_summary" or "_note"
      const canonicalStem = relNoExt.replace(/[_-](transcript|summary|note|notes|meta)$/i, '');
      const grp = groups.get(canonicalStem) ?? { stem: canonicalStem };

      if (isSupportedAudioFile(full)) {
        grp.audioPath = full;
      } else if (ext === '.json') {
        grp.jsonPath = full;
      } else if (ext === '.md') {
        grp.mdPath = full;
      } else if (ext === '.txt') {
        grp.txtPath = full;
      }
      groups.set(canonicalStem, grp);
    }
  };

  await walk(root);

  const items: PlaudImportItem[] = [];
  for (const grp of groups.values()) {
    if (!grp.audioPath && !grp.txtPath && !grp.mdPath && !grp.jsonPath) continue;

    let meta: Record<string, unknown> = {};
    if (grp.jsonPath) {
      try {
        meta = JSON.parse(await fs.promises.readFile(grp.jsonPath, 'utf8')) as Record<
          string,
          unknown
        >;
      } catch {
        meta = {};
      }
    }

    const txtContent = grp.txtPath ? await fs.promises.readFile(grp.txtPath, 'utf8') : undefined;
    const mdContent = grp.mdPath ? await fs.promises.readFile(grp.mdPath, 'utf8') : undefined;

    const externalId = String(
      meta.external_id ?? meta.file_id ?? meta.id ?? grp.stem.replace(/[\\/]/g, '_'),
    );
    const title = String(meta.title ?? meta.filename ?? path.basename(grp.stem));

    let recordedAt: string | undefined;
    if (typeof meta.recorded_at === 'string') {
      recordedAt = meta.recorded_at;
    } else if (typeof meta.start_time === 'number') {
      const ms = meta.start_time > 1e12 ? meta.start_time : meta.start_time * 1000;
      recordedAt = new Date(ms).toISOString();
    } else if (typeof meta.start_time === 'string') {
      recordedAt = meta.start_time;
    } else {
      const refFile = grp.audioPath || grp.jsonPath || grp.txtPath || grp.mdPath!;
      const st = await fs.promises.stat(refFile);
      recordedAt = st.mtime.toISOString();
    }

    const durationRaw = Number(meta.duration_ms ?? meta.duration ?? 0);
    const durationMs =
      meta.duration_ms !== undefined
        ? durationRaw
        : durationRaw > 0 && durationRaw < 100_000
          ? Math.round(durationRaw * 1000)
          : durationRaw;

    const existingTranscript =
      (meta.existing_transcript as string | PlaudTranscriptItem[] | undefined) ??
      (meta.transcript as string | PlaudTranscriptItem[] | undefined) ??
      txtContent;

    const existingNote =
      (typeof meta.existing_note === 'string' ? meta.existing_note : undefined) ??
      (typeof meta.note === 'string' ? meta.note : undefined) ??
      (typeof meta.summary === 'string' ? meta.summary : undefined) ??
      mdContent;

    items.push({
      external_id: externalId,
      title,
      recorded_at: recordedAt,
      duration_ms: durationMs > 0 ? durationMs : undefined,
      audio_path: grp.audioPath,
      audio_url:
        typeof meta.audio_url === 'string'
          ? meta.audio_url
          : typeof meta.presigned_url === 'string'
            ? meta.presigned_url
            : undefined,
      existing_transcript: existingTranscript,
      existing_note: existingNote,
      tags: Array.isArray(meta.tags) ? meta.tags.map((t) => String(t)) : undefined,
      metadata: meta,
    });
  }

  return items;
}
