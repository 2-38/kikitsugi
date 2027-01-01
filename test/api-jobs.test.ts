import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { loadConfig, redactSecrets } from '../src/config.ts';
import { KikitsugiDb } from '../src/db/database.ts';
import {
  buildThinkingConfigForModel,
  type BatchJobSnapshot,
  type GeminiClientInterface,
  type TokenUsage,
} from '../src/gemini/client.ts';
import { ingestAudioFile } from '../src/pipeline/ingest.ts';
import { KikitsugiWorker } from '../src/pipeline/worker.ts';
import { calculateUsageCostUsd, estimateTranscriptionCostUsd } from '../src/pricing.ts';
import { createApp } from '../src/server/app.ts';
import { startServer } from '../src/server/main.ts';
import { renderWebUiHtml } from '../src/server/ui.ts';
import type { GeminiSegmentOutput, ThinkingLevelOption } from '../src/types.ts';

const execFileAsync = promisify(execFile);

class MockGeminiClient implements GeminiClientInterface {
  uploadedFiles: string[] = [];
  deletedFiles: string[] = [];
  batchStateQueue: string[] = ['JOB_STATE_PENDING', 'JOB_STATE_RUNNING', 'JOB_STATE_SUCCEEDED'];
  embedBatchStateQueue: string[] = ['JOB_STATE_SUCCEEDED'];
  failBatchWithState: string | null = null;
  lastInstantThinkingLevel: ThinkingLevelOption | undefined;
  lastBatchThinkingLevel: ThinkingLevelOption | undefined;
  lastBatchModel: string | undefined;

  isConfigured(): boolean {
    return true;
  }

  async uploadFile(filePath: string, mimeType: string) {
    const id = `files/mock_${this.uploadedFiles.length + 1}`;
    this.uploadedFiles.push(id);
    return { name: id, uri: `https://generativelanguage.googleapis.com/v1beta/${id}`, mimeType };
  }

  async deleteFile(name: string): Promise<void> {
    this.deletedFiles.push(name);
  }

  private sampleOutput(): GeminiSegmentOutput {
    return {
      title: 'テスト音声メモ',
      summary: '架空の作業記録です。',
      transcript: [
        { start_sec: 0.2, end_sec: 1.8, speaker: '話者A', text: '明日の午後3時にミーティングを入れましょう。' },
      ],
      insights: {
        atmosphere_tone: '明瞭で落ち着いたトーン',
        inferred_setting: {
          description: '静かな室内（推定）',
          cues: ['環境雑音なし'],
          confidence: 'high',
        },
        decisions: ['明日15時に実施する'],
        action_items: [{ task: '招待リンク送信', owner: '話者A', due_hint: '今日中' }],
        schedule_candidates: [
          { title: 'ミーティング', datetime_hint: '明日15時', details: null, source_sec: 0.5 },
        ],
        topics: ['ミーティング', '予定'],
      },
    };
  }

  private sampleUsage(): TokenUsage {
    return {
      inputTokens: 1_000,
      outputTokens: 300,
      thoughtTokens: 200,
      cachedTokens: 0,
      totalTokens: 1_500,
    };
  }

  async generateSegmentInstant(params: { thinkingLevel?: ThinkingLevelOption }) {
    this.lastInstantThinkingLevel = params.thinkingLevel;
    return { output: this.sampleOutput(), usage: this.sampleUsage() };
  }

  async createTranscriptionBatch(params: { model: string; thinkingLevel?: ThinkingLevelOption }) {
    this.lastBatchModel = params.model;
    this.lastBatchThinkingLevel = params.thinkingLevel;
    return { jobName: 'batches/mock_transcribe_1', state: 'JOB_STATE_PENDING' };
  }

  async getTranscriptionBatchJob(jobName: string, segmentIndices: number[]): Promise<BatchJobSnapshot> {
    if (this.failBatchWithState) {
      return {
        name: jobName,
        state: this.failBatchWithState,
        errorMessage: `Simulated ${this.failBatchWithState}`,
      };
    }
    const nextState = this.batchStateQueue.shift() ?? 'JOB_STATE_SUCCEEDED';
    if (nextState !== 'JOB_STATE_SUCCEEDED') {
      return { name: jobName, state: nextState, errorMessage: null };
    }
    return {
      name: jobName,
      state: 'JOB_STATE_SUCCEEDED',
      errorMessage: null,
      transcriptionResults: segmentIndices.map((segIdx, idx) => ({
        index: idx,
        segmentIndex: segIdx,
        output: this.sampleOutput(),
        usage: this.sampleUsage(),
      })),
    };
  }

  async embedTextsInstant(params: { texts: string[]; outputDimensionality: number }) {
    const dim = params.outputDimensionality;
    return {
      embeddings: params.texts.map((_, i) =>
        Array.from({ length: dim }, (__, d) => (d === i % 4 ? 1 : 0.01)),
      ),
      usage: {
        inputTokens: params.texts.length * 40,
        outputTokens: 0,
        thoughtTokens: 0,
        cachedTokens: 0,
        totalTokens: params.texts.length * 40,
      },
    };
  }

  async createEmbeddingBatch() {
    return { jobName: 'batches/mock_embed_1', state: 'JOB_STATE_PENDING' };
  }

  async getEmbeddingBatchJob(jobName: string, fallbackTexts: string[] = []): Promise<BatchJobSnapshot> {
    const nextState = this.embedBatchStateQueue.shift() ?? 'JOB_STATE_SUCCEEDED';
    if (nextState !== 'JOB_STATE_SUCCEEDED') {
      return { name: jobName, state: nextState, errorMessage: null };
    }
    return {
      name: jobName,
      state: 'JOB_STATE_SUCCEEDED',
      errorMessage: null,
      embeddingResults: fallbackTexts.map((_, idx) => ({
        index: idx,
        values: Array.from({ length: 8 }, (__, d) => (d === idx % 4 ? 1 : 0.05)),
        tokenCount: 50,
      })),
    };
  }

  async embedAudioClipInstant(params: { outputDimensionality: number }) {
    return {
      embedding: Array.from({ length: params.outputDimensionality }, (_, d) => (d === 0 ? 1 : 0.02)),
      usage: {
        inputTokens: 320,
        outputTokens: 0,
        thoughtTokens: 0,
        cachedTokens: 0,
        totalTokens: 320,
      },
    };
  }
}

describe('pricing, batch job state machine, auth, and HTTP API', () => {
  it('calculates standard vs batch 50%-off pricing accurately including thought & cached tokens', () => {
    // Neon Standard: 1M input ($3) + 1M output+thought ($15) = $18
    assert.equal(
      calculateUsageCostUsd({
        model: 'gemini-4-neon',
        mode: 'instant',
        modality: 'audio',
        inputTokens: 1_000_000,
        outputTokens: 600_000,
        thoughtTokens: 400_000,
      }),
      18,
    );
    // Neon Batch (50% off): $9
    assert.equal(
      calculateUsageCostUsd({
        model: 'gemini-4-neon',
        mode: 'batch',
        modality: 'audio',
        inputTokens: 1_000_000,
        outputTokens: 600_000,
        thoughtTokens: 400_000,
      }),
      9,
    );
    // Hydrogen / Helium Batch: 1M input ($0.75) + 1M output ($3.75) = $4.50
    assert.equal(
      calculateUsageCostUsd({
        model: 'gemini-4-hydrogen',
        mode: 'batch',
        modality: 'audio',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      }),
      4.5,
    );
    assert.equal(
      calculateUsageCostUsd({
        model: 'gemini-helium',
        mode: 'batch',
        modality: 'audio',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      }),
      4.5,
    );
    assert.equal(
      calculateUsageCostUsd({
        model: 'gemini-4-helium',
        mode: 'instant',
        modality: 'audio',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      }),
      9,
    );
    // Gemini 3.5 Flash-Lite Batch: $0.15 input + $1.25 output = $1.40
    assert.equal(
      calculateUsageCostUsd({
        model: 'gemini-3.5-flash-lite',
        mode: 'batch',
        modality: 'audio',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      }),
      1.4,
    );
    // Gemini 3.1 Flash-Lite audio vs text input rates
    assert.equal(
      calculateUsageCostUsd({
        model: 'gemini-3.1-flash-lite',
        mode: 'instant',
        modality: 'audio',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      }),
      2.0,
    );
    // Gemini Transcribe 1: Standard only ($1.25 input + $7.50 output, no batch discount)
    assert.equal(
      calculateUsageCostUsd({
        model: 'gemini-transcribe-1',
        mode: 'batch',
        modality: 'audio',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      }),
      8.75,
    );
    // Pre-flight estimator reflects thinking level savings
    const estLow = estimateTranscriptionCostUsd({
      durationMs: 120_000,
      model: 'gemini-4-neon',
      mode: 'batch',
      thinkingLevel: 'low',
    });
    const estHigh = estimateTranscriptionCostUsd({
      durationMs: 120_000,
      model: 'gemini-4-neon',
      mode: 'batch',
      thinkingLevel: 'high',
    });
    assert.ok(estLow > 0 && estLow < estHigh);

    // thinkingConfig mapping per model family
    const neonLow = buildThinkingConfigForModel('gemini-4-neon', 'low');
    assert.equal(neonLow.thinkingConfig?.thinkingLevel, 'LOW');
    assert.equal(neonLow.clamped, false);

    // Neon / Hydrogen reject MINIMAL on live API -> gracefully clamped to LOW
    const neonMin = buildThinkingConfigForModel('gemini-4-neon', 'minimal');
    assert.equal(neonMin.thinkingConfig?.thinkingLevel, 'LOW');
    assert.equal(neonMin.clamped, true);

    const hydroMin = buildThinkingConfigForModel('gemini-4-hydrogen', 'minimal');
    assert.equal(hydroMin.thinkingConfig?.thinkingLevel, 'LOW');
    assert.equal(hydroMin.clamped, true);

    // Helium & 3.5 Flash-Lite natively accept MINIMAL
    const heliumMin = buildThinkingConfigForModel('gemini-helium', 'minimal');
    assert.equal(heliumMin.thinkingConfig?.thinkingLevel, 'MINIMAL');
    assert.equal(heliumMin.clamped, false);

    // 2.5 models use numeric thinkingBudget
    const g25Min = buildThinkingConfigForModel('gemini-2.5-flash-lite', 'minimal');
    assert.equal(g25Min.thinkingConfig?.thinkingBudget, 0);

    // default omits thinkingConfig
    assert.equal(buildThinkingConfigForModel('gemini-4-neon', 'default').thinkingConfig, undefined);
    // Embedding 2 text batch: $0.10 / 1M; audio standard: $6.50 / 1M
    assert.equal(
      calculateUsageCostUsd({
        model: 'gemini-embedding-2',
        mode: 'batch',
        modality: 'text',
        inputTokens: 1_000_000,
      }),
      0.1,
    );
    assert.equal(
      calculateUsageCostUsd({
        model: 'gemini-embedding-2',
        mode: 'instant',
        modality: 'audio',
        inputTokens: 1_000_000,
      }),
      6.5,
    );
  });

  it('enforces chmod 600 on config.json and redacts secrets', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vl-cfg-'));
    try {
      const cfgPath = path.join(tmpDir, 'config.json');
      const envPath = path.join(tmpDir, '.env');
      await fs.promises.writeFile(envPath, 'KIKITSUGI_GEMINI_API_KEY="synthetic-local-secret"\n');

      const config = loadConfig({
        dataDir: path.join(tmpDir, 'data'),
        configPath: cfgPath,
        envFilePath: envPath,
      });
      const stat = await fs.promises.stat(cfgPath);
      assert.equal(stat.mode & 0o777, 0o600);
      assert.ok(config.apiToken.length >= 24);
      assert.equal(
        redactSecrets('failed with synthetic-local-secret', [config.geminiApiKey]),
        'failed with [REDACTED]',
      );
      assert.equal(
        redactSecrets('openai err ' + ['sk', 'proj', 'fixture'.repeat(5)].join('-'), []),
        'openai err [REDACTED_KEY]',
      );
      assert.equal(
        redactSecrets('legacy err ' + ['sk', 'fixture'.repeat(5)].join('-'), []),
        'legacy err [REDACTED_KEY]',
      );
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('drives Batch transcription + Batch embedding state transitions & cleans up remote files', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vl-worker-'));
    const config = loadConfig({
      dataDir: path.join(tmpDir, 'data'),
      configPath: path.join(tmpDir, 'config.json'),
      geminiApiKey: 'test-key',
    });
    config.embeddingDimensions = 8;
    const db = new KikitsugiDb(config.dbPath);
    const mockGemini = new MockGeminiClient();
    const worker = new KikitsugiWorker({ config, db, gemini: mockGemini, logger: () => {} });

    try {
      const wavPath = path.join(tmpDir, 'clip.wav');
      await execFileAsync('ffmpeg', [
        '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', wavPath,
      ]);

      const ingested = await ingestAudioFile(
        { config, db },
        { sourcePath: wavPath, source: 'cli', mode: 'batch', thinkingLevel: 'low' },
      );
      const recId = ingested.recording.id;
      assert.equal(ingested.recording.status, 'queued');

      // Tick 1: pending -> submit batch -> batch_pending
      await worker.tick();
      assert.equal(db.getRecordingById(recId)!.status, 'batch_pending');
      assert.equal(mockGemini.uploadedFiles.length, 1);
      assert.equal(mockGemini.lastBatchThinkingLevel, 'low');

      // Tick 2: poll -> JOB_STATE_PENDING -> stays batch_pending
      await worker.tick();
      assert.equal(db.getRecordingById(recId)!.status, 'batch_pending');

      // Tick 3: poll -> JOB_STATE_RUNNING -> batch_running
      await worker.tick();
      assert.equal(db.getRecordingById(recId)!.status, 'batch_running');

      // Tick 4: poll -> JOB_STATE_SUCCEEDED -> completed, remote file deleted, embed_batch queued!
      await worker.tick();
      const detail = db.getRecordingDetail(recId)!;
      assert.equal(detail.status, 'completed');
      assert.equal(detail.title, 'テスト音声メモ');
      assert.equal(detail.transcript.length, 1);
      assert.equal(mockGemini.deletedFiles.length, 1);
      assert.equal(mockGemini.deletedFiles[0], mockGemini.uploadedFiles[0]);

      const embedJob = detail.jobs.find((j) => j.kind === 'embed_batch');
      assert.ok(embedJob, 'embed_batch should be auto-queued after batch transcription');
      assert.equal(embedJob.status, 'pending');

      // Tick 5: submit embed_batch -> Tick 6: complete embed_batch
      await worker.tick();
      await worker.tick();
      assert.equal(db.getJobById(embedJob.id)!.status, 'succeeded');

      // Verify exact usage logs for both batch transcription and batch text embedding
      const logs = db.listUsageLogs(10, recId);
      assert.equal(logs.length, 2);
      assert.ok(logs.some((l) => l.operation === 'transcribe_batch' && l.mode === 'batch'));
      assert.ok(logs.some((l) => l.operation === 'embed_text_batch' && l.mode === 'batch'));

      // Test EXPIRED / FAILED state handling + remote file cleanup + transient retry
      const wavPath2 = path.join(tmpDir, 'clip2.wav');
      await execFileAsync('ffmpeg', [
        '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=2', wavPath2,
      ]);
      const ing2 = await ingestAudioFile({ config, db }, { sourcePath: wavPath2, source: 'cli', mode: 'batch' });
      const rec2Id = ing2.recording.id;
      mockGemini.failBatchWithState = 'JOB_STATE_FAILED';

      await worker.tick(); // submit
      assert.equal(db.getRecordingById(rec2Id)!.status, 'batch_pending');
      const deletedBefore = mockGemini.deletedFiles.length;

      await worker.tick(); // poll -> FAILED -> schedules transient retry (attempt 1 < maxAttempts 3) & cleans remote files
      const job2 = db.listJobsByRecording(rec2Id)[0];
      assert.equal(job2.status, 'pending');
      assert.equal(job2.attemptCount, 1);
      assert.ok(job2.nextRetryAt);
      assert.equal(mockGemini.deletedFiles.length, deletedBefore + 1);

      // Exhaust retries on JOB_STATE_EXPIRED -> marks expired + recording failed
      mockGemini.failBatchWithState = 'JOB_STATE_EXPIRED';
      db.updateJob(job2.id, { attemptCount: 2, nextRetryAt: null });
      await worker.tick(); // submit
      await worker.tick(); // poll -> EXPIRED -> terminal expired
      const job2Final = db.getJobById(job2.id)!;
      assert.equal(job2Final.status, 'expired');
      assert.equal(db.getRecordingById(rec2Id)!.status, 'failed');
    } finally {
      db.close();
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('serves authenticated upload, Range audio streaming, speaker rename, opt-in clip embed, and valid Web UI JS', async () => {
    // 1. Validate Web UI HTML & embedded JavaScript syntax
    const html = renderWebUiHtml();
    assert.ok(html.includes('Kikitsugi'));
    assert.ok(!html.includes('fonts.googleapis.com'), 'must not rely on external CDN fonts');
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch && scriptMatch[1]);
    new vm.Script(scriptMatch[1]); // Throws SyntaxError if any JS syntax issue exists

    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vl-http-'));
    const config = loadConfig({
      dataDir: path.join(tmpDir, 'data'),
      configPath: path.join(tmpDir, 'config.json'),
      geminiApiKey: 'test-key',
    });
    config.embeddingDimensions = 8;
    const db = new KikitsugiDb(config.dbPath);
    const mockGemini = new MockGeminiClient();
    const worker = new KikitsugiWorker({ config, db, gemini: mockGemini, logger: () => {} });
    const app = createApp({ config, db, gemini: mockGemini, worker });

    try {
      // Unauthenticated request rejected with 401
      const unauthRes = await app.request('/api/recordings');
      assert.equal(unauthRes.status, 401);

      // Login sets session cookie
      const loginRes = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: config.apiToken }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie') ?? '';
      assert.ok(setCookie.includes('kikitsugi_session='));
      const cookieHeader = setCookie.split(';')[0];

      // Upload real WAV via multipart/form-data with Bearer token in instant sync mode
      const wavPath = path.join(tmpDir, 'upload.wav');
      await execFileAsync('ffmpeg', [
        '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', wavPath,
      ]);
      const wavBuf = await fs.promises.readFile(wavPath);
      const fd = new FormData();
      fd.append('file', new File([wavBuf], 'shortcut.wav', { type: 'audio/wav' }));
      fd.append('mode', 'instant');
      fd.append('sync', '1');

      const uploadRes = await app.request('/api/recordings/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.apiToken}` },
        body: fd,
      });
      assert.equal(uploadRes.status, 201);
      const uploadedJson = (await uploadRes.json()) as { recording: { id: string; status: string } };
      const recId = uploadedJson.recording.id;
      assert.equal(uploadedJson.recording.status, 'completed');

      // Audio Range streaming returns 206 Partial Content
      const rangeRes = await app.request(`/api/recordings/${recId}/audio`, {
        headers: { Cookie: cookieHeader, Range: 'bytes=0-1023' },
      });
      assert.equal(rangeRes.status, 206);
      assert.ok(rangeRes.headers.get('content-range')?.startsWith('bytes 0-1023/'));

      // Speaker rename API
      const renameRes = await app.request(`/api/recordings/${recId}/speakers`, {
        method: 'PATCH',
        headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ speakerKey: '話者A', displayName: '案' }),
      });
      assert.equal(renameRes.status, 200);
      const renameJson = (await renameRes.json()) as { speakers: Record<string, string> };
      assert.equal(renameJson.speakers['話者A'], '案');

      // Opt-in audio-native embedding rejects > 180s
      const badEmbed = await app.request(`/api/recordings/${recId}/audio-embed`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ startSec: 0, endSec: 200 }),
      });
      assert.equal(badEmbed.status, 400);

      // Opt-in audio-native embedding succeeds for valid <= 180s clip
      const okEmbed = await app.request(`/api/recordings/${recId}/audio-embed`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ startSec: 0, endSec: 1.5, label: 'テストハイライト' }),
      });
      assert.equal(okEmbed.status, 201);

      // Hybrid search returns the recording
      const searchRes = await app.request('/api/search?q=ミーティング&mode=hybrid', {
        headers: { Cookie: cookieHeader },
      });
      assert.equal(searchRes.status, 200);
      const searchJson = (await searchRes.json()) as { hits: Array<{ recordingId: string }>; usedVector: boolean };
      assert.equal(searchJson.usedVector, true);
      assert.ok(searchJson.hits.some((h) => h.recordingId === recId));

      // Budget endpoint reflects usage
      const budgetRes = await app.request('/api/budget', {
        headers: { Authorization: `Bearer ${config.apiToken}` },
      });
      assert.equal(budgetRes.status, 200);
      const budgetJson = (await budgetRes.json()) as { totalCalls: number; spentUsd: number };
      assert.ok(budgetJson.totalCalls >= 3);
      assert.ok(budgetJson.spentUsd > 0);
      assert.equal(mockGemini.lastInstantThinkingLevel, 'low');

      // Health endpoint reports Phase 2 defaults (thinkingLevel + vadEngine) and safe glossary counts only
      const healthRes = await app.request('/api/health');
      const healthJson = (await healthRes.json()) as {
        thinkingLevel: string;
        vadEngine: string;
        glossaryStatus: string;
        glossaryEntryCount: number;
        supportedModels: string[];
      };
      assert.equal(healthJson.thinkingLevel, 'low');
      assert.equal(healthJson.vadEngine, 'energy');
      assert.equal(healthJson.glossaryStatus, 'missing');
      assert.equal(healthJson.glossaryEntryCount, 0);
      assert.ok(healthJson.supportedModels.includes('gemini-4-hydrogen'));
      assert.ok(healthJson.supportedModels.includes('gemini-helium'));

      // Glossary endpoint requires auth and hot-reloads file updates
      const unauthGlossary = await app.request('/api/glossary');
      assert.equal(unauthGlossary.status, 401);

      const gBefore = await app.request('/api/glossary', {
        headers: { Authorization: `Bearer ${config.apiToken}` },
      });
      assert.equal(gBefore.status, 200);
      const gBeforeJson = (await gBefore.json()) as { status: string; entryCount: number };
      assert.equal(gBeforeJson.status, 'missing');
      assert.equal(gBeforeJson.entryCount, 0);

      await fs.promises.writeFile(
        config.glossaryPath,
        JSON.stringify({
          version: 1,
          entries: [{ term: 'ApiTestTerm', reading: 'エーピーアイテスト', category: 'term' }],
        }),
      );
      const gAfter = await app.request('/api/glossary?includePrompt=1', {
        headers: { Authorization: `Bearer ${config.apiToken}` },
      });
      assert.equal(gAfter.status, 200);
      const gAfterJson = (await gAfter.json()) as {
        status: string;
        entryCount: number;
        promptPreview: string;
      };
      assert.equal(gAfterJson.status, 'loaded');
      assert.equal(gAfterJson.entryCount, 1);
      assert.ok(gAfterJson.promptPreview.includes('ApiTestTerm'));

      // Health endpoint reflects count without exposing term text or filesystem path
      const healthAfterText = await (await app.request('/api/health')).text();
      const healthAfter = JSON.parse(healthAfterText) as {
        glossaryStatus: string;
        glossaryEntryCount: number;
      };
      assert.equal(healthAfter.glossaryStatus, 'loaded');
      assert.equal(healthAfter.glossaryEntryCount, 1);
      assert.ok(!healthAfterText.includes('ApiTestTerm'));
      assert.ok(!healthAfterText.includes(config.glossaryPath));
    } finally {
      db.close();
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('starts combined daemon mode (HTTP server + Batch poller + inbox watcher) and shuts down cleanly', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vl-daemon-'));
    const dataDir = path.join(tmpDir, 'data');
    const configPath = path.join(tmpDir, 'config.json');

    const started = await startServer({
      dataDir,
      configPath,
      host: '127.0.0.1',
      port: 0,
      geminiApiKey: null,
      watchInbox: true,
      pollIntervalMs: 60_000,
    });

    try {
      const res = await fetch(`${started.url}/api/health`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; thinkingLevel: string; vadEngine: string };
      assert.equal(body.ok, true);
      assert.equal(body.thinkingLevel, 'low');
      assert.equal(body.vadEngine, 'energy');
    } finally {
      await started.close();
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

it('loads only selected env files and ignores generic Gemini credentials', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kikitsugi-env-'));
  try {
    const configDir = path.join(dir, '.config', 'kikitsugi');
    await fs.promises.mkdir(configDir, { recursive: true });
    const envPath = path.join(configDir, '.env');
    await fs.promises.writeFile(envPath, 'KIKITSUGI_GEMINI_API_KEY=explicit-fixture\n');
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', `
      import { loadConfig } from './src/config.ts';
      const defaults = loadConfig();
      const explicit = loadConfig({ envFilePath: process.argv[1] });
      process.stdout.write(JSON.stringify([
        defaults.geminiApiKey === null,
        defaults.envFilePath === null,
        explicit.geminiApiKey === 'explicit-fixture'
      ]));
    `, envPath], {
      env: { PATH: process.env.PATH, HOME: dir, GEMINI_API_KEY: 'ambient-fixture' },
    });
    assert.deepEqual(JSON.parse(stdout), [true, true, true]);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

it('keeps default ingestion and search local with Gemini configured, and rejects cloud actions when disabled', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kikitsugi-local-only-'));
  const config = loadConfig({
    dataDir: path.join(dir, 'data'),
    configPath: path.join(dir, 'config.json'),
    geminiApiKey: 'test-key',
  });
  const db = new KikitsugiDb(config.dbPath);
  const calls: string[] = [];
  let enabled = true;
  const gemini = new Proxy(new MockGeminiClient(), {
    get(target, key) {
      if (key === 'isConfigured') return () => enabled;
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls.push(String(key));
        return value.apply(target, args);
      };
    },
  });
  const worker = new KikitsugiWorker({ config, db, gemini, logger: () => {} });
  const app = createApp({ config, db, gemini, worker });
  const headers = { Authorization: `Bearer ${config.apiToken}` };
  const post = (url: string, body: unknown) => app.request(url, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  try {
    const audio = path.join(dir, 'upload.wav');
    await execFileAsync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=1', audio]);
    const file = new File([await fs.promises.readFile(audio)], 'local.wav', { type: 'audio/wav' });
    const fd = new FormData();
    fd.append('file', file);
    const upload = await app.request('/api/recordings/upload', { method: 'POST', headers, body: fd });
    assert.equal(upload.status, 201);
    const { recording } = await upload.json() as { recording: { id: string; status: string } };
    assert.equal(recording.status, 'stored');

    const inbox = path.join(config.inboxDir, 'inbox.wav');
    await execFileAsync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=600:duration=1', inbox]);
    await fs.promises.utimes(inbox, new Date(0), new Date(0));
    const scanned = await post('/api/inbox/scan', {});
    const { ingested } = await scanned.json() as { ingested: Array<{ jobId: string | null }> };
    assert.ok(ingested.length === 1 && ingested[0].jobId === null);
    const imported = await post('/api/import/plaud', {
      items: [{ external_id: 'local-transcript', existing_transcript: '明日の会議を確認します。' }],
    });
    assert.equal(imported.status, 200);
    for (const search of ['/api/search?q=会議', '/api/search?q=会議&mode=fts']) {
      const response = await app.request(search, { headers });
      const result = await response.json() as { hits: unknown[]; usedVector: boolean };
      assert.ok(result.hits.length && !result.usedVector);
    }
    await worker.tick();
    assert.deepEqual(calls, []);
    assert.deepEqual(db.listActiveJobs(), []);

    enabled = false;
    const cloudForm = new FormData();
    cloudForm.append('file', file);
    cloudForm.append('mode', 'batch');
    assert.equal((await app.request('/api/recordings/upload', {
      method: 'POST', headers, body: cloudForm,
    })).status, 409);
    for (const [route, body] of [
      [`/api/recordings/${recording.id}/process-now`, {}],
      [`/api/recordings/${recording.id}/reprocess`, { mode: 'batch' }],
      [`/api/recordings/${recording.id}/audio-embed`, { startSec: 0, endSec: 1 }],
      ['/api/import/plaud', { items: [], embedExisting: true }],
      ['/api/jobs/upgrade-batch', {}],
    ] as const) {
      assert.equal((await post(route, body)).status, 409);
    }
    await app.request('/api/search?q=会議&mode=hybrid', { headers });
    assert.deepEqual(calls, []);
    assert.deepEqual(db.listActiveJobs(), []);
    assert.equal(db.getRecordingById(recording.id)?.status, 'stored');
  } finally {
    await worker.stopAndDrain();
    db.close();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});
