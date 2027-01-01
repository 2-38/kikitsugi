import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeSha256,
  concatAudioFilesToM4a,
  detectSilence,
  extensionForMimeType,
  extractTrimmedSegmentAudio,
  guessAudioMimeType,
  isSupportedAudioFile,
  probeAudio,
  transcodePlaybackM4a,
} from '../audio/ffmpeg.ts';
import { detectSpeechWithSilero } from '../audio/silero-vad.ts';
import {
  computeSpeechTimeline,
  computeTimelineFromSpeechSegments,
  planAudioSegments,
  type ComputedTimeline,
} from '../audio/timeline.ts';
import type { AppConfig } from '../config.ts';
import { makeId, type KikitsugiDb } from '../db/database.ts';
import type {
  ProcessingMode,
  RecordingRecord,
  RecordingSource,
  ThinkingLevelOption,
  VadEngine,
  VadStats,
} from '../types.ts';

export interface IngestDeps {
  config: AppConfig;
  db: KikitsugiDb;
  logger?: (msg: string) => void;
}

export interface IngestFileOptions {
  sourcePath: string;
  originalFilename?: string;
  mimeType?: string;
  source: RecordingSource;
  title?: string;
  recordedAt?: string;
  mode?: ProcessingMode;
  model?: string;
  thinkingLevel?: ThinkingLevelOption;
  vadEngine?: VadEngine;
  externalId?: string | null;
  metadata?: Record<string, unknown>;
  forceDuplicate?: boolean;
  queueTranscription?: boolean;
}

export interface IngestResult {
  recording: RecordingRecord;
  deduplicated: boolean;
  jobId: string | null;
}

function defaultTitleFromFilename(filename: string, recordedAt: string): string {
  const stem = path.basename(filename, path.extname(filename)).trim();
  if (stem && !/^recording[-_]?\d*$/i.test(stem)) {
    return stem;
  }
  const d = new Date(recordedAt);
  if (!Number.isNaN(d.getTime())) {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `録音 ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return stem || '無題の録音';
}

/**
 * Preprocesses an existing playback/source audio file:
 * - Probes duration
 * - Runs speech-aware Silero VAD v5 (default) with automatic fallback to ffmpeg silencedetect (`energy`)
 *   while preserving an exact trimmed -> original piecewise offset map
 * - Splits into 15-30 minute segments for reliable Gemini Batch processing
 */
export async function preprocessAudioForRecording(
  deps: IngestDeps,
  recordingId: string,
  audioPathForAnalysis: string,
  options: { vadEngine?: VadEngine } = {},
): Promise<{
  durationMs: number;
  trimmedDurationMs: number;
  silenceRemovedMs: number;
  segmentCount: number;
  vadStats: VadStats;
}> {
  const { config, db } = deps;
  const log = deps.logger ?? ((m) => console.warn(`[kikitsugi vad] ${m}`));
  const probe = await probeAudio(audioPathForAnalysis);
  const durationMs = probe.durationMs;

  const requestedEngine: VadEngine = options.vadEngine ?? config.vadEngine ?? 'energy';
  let usedEngine: VadEngine = requestedEngine;
  let fallbackReason: string | null = null;
  let timeline: ComputedTimeline;

  if (requestedEngine === 'silero') {
    try {
      const silero = await detectSpeechWithSilero(audioPathForAnalysis, durationMs, {
        modelPath: config.vadModelPath,
        positiveThreshold: config.vadPositiveThreshold,
        negativeThreshold: config.vadNegativeThreshold,
        minSpeechMs: config.vadMinSpeechMs,
      });
      timeline = computeTimelineFromSpeechSegments(silero.speechSegments, durationMs, {
        paddingMs: Math.round(config.vadSpeechPaddingSec * 1000),
        mergeGapMs: Math.round(config.vadMergeGapSec * 1000),
        leadingAmbientMs: Math.round(config.vadLeadingAmbientSec * 1000),
      });
    } catch (err) {
      fallbackReason = err instanceof Error ? err.message : String(err);
      usedEngine = 'energy';
      log(`Silero VAD unavailable (${fallbackReason}); falling back to energy silencedetect`);
      const silences = await detectSilence(audioPathForAnalysis, durationMs, {
        noiseDb: config.vadSilenceNoiseDb,
        minSilenceSec: config.vadMinSilenceSec,
      });
      timeline = computeSpeechTimeline(silences, durationMs, {
        minSilenceMs: Math.round(config.vadMinSilenceSec * 1000),
        paddingMs: Math.round(config.vadPaddingSec * 1000),
      });
    }
  } else {
    const silences = await detectSilence(audioPathForAnalysis, durationMs, {
      noiseDb: config.vadSilenceNoiseDb,
      minSilenceSec: config.vadMinSilenceSec,
    });
    timeline = computeSpeechTimeline(silences, durationMs, {
      minSilenceMs: Math.round(config.vadMinSilenceSec * 1000),
      paddingMs: Math.round(config.vadPaddingSec * 1000),
    });
  }

  const plans = planAudioSegments(timeline.intervals, {
    targetSegmentMs: Math.round(config.segmentTargetSec * 1000),
    maxSegmentMs: Math.round(config.segmentMaxSec * 1000),
  });

  const segWorkDir = path.join(config.workDir, recordingId);
  await fs.promises.mkdir(segWorkDir, { recursive: true });

  const segmentInputs = [];
  for (const plan of plans) {
    const segFilePath = path.join(
      segWorkDir,
      `seg_${String(plan.segmentIndex).padStart(3, '0')}.m4a`,
    );
    await extractTrimmedSegmentAudio(audioPathForAnalysis, plan, segFilePath, segWorkDir);
    segmentInputs.push({
      segmentIndex: plan.segmentIndex,
      filePath: segFilePath,
      mimeType: 'audio/mp4',
      durationTrimmedMs: plan.durationTrimmedMs,
      originalStartMs: plan.originalStartMs,
      originalEndMs: plan.originalEndMs,
      timelineMap: plan.intervals,
    });
  }

  const savedPercent =
    durationMs > 0 ? Number(((timeline.silenceRemovedMs / durationMs) * 100).toFixed(2)) : 0;

  const vadStats: VadStats = {
    engine: usedEngine,
    requestedEngine,
    fallbackReason,
    originalMs: durationMs,
    trimmedMs: timeline.trimmedDurationMs,
    silenceRemovedMs: timeline.silenceRemovedMs,
    savedPercent,
    keptIntervalCount: timeline.intervals.length,
    allSilenceFallback: timeline.allSilenceFallback,
  };

  const existingRec = db.getRecordingById(recordingId);
  const mergedMetadata = {
    ...(existingRec?.metadata ?? {}),
    vad: vadStats,
  };

  db.replaceSegments(recordingId, segmentInputs);
  db.updateRecording(recordingId, {
    durationMs,
    trimmedDurationMs: timeline.trimmedDurationMs,
    silenceRemovedMs: timeline.silenceRemovedMs,
    metadata: mergedMetadata,
  });

  return {
    durationMs,
    trimmedDurationMs: timeline.trimmedDurationMs,
    silenceRemovedMs: timeline.silenceRemovedMs,
    segmentCount: segmentInputs.length,
    vadStats,
  };
}

/**
 * Ingests a single audio file without ever modifying the original source file.
 * Deduplicates by SHA-256, stores untouched copy in originals/, transcodes compact M4A playback,
 * runs local VAD + segmentation, and queues Gemini transcription job.
 */
export async function ingestAudioFile(
  deps: IngestDeps,
  options: IngestFileOptions,
): Promise<IngestResult> {
  const { config, db } = deps;
  const sourcePath = path.resolve(options.sourcePath);
  const sha256 = await computeSha256(sourcePath);

  if (!options.forceDuplicate) {
    const existing = db.getRecordingBySha256(sha256);
    if (existing) {
      return { recording: existing, deduplicated: true, jobId: null };
    }
  }

  const recordingId = makeId('rec');
  const originalFilename = options.originalFilename || path.basename(sourcePath);
  const ext = extensionForMimeType(options.mimeType, originalFilename);
  const storedOriginalPath = path.join(config.originalsDir, `${recordingId}${ext}`);
  const playbackPath = path.join(config.playbackDir, `${recordingId}.m4a`);

  // Preserve original untouched via copy
  await fs.promises.mkdir(config.originalsDir, { recursive: true });
  await fs.promises.copyFile(sourcePath, storedOriginalPath);

  const probe = await probeAudio(storedOriginalPath);
  const stat = await fs.promises.stat(sourcePath);
  const recordedAt =
    options.recordedAt ||
    (probe.creationTime && !Number.isNaN(Date.parse(probe.creationTime))
      ? new Date(probe.creationTime).toISOString()
      : stat.mtime.toISOString());

  const mode: ProcessingMode = options.mode ?? 'batch';
  const model = options.model || config.defaultModel;
  const thinkingLevel: ThinkingLevelOption = options.thinkingLevel ?? config.thinkingLevel;
  const title = options.title?.trim() || defaultTitleFromFilename(originalFilename, recordedAt);

  db.createRecording({
    id: recordingId,
    title,
    source: options.source,
    externalId: options.externalId ?? null,
    sha256,
    originalFilename,
    originalPath: storedOriginalPath,
    originalPaths: [storedOriginalPath],
    playbackPath,
    mimeType: options.mimeType || guessAudioMimeType(storedOriginalPath),
    durationMs: probe.durationMs,
    recordedAt,
    status: 'preprocessing',
    processingMode: mode,
    model,
    metadata: {
      ...(options.metadata ?? {}),
      thinkingLevel,
      sourceSizeBytes: probe.sizeBytes,
      sourceCodec: probe.codec,
      sourceSampleRate: probe.sampleRate,
      sourceChannels: probe.channels,
    },
  });

  try {
    await transcodePlaybackM4a(storedOriginalPath, playbackPath);
    await preprocessAudioForRecording(deps, recordingId, playbackPath, {
      vadEngine: options.vadEngine,
    });

    let jobId: string | null = null;
    if (options.queueTranscription !== false) {
      const job = db.createJob({
        recordingId,
        kind: mode === 'instant' ? 'transcribe_instant' : 'transcribe_batch',
        mode,
        model,
        status: 'pending',
        payload: { thinkingLevel },
      });
      jobId = job.id;
      db.updateRecording(recordingId, {
        status: mode === 'instant' ? 'processing' : 'queued',
        errorMessage: null,
      });
    } else {
      db.updateRecording(recordingId, { status: 'stored', errorMessage: null });
    }

    return {
      recording: db.getRecordingById(recordingId)!,
      deduplicated: false,
      jobId,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    db.updateRecording(recordingId, { status: 'failed', errorMessage: msg });
    throw err;
  }
}

/**
 * Ingests a multi-file session (such as TASCAM DR-40XP auto-split WAV files) into one unified recording,
 * preserving every original file untouched in originals/<recordingId>/ and deduplicating by composite SHA-256.
 */
export async function ingestJoinedSession(
  deps: IngestDeps,
  filePaths: string[],
  options: {
    source: RecordingSource;
    title?: string;
    mode?: ProcessingMode;
    model?: string;
    thinkingLevel?: ThinkingLevelOption;
    vadEngine?: VadEngine;
    metadata?: Record<string, unknown>;
    forceDuplicate?: boolean;
    queueTranscription?: boolean;
  },
): Promise<IngestResult> {
  if (filePaths.length === 0) {
    throw new Error('No audio files provided for session ingest');
  }
  if (filePaths.length === 1) {
    return ingestAudioFile(deps, {
      sourcePath: filePaths[0],
      source: options.source,
      title: options.title,
      mode: options.mode,
      model: options.model,
      thinkingLevel: options.thinkingLevel,
      vadEngine: options.vadEngine,
      metadata: options.metadata,
      forceDuplicate: options.forceDuplicate,
    });
  }

  const { config, db } = deps;
  const resolved = filePaths.map((p) => path.resolve(p));
  const perFileHashes = await Promise.all(resolved.map((p) => computeSha256(p)));
  const compositeSha = crypto
    .createHash('sha256')
    .update(perFileHashes.join(':'))
    .digest('hex');

  if (!options.forceDuplicate) {
    const existing = db.getRecordingBySha256(compositeSha);
    if (existing) {
      return { recording: existing, deduplicated: true, jobId: null };
    }
  }

  const recordingId = makeId('rec');
  const sessionOrigDir = path.join(config.originalsDir, recordingId);
  await fs.promises.mkdir(sessionOrigDir, { recursive: true });

  const storedOriginals: string[] = [];
  for (let i = 0; i < resolved.length; i++) {
    const base = path.basename(resolved[i]);
    const dest = path.join(sessionOrigDir, `${String(i + 1).padStart(3, '0')}_${base}`);
    await fs.promises.copyFile(resolved[i], dest);
    storedOriginals.push(dest);
  }

  const firstStat = await fs.promises.stat(resolved[0]);
  const firstProbe = await probeAudio(storedOriginals[0]);
  const recordedAt =
    firstProbe.creationTime && !Number.isNaN(Date.parse(firstProbe.creationTime))
      ? new Date(firstProbe.creationTime).toISOString()
      : firstStat.mtime.toISOString();

  const mode: ProcessingMode = options.mode ?? 'batch';
  const model = options.model || config.defaultModel;
  const thinkingLevel: ThinkingLevelOption = options.thinkingLevel ?? config.thinkingLevel;
  const playbackPath = path.join(config.playbackDir, `${recordingId}.m4a`);
  const title =
    options.title?.trim() ||
    `${path.basename(resolved[0], path.extname(resolved[0]))} (${resolved.length} files)`;

  db.createRecording({
    id: recordingId,
    title,
    source: options.source,
    sha256: compositeSha,
    originalFilename: resolved.map((p) => path.basename(p)).join(', '),
    originalPath: storedOriginals[0],
    originalPaths: storedOriginals,
    playbackPath,
    mimeType: 'audio/mp4',
    recordedAt,
    status: 'preprocessing',
    processingMode: mode,
    model,
    metadata: {
      ...(options.metadata ?? {}),
      thinkingLevel,
      sessionFileCount: resolved.length,
      sessionFileHashes: perFileHashes,
    },
  });

  try {
    const sessionWorkDir = path.join(config.workDir, recordingId);
    await concatAudioFilesToM4a(storedOriginals, playbackPath, sessionWorkDir);
    await preprocessAudioForRecording(deps, recordingId, playbackPath, {
      vadEngine: options.vadEngine,
    });

    const job = options.queueTranscription === false ? null : db.createJob({
      recordingId,
      kind: mode === 'instant' ? 'transcribe_instant' : 'transcribe_batch',
      mode,
      model,
      status: 'pending',
      payload: { thinkingLevel },
    });

    db.updateRecording(recordingId, {
      status: job ? (mode === 'instant' ? 'processing' : 'queued') : 'stored',
      errorMessage: null,
    });

    return {
      recording: db.getRecordingById(recordingId)!,
      deduplicated: false,
      jobId: job?.id ?? null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    db.updateRecording(recordingId, { status: 'failed', errorMessage: msg });
    throw err;
  }
}

/**
 * Groups DR-40XP style split recordings (e.g., DR0000_0001.WAV, DR0000_0002.WAV or YYMMDD_0001.WAV)
 * into chronological sessions when --group-sessions is requested.
 */
export function groupSessionFiles(filePaths: string[]): string[][] {
  const sorted = [...filePaths].sort((a, b) =>
    path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true }),
  );
  const groups = new Map<string, string[]>();

  for (const fp of sorted) {
    const base = path.basename(fp, path.extname(fp));
    // TASCAM DR-40XP patterns: DR0000_0001 / 260101_0001 / session_part1 / session-01
    const match = base.match(/^(.+?)[_-](?:part)?(\d{1,4})$/i);
    const key = match ? `${path.dirname(fp)}::${match[1]}` : `${path.dirname(fp)}::${base}`;
    const arr = groups.get(key) ?? [];
    arr.push(fp);
    groups.set(key, arr);
  }

  return Array.from(groups.values());
}

export async function discoverAudioFiles(targetPath: string): Promise<string[]> {
  const resolved = path.resolve(targetPath);
  const stat = await fs.promises.stat(resolved);
  if (stat.isFile()) {
    if (!isSupportedAudioFile(resolved)) {
      throw new Error(`Unsupported audio format: ${path.basename(resolved)}`);
    }
    return [resolved];
  }

  const found: string[] = [];
  const walk = async (dir: string) => {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && isSupportedAudioFile(full)) {
        found.push(full);
      }
    }
  };
  await walk(resolved);
  found.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return found;
}

export async function ingestPath(
  deps: IngestDeps,
  targetPath: string,
  options: {
    source?: RecordingSource;
    title?: string;
    mode?: ProcessingMode;
    model?: string;
    thinkingLevel?: ThinkingLevelOption;
    vadEngine?: VadEngine;
    joinAll?: boolean;
    groupSessions?: boolean;
    queueTranscription?: boolean;
  } = {},
): Promise<IngestResult[]> {
  const files = await discoverAudioFiles(targetPath);
  if (files.length === 0) return [];

  const source = options.source ?? 'cli';
  if (options.joinAll && files.length > 1) {
    const res = await ingestJoinedSession(deps, files, {
      source,
      title: options.title,
      mode: options.mode,
      model: options.model,
      thinkingLevel: options.thinkingLevel,
      vadEngine: options.vadEngine,
      queueTranscription: options.queueTranscription,
    });
    return [res];
  }

  if (options.groupSessions && files.length > 1) {
    const groups = groupSessionFiles(files);
    const results: IngestResult[] = [];
    for (const grp of groups) {
      results.push(
        await ingestJoinedSession(deps, grp, {
          source,
          title: groups.length === 1 ? options.title : undefined,
          mode: options.mode,
          model: options.model,
          thinkingLevel: options.thinkingLevel,
          vadEngine: options.vadEngine,
          queueTranscription: options.queueTranscription,
        }),
      );
    }
    return results;
  }

  const results: IngestResult[] = [];
  for (const fp of files) {
    results.push(
      await ingestAudioFile(deps, {
        sourcePath: fp,
        source,
        title: files.length === 1 ? options.title : undefined,
        mode: options.mode,
        model: options.model,
        thinkingLevel: options.thinkingLevel,
        vadEngine: options.vadEngine,
        queueTranscription: options.queueTranscription,
      }),
    );
  }
  return results;
}

/**
 * Scans ~/.local/share/kikitsugi/inbox/ for new audio files without modifying them.
 * Files already ingested are skipped via SHA-256 deduplication.
 */
export async function scanInboxFolder(
  deps: IngestDeps,
  options: {
    mode?: ProcessingMode;
    model?: string;
    thinkingLevel?: ThinkingLevelOption;
    vadEngine?: VadEngine;
    minAgeMs?: number;
  } = {},
): Promise<{ scanned: number; ingested: IngestResult[]; skippedDuplicates: number }> {
  const files = await discoverAudioFiles(deps.config.inboxDir);
  const minAgeMs = options.minAgeMs ?? 2000;
  const now = Date.now();

  const ingested: IngestResult[] = [];
  let skippedDuplicates = 0;

  for (const fp of files) {
    const stat = await fs.promises.stat(fp);
    if (minAgeMs > 0 && now - stat.mtimeMs < minAgeMs) continue;
    const res = await ingestAudioFile(deps, {
      sourcePath: fp,
      source: 'inbox',
      queueTranscription: false,
      mode: options.mode ?? 'batch',
      model: options.model,
      thinkingLevel: options.thinkingLevel,
      vadEngine: options.vadEngine,
    });
    if (res.deduplicated) {
      skippedDuplicates++;
    } else {
      ingested.push(res);
    }
  }

  return { scanned: files.length, ingested, skippedDuplicates };
}
