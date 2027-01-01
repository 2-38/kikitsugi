import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { loadConfig } from '../src/config.ts';
import { KikitsugiDb } from '../src/db/database.ts';
import type { BatchJobSnapshot, GeminiClientInterface } from '../src/gemini/client.ts';
import {
  importPlaudItems,
  loadPlaudExportDirectory,
  loadPlaudManifestFile,
  upgradeExistingRecordingsBatch,
} from '../src/pipeline/plaud.ts';
import { KikitsugiWorker } from '../src/pipeline/worker.ts';
import { createApp } from '../src/server/app.ts';
import type { GeminiSegmentOutput, PlaudImportItem } from '../src/types.ts';
import { review, scan } from '../examples/follow-up.mjs';

const execFileAsync = promisify(execFile);

describe('Plaud migration importer', () => {
  it('idempotently imports JSON manifest with existing transcripts ($0) and audio URLs for Batch queue', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vl-plaud-'));
    const dataDir = path.join(tmpDir, 'data');
    const configPath = path.join(tmpDir, 'config.json');
    const config = loadConfig({ dataDir, configPath, geminiApiKey: null });
    const db = new KikitsugiDb(config.dbPath);

    // Prepare a real tiny WAV file and serve it over localhost to simulate Plaud presigned_url
    const sampleWav = path.join(tmpDir, 'plaud_sample.wav');
    await execFileAsync('ffmpeg', [
      '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', sampleWav,
    ]);
    const wavBytes = await fs.promises.readFile(sampleWav);

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      res.end(wavBytes);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const manifestPath = path.join(tmpDir, 'manifest.json');
      await fs.promises.writeFile(
        manifestPath,
        JSON.stringify({
          items: [
            {
              external_id: 'plaud_001',
              title: '週次定例メモ',
              recorded_at: '2026-12-01T10:00:00Z',
              duration_ms: 180_000,
              existing_transcript:
                '[00:05] 話者A: 来月の予算を確認しました。\n[00:18] 話者B: 問題ありません。',
              existing_note: '# 要点\n予算承認済み。',
              tags: ['予算', '定例'],
            },
            {
              external_id: 'plaud_002',
              title: '音声再解析対象',
              recorded_at: '2026-12-02T11:00:00Z',
              presigned_url: `http://127.0.0.1:${port}/audio/plaud_002.wav`,
              existing_transcript: [
                { start_sec: 0, end_sec: 2, speaker: '話者A', text: '旧テキスト' },
              ],
            },
          ],
        }),
      );

      const items = await loadPlaudManifestFile(manifestPath);

      // 1. Index existing item at $0 cost
      const res1 = await importPlaudItems({ config, db }, [items[0]], {
        mode: 'index_existing',
      });
      assert.equal(res1.created, 1);
      assert.equal(res1.failed, 0);

      // Verify transcript & note immediately searchable via FTS5
      const hits = db.search({ query: '予算承認', mode: 'fts' });
      assert.equal(hits.length, 1);
      const rec1 = db.getRecordingByExternalId('plaud', 'plaud_001')!;
      assert.equal(rec1.status, 'completed');
      assert.equal(db.getTranscript(rec1.id).length, 2);
      assert.equal(db.getTranscript(rec1.id)[0].startMs, 5_000);
      assert.equal(db.listUsageLogs(10).length, 0);

      // Re-importing same external_id is strictly idempotent
      const res1Dup = await importPlaudItems({ config, db }, [items[0]], {
        mode: 'index_existing',
      });
      assert.equal(res1Dup.created, 0);
      assert.equal(res1Dup.skipped, 1);
      assert.equal(db.countRecordings(), 1);

      // 2. Import item with presigned_url in queue_batch mode
      const res2 = await importPlaudItems({ config, db }, [items[1]], {
        mode: 'queue_batch',
      });
      assert.equal(res2.created, 1);
      assert.ok(res2.results[0].jobId);
      const rec2 = db.getRecordingByExternalId('plaud', 'plaud_002')!;
      assert.equal(rec2.status, 'queued');
      assert.ok(rec2.playbackPath && fs.existsSync(rec2.playbackPath));
      assert.equal(db.getSegments(rec2.id).length, 1);
      assert.equal(db.listJobsByRecording(rec2.id)[0].kind, 'transcribe_batch');

      // Re-running queue_batch is idempotent
      const res2Dup = await importPlaudItems({ config, db }, [items[1]], {
        mode: 'queue_batch',
      });
      assert.equal(res2Dup.skipped, 1);

      // 3. Local Plaud export directory discovery (audio + txt + md + json)
      const exportDir = path.join(tmpDir, 'plaud_export');
      await fs.promises.mkdir(exportDir, { recursive: true });
      await fs.promises.copyFile(sampleWav, path.join(exportDir, '2026-12-03_meeting.wav'));
      await fs.promises.writeFile(
        path.join(exportDir, '2026-12-03_meeting_transcript.txt'),
        '[00:01] 話者A: エクスポートテストです。',
      );
      await fs.promises.writeFile(
        path.join(exportDir, '2026-12-03_meeting_summary.md'),
        '## サマリー\nテスト会議のメモ。',
      );
      await fs.promises.writeFile(
        path.join(exportDir, '2026-12-03_meeting.json'),
        JSON.stringify({ id: 'plaud_dir_003', title: 'ディレクトリ移行テスト' }),
      );

      const dirItems = await loadPlaudExportDirectory(exportDir);
      assert.equal(dirItems.length, 1);
      assert.equal(dirItems[0].external_id, 'plaud_dir_003');
      assert.equal(dirItems[0].title, 'ディレクトリ移行テスト');
      assert.ok(dirItems[0].audio_path?.endsWith('.wav'));
      assert.ok(String(dirItems[0].existing_transcript).includes('エクスポートテスト'));
      assert.ok(dirItems[0].existing_note?.includes('テスト会議'));

      const res3 = await importPlaudItems({ config, db }, dirItems, { mode: 'index_existing' });
      assert.equal(res3.created, 1);

      // 4. Verify plaud-status sync tracking reports exact stages & external_ids
      const syncStatus = db.getPlaudSyncStatus();
      assert.equal(syncStatus.total, 3);
      assert.equal(syncStatus.counts.indexed_existing, 2);
      assert.equal(syncStatus.counts.queued_batch, 1);
      assert.equal(syncStatus.upgradeableCount, 1); // plaud_dir_003 has audio; plaud_001 has no audio
      assert.deepEqual(
        syncStatus.externalIds.sort(),
        ['plaud_001', 'plaud_002', 'plaud_dir_003'],
      );
    } finally {
      server.close();
      db.close();
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports 2-stage Plaud migration (index-existing + embed -> budget-guarded upgrade-batch) while preserving original Plaud transcript/note', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vl-plaud-2stage-'));
    const dataDir = path.join(tmpDir, 'data');
    const configPath = path.join(tmpDir, 'config.json');
    const config = loadConfig({ dataDir, configPath, geminiApiKey: 'test-key' });
    config.embeddingDimensions = 8;
    const db = new KikitsugiDb(config.dbPath);

    const sampleWav = path.join(tmpDir, 'car.wav');
    await execFileAsync('ffmpeg', [
      '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', sampleWav,
    ]);

    const mockOutput: GeminiSegmentOutput = {
      title: 'Neon再解析タイトル',
      summary: 'Gemini 4 Neonで高精度に再解析された車内会話です。',
      transcript: [
        { start_sec: 0.2, end_sec: 1.8, speaker: '話者A', text: '鹿じゃない？道の駅米沢は開いてるかな。' },
      ],
      insights: {
        atmosphere_tone: '和やかなドライブ会話',
        inferred_setting: {
          description: '走行中の車内（推定）',
          cues: ['ロードノイズ'],
          confidence: 'high',
        },
        decisions: ['道の駅に立ち寄る'],
        action_items: [],
        schedule_candidates: [],
        topics: ['米沢', '道の駅'],
      },
    };

    const mockGemini: GeminiClientInterface = {
      isConfigured: () => true,
      async uploadFile(_fp, mimeType) {
        return { name: 'files/up_1', uri: 'https://example.invalid/files/up_1', mimeType };
      },
      async deleteFile() {},
      async generateSegmentInstant() {
        return {
          output: mockOutput,
          usage: { inputTokens: 1000, outputTokens: 200, thoughtTokens: 100, cachedTokens: 0, totalTokens: 1300 },
        };
      },
      async createTranscriptionBatch() {
        return { jobName: 'batches/up_tx_1', state: 'JOB_STATE_PENDING' };
      },
      async getTranscriptionBatchJob(jobName, segIndices): Promise<BatchJobSnapshot> {
        return {
          name: jobName,
          state: 'JOB_STATE_SUCCEEDED',
          errorMessage: null,
          transcriptionResults: segIndices.map((segIdx, idx) => ({
            index: idx,
            segmentIndex: segIdx,
            output: mockOutput,
            usage: { inputTokens: 1000, outputTokens: 200, thoughtTokens: 100, cachedTokens: 0, totalTokens: 1300 },
          })),
        };
      },
      async embedTextsInstant(params) {
        return {
          embeddings: params.texts.map(() => Array(params.outputDimensionality).fill(0.5)),
          usage: { inputTokens: 100, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 100 },
        };
      },
      async createEmbeddingBatch() {
        return { jobName: 'batches/up_emb_1', state: 'JOB_STATE_PENDING' };
      },
      async getEmbeddingBatchJob(jobName, fallbackTexts = []): Promise<BatchJobSnapshot> {
        return {
          name: jobName,
          state: 'JOB_STATE_SUCCEEDED',
          errorMessage: null,
          embeddingResults: fallbackTexts.map((_, idx) => ({
            index: idx,
            values: Array(8).fill(0.5),
            tokenCount: 40,
          })),
        };
      },
      async embedAudioClipInstant(params) {
        return {
          embedding: Array(params.outputDimensionality).fill(0.5),
          usage: { inputTokens: 100, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 100 },
        };
      },
    };

    const worker = new KikitsugiWorker({ config, db, gemini: mockGemini, logger: () => {} });
    const app = createApp({ config, db, gemini: mockGemini, worker });

    try {
      // Stage 1: index-existing 2 Plaud recordings (older + newer) with audio + existing Plaud transcript/note
      const stage1 = await importPlaudItems(
        { config, db, worker },
        [
          {
            external_id: 'plaud_old',
            title: '古いPlaud録音',
            recorded_at: '2026-12-01T08:00:00Z',
            audio_path: sampleWav,
            existing_transcript: '[00:01] 話者A: 古い誤変換テキストです。',
            existing_note: '旧Plaud要約メモ（古い）',
          },
          {
            external_id: 'plaud_new',
            title: '新しいPlaud録音',
            recorded_at: '2026-12-20T08:00:00Z',
            audio_path: sampleWav,
            existing_transcript: '[00:01] 話者A: 新しい誤変換テキスト（Plaud版）。',
            existing_note: '旧Plaud要約メモ（新しい）',
          },
        ],
        { mode: 'index_existing', embedExisting: true },
      );

      assert.equal(stage1.created, 2);
      // Both automatically queued gemini-embedding-2 text embedding jobs in Stage 1!
      assert.ok(stage1.results.every((r) => Boolean(r.jobId)));

      // Check GET /api/plaud/synced
      const syncedRes = await app.request('/api/plaud/synced', {
        headers: { Authorization: `Bearer ${config.apiToken}` },
      });
      assert.equal(syncedRes.status, 200);
      const syncedJson = (await syncedRes.json()) as {
        total: number;
        counts: Record<string, number>;
        upgradeableCount: number;
        externalIds: string[];
      };
      assert.equal(syncedJson.total, 2);
      assert.equal(syncedJson.counts.indexed_existing, 2);
      assert.equal(syncedJson.upgradeableCount, 2);

      // Budget guardrail: if monthly spent is already $79.999 and cap is $80.00, 0 items are queued
      db.recordUsage({
        model: 'gemini-4-neon',
        mode: 'batch',
        modality: 'audio',
        operation: 'prior_usage',
        inputTokens: 1000,
        outputTokens: 1000,
        thoughtTokens: 0,
        cachedTokens: 0,
        totalTokens: 2000,
        estimatedUsd: 79.9999,
      });

      const blockedDry = await upgradeExistingRecordingsBatch(
        { config, db, worker },
        { limit: 2, maxMonthlyUsd: 80, source: 'plaud', dryRun: true },
      );
      assert.equal(blockedDry.queuedCount, 0);
      assert.equal(blockedDry.skippedBudgetCount, 2);

      // Stage 2 via POST /api/jobs/upgrade-batch with higher budget & limit=1 -> picks NEWEST first (plaud_new)
      const upRes = await app.request('/api/jobs/upgrade-batch', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          limit: 1,
          maxMonthlyUsd: 90,
          source: 'plaud',
          model: 'gemini-4-neon',
          thinkingLevel: 'low',
          submitNow: false,
        }),
      });
      assert.equal(upRes.status, 200);
      const upJson = (await upRes.json()) as {
        queuedCount: number;
        queued: Array<{ externalId: string; recordingId: string }>;
      };
      assert.equal(upJson.queuedCount, 1);
      assert.equal(upJson.queued[0].externalId, 'plaud_new');

      const newRecId = upJson.queued[0].recordingId;
      // Stage is now queued_batch for plaud_new and still indexed_existing for plaud_old
      const midSync = db.getPlaudSyncStatus();
      assert.equal(midSync.counts.queued_batch, 1);
      assert.equal(midSync.counts.indexed_existing, 1);

      // Run worker ticks to submit & complete Neon Batch upgrade + embedding
      await worker.tick(); // submit batch + submit Stage1 embed jobs
      await worker.tick(); // poll batch -> SUCCEEDED -> upgrades transcript & queues new embed

      const afterSync = db.getPlaudSyncStatus();
      assert.equal(afterSync.counts.completed_neon, 1);
      assert.equal(afterSync.counts.indexed_existing, 1);

      // Active transcript & FTS5 search now return upgraded Neon text
      const detail = db.getRecordingDetail(newRecId)!;
      assert.equal(detail.title, 'Neon再解析タイトル');
      assert.ok(detail.transcript[0].text.includes('鹿じゃない？'));
      assert.ok(detail.insights?.existingNote?.includes('旧Plaud要約メモ（新しい）'));

      // Original Plaud transcript & note are preserved intact in recording_backups!
      assert.equal(detail.backups.length, 1);
      assert.equal(detail.backups[0].backupKind, 'plaud_original');
      assert.equal(detail.backups[0].title, '新しいPlaud録音');
      assert.ok(detail.backups[0].transcript[0].text.includes('新しい誤変換テキスト'));
      assert.ok(detail.backups[0].existingNote?.includes('旧Plaud要約メモ（新しい）'));

      // FTS5 search finds the upgraded Neon text
      const neonHits = db.search({ query: '道の駅米沢', mode: 'fts' });
      assert.ok(neonHits.some((h) => h.recordingId === newRecId));

      // Regression test 1: Concurrent upgrade-batch calls on remaining plaud_old must not double-queue
      const [c1, c2] = await Promise.all([
        upgradeExistingRecordingsBatch(
          { config, db, worker },
          { limit: 5, maxMonthlyUsd: 95, source: 'plaud', submitNow: false },
        ),
        upgradeExistingRecordingsBatch(
          { config, db, worker },
          { limit: 5, maxMonthlyUsd: 95, source: 'plaud', submitNow: false },
        ),
      ]);
      assert.equal(c1.queuedCount + c2.queuedCount, 1);
      const oldRec = db.getRecordingByExternalId('plaud', 'plaud_old')!;
      const oldTxJobs = db
        .listJobsByRecording(oldRec.id)
        .filter((j) => j.kind === 'transcribe_batch');
      assert.equal(oldTxJobs.length, 1);

      // Regression test 2: Note-only initial Plaud import followed by transcript in a later index_existing import
      // must supplement the plaud_original backup so a subsequent Gemini upgrade preserves the transcript!
      await importPlaudItems(
        { config, db, worker },
        [
          {
            external_id: 'plaud_late_tx',
            title: '遅延書き起こしPlaud',
            recorded_at: '2026-12-25T08:00:00Z',
            audio_path: sampleWav,
            existing_note: '先に届いたPlaudメモ',
          },
        ],
        { mode: 'index_existing', embedExisting: false },
      );
      await importPlaudItems(
        { config, db, worker },
        [
          {
            external_id: 'plaud_late_tx',
            existing_transcript: '[00:01] 話者A: 後から届いたPlaud文字起こし',
          },
        ],
        { mode: 'index_existing', embedExisting: false },
      );
      const lateRec = db.getRecordingByExternalId('plaud', 'plaud_late_tx')!;
      const lateBackups = db.getRecordingBackups(lateRec.id, 'plaud_original');
      assert.equal(lateBackups.length, 1);
      assert.equal(lateBackups[0].existingNote, '先に届いたPlaudメモ');
      assert.equal(lateBackups[0].transcript.length, 1);
      assert.ok(lateBackups[0].transcript[0].text.includes('後から届いたPlaud文字起こし'));
    } finally {
      db.close();
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

it('preserves search vectors and reviewed follow-ups on unchanged transcript imports', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kikitsugi-reimport-'));
  const config = loadConfig({
    dataDir: path.join(dir, 'data'),
    configPath: path.join(dir, 'config.json'),
    geminiApiKey: null,
    readEnvironment: false,
  });
  const db = new KikitsugiDb(config.dbPath);
  try {
    const audioPath = path.join(dir, 'synthetic.wav');
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', audioPath,
    ]);
    const base = { external_id: 'synthetic-reimport', title: '合成録音' };
    const reimport = (transcript: PlaudImportItem['existing_transcript']) =>
      importPlaudItems({ config, db }, [{ ...base, existing_transcript: transcript }], {
        mode: 'index_existing',
      });
    const initial = await importPlaudItems({ config, db }, [{
      ...base, audio_path: audioPath, existing_transcript: [],
    }], { mode: 'index_existing' });
    assert.equal(initial.created, 1);
    const id = initial.results[0].recordingId;
    assert.ok(id);
    const state = path.join(dir, 'follow-up.sqlite');

    const embed = () => {
      const chunks = db.getTextSearchChunks(id);
      assert.ok(chunks.length);
      db.upsertEmbeddings(chunks.map((chunk) => ({
        chunkId: chunk.id, recordingId: id, modality: 'text', model: 'synthetic', vector: [1, 0],
      })));
      return chunks;
    };
    const vectorHits = () => db.search({
      query: '', queryVector: [1, 0], recordingId: id, mode: 'vector',
    });
    const firstChunks = embed();
    assert.deepEqual(scan(config.dbPath, state), []);
    for (const empty of [[], ' \t\n ', [{ text: '  ' }]]) {
      assert.equal((await reimport(empty)).skipped, 1);
      assert.deepEqual(db.getTextSearchChunks(id), firstChunks);
      assert.equal(vectorHits().length, firstChunks.length);
      assert.deepEqual(scan(config.dbPath, state), []);
    }

    const transcript = [{ start_ms: 400, end_ms: 1100, speaker: 'A', text: '私が棚の寸法を確認します。' }];
    assert.equal((await reimport(transcript)).updated, 1);
    assert.equal(db.getTranscript(id)[0].text, transcript[0].text);
    assert.equal(vectorHits().length, 0);
    const [candidate] = scan(config.dbPath, state);
    assert.equal(candidate.evidence.start_ms, 400);
    review(state, candidate.id, 'edit', '棚の内寸を確認する');
    const reviewed = review(state, candidate.id, 'done');
    const updatedChunks = embed();

    for (const unchanged of [[], ' \n ', transcript]) {
      assert.equal((await reimport(unchanged)).skipped, 1);
      assert.equal(db.getTranscript(id)[0].text, transcript[0].text);
      assert.deepEqual(db.getTextSearchChunks(id), updatedChunks);
      assert.equal(vectorHits().length, updatedChunks.length);
      assert.deepEqual(scan(config.dbPath, state), reviewed);
    }
  } finally {
    db.close();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});
