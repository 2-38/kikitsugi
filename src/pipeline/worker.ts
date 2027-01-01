import fs from 'node:fs';
import path from 'node:path';
import { extractAudioClip, MAX_AUDIO_EMBED_CLIP_MS } from '../audio/ffmpeg.ts';
import type { AppConfig } from '../config.ts';
import { buildSearchChunksForRecording, nowIso, type KikitsugiDb } from '../db/database.ts';
import { buildThinkingConfigForModel, type GeminiClientInterface, type TokenUsage } from '../gemini/client.ts';
import { buildTranscriptionPrompt, mergeSegmentOutputs } from '../gemini/prompts.ts';
import { GlossaryLoader } from '../glossary.ts';
import { calculateUsageCostUsd } from '../pricing.ts';
import type {
  AudioClipEmbeddingInfo,
  GeminiSegmentOutput,
  GlossaryLoadResult,
  JobRecord,
  ProcessingMode,
  RecordingDetail,
  RecordingSegmentRecord,
  SearchHit,
  ThinkingLevelOption,
  VadEngine,
} from '../types.ts';
import { preprocessAudioForRecording, scanInboxFolder } from './ingest.ts';

export interface WorkerDeps {
  config: AppConfig;
  db: KikitsugiDb;
  gemini: GeminiClientInterface;
  logger?: (msg: string) => void;
}

const TRANSIENT_BACKOFF_MS = [15_000, 60_000, 180_000];

export class KikitsugiWorker {
  private readonly config: AppConfig;
  private readonly db: KikitsugiDb;
  private readonly gemini: GeminiClientInterface;
  private readonly log: (msg: string) => void;
  private readonly glossaryLoader: GlossaryLoader;
  private timer: NodeJS.Timeout | null = null;
  private startTimeout: NodeJS.Timeout | null = null;
  private inboxWatcher: fs.FSWatcher | null = null;
  private inboxDebounceTimer: NodeJS.Timeout | null = null;
  private inFlightTick: Promise<{ processed: number }> | null = null;
  private stopped = false;

  constructor(deps: WorkerDeps) {
    this.config = deps.config;
    this.db = deps.db;
    this.gemini = deps.gemini;
    this.log = deps.logger ?? ((m) => console.log(`[kikitsugi worker] ${m}`));
    this.glossaryLoader = new GlossaryLoader({
      filePath: this.config.glossaryPath,
      maxEntries: this.config.glossaryMaxEntries,
      maxChars: this.config.glossaryMaxChars,
      logger: (m) => this.log(`glossary: ${m}`),
    });
  }

  getGlossaryStatus(options?: { forceReload?: boolean; emitWarnings?: boolean }): GlossaryLoadResult {
    return this.glossaryLoader.load(options);
  }

  start(options: { watchInbox?: boolean } = {}): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      this.tick().catch((err) => {
        this.log(`tick error: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, this.config.pollIntervalMs);
    this.timer.unref?.();

    const shouldWatchInbox = options.watchInbox ?? this.config.inboxAutoScan;
    if (shouldWatchInbox) {
      this.startInboxWatcher();
    }

    // Run an initial tick shortly after start
    this.startTimeout = setTimeout(() => {
      this.tick().catch((err) => {
        this.log(`initial tick error: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, 500);
    this.startTimeout.unref?.();
  }

  private startInboxWatcher(): void {
    if (this.inboxWatcher) return;
    try {
      fs.mkdirSync(this.config.inboxDir, { recursive: true });
      this.inboxWatcher = fs.watch(this.config.inboxDir, (_eventType, filename) => {
        if (this.stopped) return;
        if (filename && String(filename).startsWith('.')) return;
        if (this.inboxDebounceTimer) clearTimeout(this.inboxDebounceTimer);
        this.inboxDebounceTimer = setTimeout(() => {
          this.inboxDebounceTimer = null;
          if (this.stopped) return;
          // Route through tick() so inbox ingestion is serialized with polling and awaited by stopAndDrain()
          this.tick({ forceInboxScan: true }).catch((err) => {
            this.log(`inbox watch error: ${err instanceof Error ? err.message : String(err)}`);
          });
        }, 1500);
        this.inboxDebounceTimer.unref?.();
      });
      this.inboxWatcher.on('error', (err) => {
        this.log(`inbox fs.watch error: ${err instanceof Error ? err.message : String(err)}`);
      });
      this.inboxWatcher.unref?.();
    } catch (err) {
      this.log(`failed to start inbox watcher: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.startTimeout) {
      clearTimeout(this.startTimeout);
      this.startTimeout = null;
    }
    if (this.inboxDebounceTimer) {
      clearTimeout(this.inboxDebounceTimer);
      this.inboxDebounceTimer = null;
    }
    if (this.inboxWatcher) {
      try {
        this.inboxWatcher.close();
      } catch {
        // Ignore close errors
      }
      this.inboxWatcher = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async stopAndDrain(): Promise<void> {
    this.stop();
    if (this.inFlightTick) {
      await this.inFlightTick.catch(() => {});
    }
  }

  async tick(options: { forceInboxScan?: boolean } = {}): Promise<{ processed: number }> {
    if (this.stopped) return { processed: 0 };
    if (this.inFlightTick) return this.inFlightTick;

    const run = (async () => {
      let processed = 0;
      if (this.config.inboxAutoScan || options.forceInboxScan) {
        const scanRes = await scanInboxFolder({ config: this.config, db: this.db }).catch((err) => {
          this.log(`inbox scan error: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        });
        if (scanRes && scanRes.ingested.length > 0) {
          this.log(`inbox scan ingested ${scanRes.ingested.length} new file(s)`);
        }
      }

      if (!this.gemini.isConfigured() || this.stopped) {
        return { processed: 0 };
      }

      const activeJobs = this.db.listActiveJobs();
      for (const job of activeJobs) {
        if (this.stopped) break;
        try {
          await this.advanceJob(job);
          processed++;
        } catch (err) {
          this.log(`job ${job.id} error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return { processed };
    })().finally(() => {
      this.inFlightTick = null;
    });

    this.inFlightTick = run;
    return run;
  }

  async advanceJob(job: JobRecord): Promise<JobRecord> {
    if (job.kind === 'transcribe_instant' && job.status === 'pending') {
      await this.runTranscriptionInstantJob(job);
      return this.db.getJobById(job.id)!;
    }
    if (job.kind === 'transcribe_batch') {
      if (job.status === 'pending') {
        await this.submitTranscriptionBatchJob(job);
      } else if (job.status === 'submitted' || job.status === 'running') {
        await this.pollTranscriptionBatchJob(job);
      }
      return this.db.getJobById(job.id)!;
    }
    if (job.kind === 'embed_instant' && job.status === 'pending') {
      await this.runTextEmbeddingInstantJob(job);
      return this.db.getJobById(job.id)!;
    }
    if (job.kind === 'embed_batch') {
      if (job.status === 'pending') {
        await this.submitTextEmbeddingBatchJob(job);
      } else if (job.status === 'submitted' || job.status === 'running') {
        await this.pollTextEmbeddingBatchJob(job);
      }
      return this.db.getJobById(job.id)!;
    }
    return job;
  }

  private async ensureSegmentsReady(
    recordingId: string,
    options: { vadEngine?: VadEngine; forceReprocess?: boolean } = {},
  ): Promise<RecordingSegmentRecord[]> {
    let segments = this.db.getSegments(recordingId);
    if (!options.forceReprocess && segments.length > 0 && segments.every((s) => fs.existsSync(s.filePath))) {
      return segments;
    }
    const rec = this.db.getRecordingById(recordingId);
    if (!rec) throw new Error(`Recording not found: ${recordingId}`);
    const sourceAudio = rec.playbackPath || rec.originalPath;
    if (!sourceAudio || !fs.existsSync(sourceAudio)) {
      throw new Error(`No audio file available for recording ${recordingId}`);
    }
    await preprocessAudioForRecording(
      { config: this.config, db: this.db, logger: this.log },
      recordingId,
      sourceAudio,
      { vadEngine: options.vadEngine },
    );
    segments = this.db.getSegments(recordingId);
    if (segments.length === 0) {
      throw new Error(`Preprocessing produced zero segments for recording ${recordingId}`);
    }
    return segments;
  }

  private resolveThinkingLevel(job: JobRecord, recMetadata?: Record<string, unknown>): ThinkingLevelOption {
    const raw =
      (typeof job.payload.thinkingLevel === 'string' ? job.payload.thinkingLevel : undefined) ??
      (typeof recMetadata?.thinkingLevel === 'string' ? recMetadata.thinkingLevel : undefined) ??
      this.config.thinkingLevel;
    if (raw === 'minimal' || raw === 'low' || raw === 'medium' || raw === 'high' || raw === 'default') {
      return raw;
    }
    return this.config.thinkingLevel;
  }

  private async cleanupRemoteFiles(fileNames: string[]): Promise<void> {
    for (const name of fileNames) {
      await this.gemini.deleteFile(name);
    }
  }

  private handleJobError(job: JobRecord, err: unknown, markRecordingFailed: boolean): void {
    const message = err instanceof Error ? err.message : String(err);
    const nextAttempt = job.attemptCount + 1;
    const isPermanent =
      /not found|invalid_argument|failed_precondition|precondition check failed|free_tier|freetier|permission|unauthenticated|api key|exceeds maximum/i.test(
        message,
      );

    if (!isPermanent && nextAttempt < job.maxAttempts) {
      const backoffMs =
        TRANSIENT_BACKOFF_MS[Math.min(nextAttempt - 1, TRANSIENT_BACKOFF_MS.length - 1)];
      const nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
      this.db.updateJob(job.id, {
        status: 'pending',
        attemptCount: nextAttempt,
        errorMessage: message,
        nextRetryAt,
        remoteJobName: null,
        remoteState: null,
      });
      return;
    }

    this.db.updateJob(job.id, {
      status: 'failed',
      attemptCount: nextAttempt,
      errorMessage: message,
      completedAt: nowIso(),
    });
    if (markRecordingFailed) {
      this.db.updateRecording(job.recordingId, {
        status: 'failed',
        errorMessage: message,
      });
    }
  }

  private recordGenerativeUsage(
    recordingId: string,
    jobId: string,
    model: string,
    mode: ProcessingMode,
    operation: string,
    usage: TokenUsage,
    metadata?: Record<string, unknown>,
  ): number {
    const estimatedUsd = calculateUsageCostUsd({
      model,
      mode,
      modality: 'audio',
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      thoughtTokens: usage.thoughtTokens,
      cachedTokens: usage.cachedTokens,
    });
    this.db.recordUsage({
      recordingId,
      jobId,
      model,
      mode,
      modality: 'audio',
      operation,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      thoughtTokens: usage.thoughtTokens,
      cachedTokens: usage.cachedTokens,
      totalTokens: usage.totalTokens,
      estimatedUsd,
      metadata,
    });
    return estimatedUsd;
  }

  private applyTranscriptionResults(
    recordingId: string,
    segmentOutputs: Array<{ segment: RecordingSegmentRecord; output: GeminiSegmentOutput }>,
    embedMode: ProcessingMode,
    meta: { model?: string; thinkingLevel?: ThinkingLevelOption } = {},
  ): { chunkCount: number; embedJobId: string | null } {
    const rec = this.db.getRecordingById(recordingId);
    if (!rec) throw new Error(`Recording disappeared: ${recordingId}`);

    // Preserve or supplement original Plaud transcript & note in recording_backups before replacing with Gemini output
    if (rec.source === 'plaud') {
      const priorTranscript = this.db.getTranscript(recordingId);
      const priorNote = rec.insights?.existingNote ?? null;
      if (priorTranscript.length > 0 || priorNote || rec.summary) {
        this.db.upsertRecordingBackup({
          recordingId,
          backupKind: 'plaud_original',
          title: rec.title,
          summary: rec.summary,
          existingNote: priorNote,
          transcript: priorTranscript,
          insights: rec.insights,
          metadata: {
            plaudImportMode: rec.metadata.plaudImportMode ?? null,
            capturedBeforeUpgradeAt: nowIso(),
          },
        });
      }
    }

    const plaudBackup = this.db.getRecordingBackups(recordingId, 'plaud_original')[0];
    const preservedExistingNote =
      rec.insights?.existingNote ?? plaudBackup?.existingNote ?? null;

    const merged = mergeSegmentOutputs(recordingId, segmentOutputs, {
      existingTitle: rec.title,
      existingNote: preservedExistingNote,
    });

    const updatedMetadata: Record<string, unknown> = {
      ...rec.metadata,
      ...(meta.thinkingLevel ? { thinkingLevel: meta.thinkingLevel } : {}),
      ...(rec.source === 'plaud'
        ? {
            plaudStage: 'completed_neon',
            upgradeable: false,
            upgradedAt: nowIso(),
            upgradedModel: meta.model ?? rec.model,
          }
        : {}),
    };

    this.db.replaceTranscript(recordingId, merged.utterances);
    this.db.updateRecording(recordingId, {
      title: merged.title,
      summary: merged.summary,
      insights: merged.insights,
      status: 'completed',
      errorMessage: null,
      metadata: updatedMetadata,
    });

    const speakers = this.db.getSpeakers(recordingId);
    const chunks = buildSearchChunksForRecording(
      recordingId,
      merged.title,
      merged.utterances,
      merged.insights,
      speakers,
    );
    const inserted = this.db.replaceTextSearchChunks(recordingId, chunks);

    let embedJobId: string | null = null;
    if (inserted.length > 0 && this.gemini.isConfigured()) {
      const embedJob = this.db.createJob({
        recordingId,
        kind: embedMode === 'instant' ? 'embed_instant' : 'embed_batch',
        mode: embedMode,
        model: this.config.embeddingModel,
        status: 'pending',
        payload: { chunkIds: inserted.map((c) => c.id) },
      });
      embedJobId = embedJob.id;
    }

    return { chunkCount: inserted.length, embedJobId };
  }

  /**
   * Executes synchronous Standard Gemini transcription immediately ("今すぐ処理" / --mode instant),
   * followed by immediate Standard Gemini Embedding 2 text embedding so search works right away.
   */
  async processRecordingInstant(
    recordingId: string,
    options: { model?: string; thinkingLevel?: ThinkingLevelOption; vadEngine?: VadEngine } = {},
  ): Promise<RecordingDetail> {
    const rec = this.db.getRecordingById(recordingId);
    if (!rec) throw new Error(`Recording not found: ${recordingId}`);

    const model = options.model || rec.model || this.config.defaultModel;
    const thinkingLevel = options.thinkingLevel ?? this.config.thinkingLevel;
    this.db.updateRecording(recordingId, {
      processingMode: 'instant',
      model,
      status: 'processing',
      errorMessage: null,
      metadata: { ...rec.metadata, thinkingLevel },
    });

    const job = this.db.createJob({
      recordingId,
      kind: 'transcribe_instant',
      mode: 'instant',
      model,
      status: 'pending',
      payload: {
        thinkingLevel,
        ...(options.vadEngine ? { vadEngine: options.vadEngine } : {}),
      },
    });

    await this.runTranscriptionInstantJob(job);
    const updatedJob = this.db.getJobById(job.id)!;
    if (updatedJob.status !== 'succeeded') {
      throw new Error(updatedJob.errorMessage || `Instant transcription did not succeed (${updatedJob.status})`);
    }

    // Run newly queued instant embedding job right away
    const embedJobId = updatedJob.resultMeta.embedJobId as string | undefined;
    if (embedJobId) {
      const embedJob = this.db.getJobById(embedJobId);
      if (embedJob && embedJob.status === 'pending') {
        await this.runTextEmbeddingInstantJob(embedJob);
      }
    }

    return this.db.getRecordingDetail(recordingId)!;
  }

  /**
   * Queues a recording for Gemini Batch processing (50% off) and optionally submits immediately.
   */
  async queueRecordingBatch(
    recordingId: string,
    options: {
      model?: string;
      thinkingLevel?: ThinkingLevelOption;
      vadEngine?: VadEngine;
      submitNow?: boolean;
    } = {},
  ): Promise<JobRecord> {
    const rec = this.db.getRecordingById(recordingId);
    if (!rec) throw new Error(`Recording not found: ${recordingId}`);
    const model = options.model || this.config.defaultModel;
    const thinkingLevel = options.thinkingLevel ?? this.config.thinkingLevel;

    this.db.updateRecording(recordingId, {
      processingMode: 'batch',
      model,
      status: 'queued',
      errorMessage: null,
      metadata: {
        ...rec.metadata,
        thinkingLevel,
        ...(rec.source === 'plaud' ? { plaudStage: 'queued_batch', upgradeable: false } : {}),
      },
    });

    const job = this.db.createJob({
      recordingId,
      kind: 'transcribe_batch',
      mode: 'batch',
      model,
      status: 'pending',
      payload: {
        thinkingLevel,
        ...(options.vadEngine ? { vadEngine: options.vadEngine } : {}),
      },
    });

    if (options.submitNow) {
      await this.submitTranscriptionBatchJob(job);
      return this.db.getJobById(job.id)!;
    }
    return job;
  }

  async runTranscriptionInstantJob(job: JobRecord): Promise<void> {
    const rec = this.db.getRecordingById(job.recordingId);
    if (!rec) {
      this.db.updateJob(job.id, { status: 'failed', errorMessage: 'Recording not found' });
      return;
    }

    const thinkingLevel = this.resolveThinkingLevel(job, rec.metadata);
    const { effectiveLevel } = buildThinkingConfigForModel(job.model, thinkingLevel);
    const vadEngine =
      job.payload.vadEngine === 'silero' || job.payload.vadEngine === 'energy'
        ? (job.payload.vadEngine as VadEngine)
        : undefined;

    this.db.updateJob(job.id, {
      status: 'running',
      attemptCount: job.attemptCount + 1,
      errorMessage: null,
    });
    this.db.updateRecording(job.recordingId, { status: 'processing', errorMessage: null });

    const remoteFilesToDelete: string[] = [];
    try {
      const segments = await this.ensureSegmentsReady(job.recordingId, {
        vadEngine,
        forceReprocess: Boolean(vadEngine),
      });
      const glossary = this.glossaryLoader.load();
      const outputs: Array<{ segment: RecordingSegmentRecord; output: GeminiSegmentOutput }> = [];
      let totalUsd = 0;

      for (const seg of segments) {
        const uploaded = await this.gemini.uploadFile(
          seg.filePath,
          seg.mimeType,
          `${job.recordingId}_seg_${seg.segmentIndex}`,
        );
        remoteFilesToDelete.push(uploaded.name);
        this.db.updateSegmentRemoteFile(seg.id, uploaded.name, uploaded.uri);

        const prompt = buildTranscriptionPrompt({
          segmentIndex: seg.segmentIndex,
          totalSegments: segments.length,
          segmentDurationSec: seg.durationTrimmedMs / 1000,
          hintTitle: rec.originalFilename || rec.title,
          glossaryPromptSection: glossary.prompt.text,
        });

        const { output, usage } = await this.gemini.generateSegmentInstant({
          model: job.model,
          fileUri: uploaded.uri,
          mimeType: uploaded.mimeType,
          prompt,
          thinkingLevel,
        });

        totalUsd += this.recordGenerativeUsage(
          job.recordingId,
          job.id,
          job.model,
          'instant',
          'transcribe_instant',
          usage,
          { thinkingLevel: effectiveLevel },
        );
        outputs.push({ segment: seg, output });
      }

      const { chunkCount, embedJobId } = this.applyTranscriptionResults(
        job.recordingId,
        outputs,
        'instant',
        { model: job.model, thinkingLevel: effectiveLevel },
      );

      this.db.updateJob(job.id, {
        status: 'succeeded',
        remoteState: 'STANDARD_SUCCEEDED',
        resultMeta: {
          segmentCount: segments.length,
          chunkCount,
          embedJobId,
          thinkingLevel: effectiveLevel,
          glossaryEntries: glossary.prompt.includedCount,
          estimatedUsd: Number(totalUsd.toFixed(6)),
        },
        completedAt: nowIso(),
      });
    } catch (err) {
      this.handleJobError(job, err, true);
    } finally {
      await this.cleanupRemoteFiles(remoteFilesToDelete);
      const segments = this.db.getSegments(job.recordingId);
      for (const s of segments) {
        if (s.remoteFileName && remoteFilesToDelete.includes(s.remoteFileName)) {
          this.db.updateSegmentRemoteFile(s.id, null, null);
        }
      }
    }
  }

  async submitTranscriptionBatchJob(job: JobRecord): Promise<void> {
    const rec = this.db.getRecordingById(job.recordingId);
    if (!rec) {
      this.db.updateJob(job.id, { status: 'failed', errorMessage: 'Recording not found' });
      return;
    }

    const thinkingLevel = this.resolveThinkingLevel(job, rec.metadata);
    const { effectiveLevel } = buildThinkingConfigForModel(job.model, thinkingLevel);
    const vadEngine =
      job.payload.vadEngine === 'silero' || job.payload.vadEngine === 'energy'
        ? (job.payload.vadEngine as VadEngine)
        : undefined;

    const uploadedFileNames: string[] = [];
    try {
      const segments = await this.ensureSegmentsReady(job.recordingId, {
        vadEngine,
        forceReprocess: Boolean(vadEngine),
      });
      const glossary = this.glossaryLoader.load();
      const requests = [];

      for (const seg of segments) {
        const uploaded = await this.gemini.uploadFile(
          seg.filePath,
          seg.mimeType,
          `${job.recordingId}_seg_${seg.segmentIndex}`,
        );
        uploadedFileNames.push(uploaded.name);
        this.db.updateSegmentRemoteFile(seg.id, uploaded.name, uploaded.uri);

        requests.push({
          segmentIndex: seg.segmentIndex,
          fileUri: uploaded.uri,
          mimeType: uploaded.mimeType,
          prompt: buildTranscriptionPrompt({
            segmentIndex: seg.segmentIndex,
            totalSegments: segments.length,
            segmentDurationSec: seg.durationTrimmedMs / 1000,
            hintTitle: rec.originalFilename || rec.title,
            glossaryPromptSection: glossary.prompt.text,
          }),
        });
      }

      const created = await this.gemini.createTranscriptionBatch({
        model: job.model,
        displayName: `kikitsugi-${job.recordingId}`,
        thinkingLevel,
        requests,
      });

      this.db.updateJob(job.id, {
        status: 'submitted',
        remoteJobName: created.jobName,
        remoteState: created.state,
        remoteFileNames: uploadedFileNames,
        payload: {
          ...job.payload,
          thinkingLevel: effectiveLevel,
          glossaryEntries: glossary.prompt.includedCount,
          segmentIndices: segments.map((s) => s.segmentIndex),
        },
        errorMessage: null,
        nextRetryAt: null,
      });

      this.db.updateRecording(job.recordingId, {
        status: created.state === 'JOB_STATE_RUNNING' ? 'batch_running' : 'batch_pending',
        errorMessage: null,
      });
    } catch (err) {
      await this.cleanupRemoteFiles(uploadedFileNames);
      this.handleJobError(job, err, true);
    }
  }

  async pollTranscriptionBatchJob(job: JobRecord): Promise<void> {
    if (!job.remoteJobName) {
      this.db.updateJob(job.id, { status: 'pending' });
      return;
    }

    const segments = this.db.getSegments(job.recordingId);
    const segmentIndices = Array.isArray(job.payload.segmentIndices)
      ? (job.payload.segmentIndices as number[])
      : segments.map((s) => s.segmentIndex);

    try {
      const snap = await this.gemini.getTranscriptionBatchJob(job.remoteJobName, segmentIndices);

      if (
        snap.state === 'JOB_STATE_PENDING' ||
        snap.state === 'JOB_STATE_QUEUED' ||
        snap.state === 'JOB_STATE_UNSPECIFIED'
      ) {
        this.db.updateJob(job.id, { status: 'submitted', remoteState: snap.state });
        this.db.updateRecording(job.recordingId, { status: 'batch_pending' });
        return;
      }

      if (snap.state === 'JOB_STATE_RUNNING' || snap.state === 'JOB_STATE_UPDATING') {
        this.db.updateJob(job.id, { status: 'running', remoteState: snap.state });
        this.db.updateRecording(job.recordingId, { status: 'batch_running' });
        return;
      }

      if (
        snap.state === 'JOB_STATE_SUCCEEDED' ||
        snap.state === 'JOB_STATE_PARTIALLY_SUCCEEDED'
      ) {
        const segMap = new Map(segments.map((s) => [s.segmentIndex, s]));
        const outputs: Array<{ segment: RecordingSegmentRecord; output: GeminiSegmentOutput }> = [];
        const itemErrors: string[] = [];
        let totalUsd = 0;

        const thinkingLevel = this.resolveThinkingLevel(job);
        const { effectiveLevel } = buildThinkingConfigForModel(job.model, thinkingLevel);
        for (const res of snap.transcriptionResults ?? []) {
          if (res.error || !res.output) {
            itemErrors.push(`segment ${res.segmentIndex}: ${res.error ?? 'empty output'}`);
            continue;
          }
          const seg = segMap.get(res.segmentIndex);
          if (!seg) continue;
          outputs.push({ segment: seg, output: res.output });
          if (res.usage) {
            totalUsd += this.recordGenerativeUsage(
              job.recordingId,
              job.id,
              job.model,
              'batch',
              'transcribe_batch',
              res.usage,
              { thinkingLevel: effectiveLevel },
            );
          }
        }

        await this.cleanupRemoteFiles(job.remoteFileNames);
        for (const s of segments) {
          this.db.updateSegmentRemoteFile(s.id, null, null);
        }

        if (outputs.length === 0) {
          throw new Error(
            `Batch succeeded with zero valid segment outputs: ${itemErrors.join('; ') || 'unknown'}`,
          );
        }

        const { chunkCount, embedJobId } = this.applyTranscriptionResults(
          job.recordingId,
          outputs,
          'batch',
          { model: job.model, thinkingLevel: effectiveLevel },
        );

        this.db.updateJob(job.id, {
          status: 'succeeded',
          remoteState: snap.state,
          remoteFileNames: [],
          resultMeta: {
            segmentCount: outputs.length,
            chunkCount,
            embedJobId,
            thinkingLevel: effectiveLevel,
            ...(typeof job.payload.glossaryEntries === 'number'
              ? { glossaryEntries: job.payload.glossaryEntries }
              : {}),
            itemErrors,
            estimatedUsd: Number(totalUsd.toFixed(6)),
          },
          completedAt: nowIso(),
        });
        return;
      }

      // FAILED / EXPIRED / CANCELLED
      await this.cleanupRemoteFiles(job.remoteFileNames);
      for (const s of segments) {
        this.db.updateSegmentRemoteFile(s.id, null, null);
      }

      if (snap.state === 'JOB_STATE_CANCELLED') {
        this.db.updateJob(job.id, {
          status: 'cancelled',
          remoteState: snap.state,
          remoteFileNames: [],
          errorMessage: snap.errorMessage ?? 'Batch job cancelled',
          completedAt: nowIso(),
        });
        this.db.updateRecording(job.recordingId, {
          status: 'failed',
          errorMessage: snap.errorMessage ?? 'Batch job cancelled',
        });
        return;
      }

      if (snap.state === 'JOB_STATE_EXPIRED') {
        this.handleJobError(
          job,
          new Error(snap.errorMessage ?? 'Gemini Batch job expired (48h TTL)'),
          true,
        );
        const latest = this.db.getJobById(job.id);
        if (latest?.status === 'failed') {
          this.db.updateJob(job.id, { status: 'expired', remoteState: snap.state, remoteFileNames: [] });
        }
        return;
      }

      this.handleJobError(
        job,
        new Error(snap.errorMessage ?? `Gemini Batch job failed (${snap.state})`),
        true,
      );
    } catch (err) {
      this.handleJobError(job, err, true);
    }
  }

  async runTextEmbeddingInstantJob(job: JobRecord): Promise<void> {
    this.db.updateJob(job.id, {
      status: 'running',
      attemptCount: job.attemptCount + 1,
      errorMessage: null,
    });

    try {
      const chunks = this.db.getTextSearchChunks(job.recordingId);
      if (chunks.length === 0) {
        this.db.updateJob(job.id, { status: 'succeeded', completedAt: nowIso() });
        return;
      }

      const { embeddings, usage } = await this.gemini.embedTextsInstant({
        model: job.model,
        texts: chunks.map((c) => c.text),
        taskType: 'RETRIEVAL_DOCUMENT',
        outputDimensionality: this.config.embeddingDimensions,
      });

      this.db.upsertEmbeddings(
        chunks.map((c, idx) => ({
          chunkId: c.id,
          recordingId: job.recordingId,
          modality: 'text' as const,
          model: job.model,
          vector: embeddings[idx],
        })),
      );

      const estimatedUsd = calculateUsageCostUsd({
        model: job.model,
        mode: 'instant',
        modality: 'text',
        inputTokens: usage.inputTokens,
      });

      this.db.recordUsage({
        recordingId: job.recordingId,
        jobId: job.id,
        model: job.model,
        mode: 'instant',
        modality: 'text',
        operation: 'embed_text_instant',
        inputTokens: usage.inputTokens,
        outputTokens: 0,
        thoughtTokens: 0,
        cachedTokens: 0,
        totalTokens: usage.totalTokens,
        estimatedUsd,
      });

      this.db.updateJob(job.id, {
        status: 'succeeded',
        remoteState: 'STANDARD_SUCCEEDED',
        resultMeta: { embeddedChunks: chunks.length, estimatedUsd },
        completedAt: nowIso(),
      });
    } catch (err) {
      this.handleJobError(job, err, false);
    }
  }

  async submitTextEmbeddingBatchJob(job: JobRecord): Promise<void> {
    try {
      const chunks = this.db.getTextSearchChunks(job.recordingId);
      if (chunks.length === 0) {
        this.db.updateJob(job.id, { status: 'succeeded', completedAt: nowIso() });
        return;
      }

      const created = await this.gemini.createEmbeddingBatch({
        model: job.model,
        displayName: `kikitsugi-embed-${job.recordingId}`,
        texts: chunks.map((c) => c.text),
        taskType: 'RETRIEVAL_DOCUMENT',
        outputDimensionality: this.config.embeddingDimensions,
      });

      this.db.updateJob(job.id, {
        status: 'submitted',
        remoteJobName: created.jobName,
        remoteState: created.state,
        payload: {
          ...job.payload,
          chunkIds: chunks.map((c) => c.id),
        },
        errorMessage: null,
        nextRetryAt: null,
      });
    } catch (err) {
      this.handleJobError(job, err, false);
    }
  }

  async pollTextEmbeddingBatchJob(job: JobRecord): Promise<void> {
    if (!job.remoteJobName) {
      this.db.updateJob(job.id, { status: 'pending' });
      return;
    }

    try {
      const chunks = this.db.getTextSearchChunks(job.recordingId);
      const chunkMap = new Map(chunks.map((c) => [c.id, c]));
      const chunkIds = Array.isArray(job.payload.chunkIds)
        ? (job.payload.chunkIds as number[])
        : chunks.map((c) => c.id);

      const fallbackTexts = chunkIds.map((id) => chunkMap.get(id)?.text ?? '');
      const snap = await this.gemini.getEmbeddingBatchJob(job.remoteJobName, fallbackTexts);

      if (
        snap.state === 'JOB_STATE_PENDING' ||
        snap.state === 'JOB_STATE_QUEUED' ||
        snap.state === 'JOB_STATE_UNSPECIFIED'
      ) {
        this.db.updateJob(job.id, { status: 'submitted', remoteState: snap.state });
        return;
      }

      if (snap.state === 'JOB_STATE_RUNNING' || snap.state === 'JOB_STATE_UPDATING') {
        this.db.updateJob(job.id, { status: 'running', remoteState: snap.state });
        return;
      }

      if (
        snap.state === 'JOB_STATE_SUCCEEDED' ||
        snap.state === 'JOB_STATE_PARTIALLY_SUCCEEDED'
      ) {
        const upserts: Array<{
          chunkId: number;
          recordingId: string;
          modality: 'text';
          model: string;
          vector: number[];
        }> = [];
        let totalTokens = 0;

        for (const item of snap.embeddingResults ?? []) {
          const chunkId = chunkIds[item.index];
          if (!chunkId || !item.values || item.error) continue;
          upserts.push({
            chunkId,
            recordingId: job.recordingId,
            modality: 'text',
            model: job.model,
            vector: item.values,
          });
          totalTokens += item.tokenCount;
        }

        this.db.upsertEmbeddings(upserts);

        const estimatedUsd = calculateUsageCostUsd({
          model: job.model,
          mode: 'batch',
          modality: 'text',
          inputTokens: totalTokens,
        });

        this.db.recordUsage({
          recordingId: job.recordingId,
          jobId: job.id,
          model: job.model,
          mode: 'batch',
          modality: 'text',
          operation: 'embed_text_batch',
          inputTokens: totalTokens,
          outputTokens: 0,
          thoughtTokens: 0,
          cachedTokens: 0,
          totalTokens,
          estimatedUsd,
        });

        this.db.updateJob(job.id, {
          status: 'succeeded',
          remoteState: snap.state,
          resultMeta: { embeddedChunks: upserts.length, estimatedUsd },
          completedAt: nowIso(),
        });
        return;
      }

      this.handleJobError(
        job,
        new Error(snap.errorMessage ?? `Batch embedding job ended with ${snap.state}`),
        false,
      );
    } catch (err) {
      this.handleJobError(job, err, false);
    }
  }

  /**
   * Opt-in audio-native embedding using Gemini Embedding 2 on explicitly selected clips (<= 180s).
   * NEVER invoked automatically on raw full recordings.
   */
  async embedAudioClip(
    recordingId: string,
    options: { startSec: number; endSec: number; label?: string },
  ): Promise<{ clip: AudioClipEmbeddingInfo; estimatedUsd: number; tokens: number }> {
    const rec = this.db.getRecordingById(recordingId);
    if (!rec) throw new Error(`Recording not found: ${recordingId}`);

    const sourceAudio = rec.playbackPath || rec.originalPath;
    if (!sourceAudio || !fs.existsSync(sourceAudio)) {
      throw new Error('No audio file available for this recording');
    }

    const startMs = Math.max(0, Math.round(options.startSec * 1000));
    const endMs = Math.round(options.endSec * 1000);
    if (endMs <= startMs) {
      throw new Error('endSec must be greater than startSec');
    }
    if (endMs - startMs > MAX_AUDIO_EMBED_CLIP_MS) {
      throw new Error('Audio clip for audio-native embedding must be 180 seconds or shorter');
    }

    const job = this.db.createJob({
      recordingId,
      kind: 'audio_embed',
      mode: 'instant',
      model: this.config.embeddingModel,
      status: 'running',
      payload: { startMs, endMs, label: options.label ?? '' },
    });

    const clipPath = path.join(
      this.config.workDir,
      `audio_embed_${recordingId}_${Date.now()}.mp3`,
    );

    try {
      const { durationMs, mimeType } = await extractAudioClip(
        sourceAudio,
        startMs,
        endMs,
        clipPath,
      );

      const { embedding, usage } = await this.gemini.embedAudioClipInstant({
        model: this.config.embeddingModel,
        audioPath: clipPath,
        mimeType,
        outputDimensionality: this.config.embeddingDimensions,
        durationMs,
      });

      const estimatedUsd = calculateUsageCostUsd({
        model: this.config.embeddingModel,
        mode: 'instant',
        modality: 'audio',
        inputTokens: usage.inputTokens,
      });

      this.db.recordUsage({
        recordingId,
        jobId: job.id,
        model: this.config.embeddingModel,
        mode: 'instant',
        modality: 'audio',
        operation: 'embed_audio_clip',
        inputTokens: usage.inputTokens,
        outputTokens: 0,
        thoughtTokens: 0,
        cachedTokens: 0,
        totalTokens: usage.totalTokens,
        estimatedUsd,
        metadata: { startMs, endMs, durationMs },
      });

      const label =
        options.label?.trim() ||
        `音声ハイライト (${(startMs / 1000).toFixed(1)}s - ${(endMs / 1000).toFixed(1)}s)`;

      const clip = this.db.addAudioClipEmbedding({
        recordingId,
        startMs,
        endMs,
        label,
        model: this.config.embeddingModel,
        vector: embedding,
      });

      this.db.updateJob(job.id, {
        status: 'succeeded',
        remoteState: 'STANDARD_SUCCEEDED',
        resultMeta: { clipId: clip.id, durationMs, estimatedUsd },
        completedAt: nowIso(),
      });

      return { clip, estimatedUsd, tokens: usage.inputTokens };
    } catch (err) {
      this.handleJobError(job, err, false);
      throw err;
    } finally {
      await fs.promises.unlink(clipPath).catch(() => {});
    }
  }

  /**
   * Hybrid semantic (Gemini Embedding 2) + SQLite FTS5 keyword search.
   */
  async searchHybrid(
    query: string,
    options: {
      mode?: 'hybrid' | 'fts' | 'vector';
      limit?: number;
      recordingId?: string;
      includeAudioEmbeddings?: boolean;
    } = {},
  ): Promise<{ hits: SearchHit[]; usedVector: boolean }> {
    const mode = options.mode ?? 'hybrid';
    let queryVector: number[] | null = null;

    if (query.trim() && mode !== 'fts' && this.gemini.isConfigured()) {
      try {
        const { embeddings, usage } = await this.gemini.embedTextsInstant({
          model: this.config.embeddingModel,
          texts: [query.trim()],
          taskType: 'RETRIEVAL_QUERY',
          outputDimensionality: this.config.embeddingDimensions,
        });
        queryVector = embeddings[0] ?? null;

        const estimatedUsd = calculateUsageCostUsd({
          model: this.config.embeddingModel,
          mode: 'instant',
          modality: 'text',
          inputTokens: usage.inputTokens,
        });
        this.db.recordUsage({
          model: this.config.embeddingModel,
          mode: 'instant',
          modality: 'text',
          operation: 'embed_search_query',
          inputTokens: usage.inputTokens,
          outputTokens: 0,
          thoughtTokens: 0,
          cachedTokens: 0,
          totalTokens: usage.totalTokens,
          estimatedUsd,
        });
      } catch (err) {
        if (mode === 'vector') throw err;
        // Fall back to FTS5 if vector embedding fails during hybrid search
        queryVector = null;
      }
    }

    const hits = this.db.search({
      query,
      queryVector,
      mode: queryVector ? mode : mode === 'vector' ? 'vector' : 'fts',
      limit: options.limit,
      recordingId: options.recordingId,
      includeAudioEmbeddings: options.includeAudioEmbeddings,
    });

    return { hits, usedVector: queryVector !== null };
  }
}
