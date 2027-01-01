import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { loadConfig } from '../src/config.ts';
import { KikitsugiDb } from '../src/db/database.ts';
import type { BatchJobSnapshot, GeminiClientInterface, TokenUsage } from '../src/gemini/client.ts';
import { buildTranscriptionPrompt } from '../src/gemini/prompts.ts';
import {
  formatGlossaryPromptSection,
  GLOSSARY_ANTI_HALLUCINATION_INSTRUCTION,
  GlossaryLoader,
  loadGlossaryFile,
  parseGlossaryContent,
} from '../src/glossary.ts';
import { ingestAudioFile } from '../src/pipeline/ingest.ts';
import { KikitsugiWorker } from '../src/pipeline/worker.ts';
import type { GeminiSegmentOutput } from '../src/types.ts';

const execFileAsync = promisify(execFile);

class PromptCapturingMockGemini implements GeminiClientInterface {
  instantPrompts: string[] = [];
  batchPrompts: string[][] = [];

  isConfigured(): boolean {
    return true;
  }

  async uploadFile(_filePath: string, mimeType: string) {
    return {
      name: 'files/mock_glossary_1',
      uri: 'https://generativelanguage.googleapis.com/v1beta/files/mock_glossary_1',
      mimeType,
    };
  }

  async deleteFile(): Promise<void> {}

  private sampleOutput(): GeminiSegmentOutput {
    return {
      title: '辞書テスト録音',
      summary: '架空観測室 の定例メモ。',
      transcript: [
        { start_sec: 0.1, end_sec: 1.5, speaker: '話者A', text: '架空の話者と模擬計画を確認しました。' },
      ],
      insights: {
        atmosphere_tone: '落ち着いたトーン',
        inferred_setting: {
          description: '静かな室内（推定）',
          cues: ['環境雑音なし'],
          confidence: 'high',
        },
        decisions: [],
        action_items: [],
        schedule_candidates: [],
        topics: ['模擬計画'],
      },
    };
  }

  private sampleUsage(): TokenUsage {
    return {
      inputTokens: 500,
      outputTokens: 150,
      thoughtTokens: 50,
      cachedTokens: 0,
      totalTokens: 700,
    };
  }

  async generateSegmentInstant(params: { prompt: string }) {
    this.instantPrompts.push(params.prompt);
    return { output: this.sampleOutput(), usage: this.sampleUsage() };
  }

  async createTranscriptionBatch(params: { requests: Array<{ prompt: string }> }) {
    this.batchPrompts.push(params.requests.map((r) => r.prompt));
    return { jobName: `batches/mock_${this.batchPrompts.length}`, state: 'JOB_STATE_PENDING' };
  }

  async getTranscriptionBatchJob(jobName: string, segmentIndices: number[]): Promise<BatchJobSnapshot> {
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
    return {
      embeddings: params.texts.map(() =>
        Array.from({ length: params.outputDimensionality }, (_, i) => (i === 0 ? 1 : 0)),
      ),
      usage: { inputTokens: 10, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 10 },
    };
  }

  async createEmbeddingBatch() {
    return { jobName: 'batches/mock_embed', state: 'JOB_STATE_PENDING' };
  }

  async getEmbeddingBatchJob(jobName: string, fallbackTexts: string[] = []): Promise<BatchJobSnapshot> {
    return {
      name: jobName,
      state: 'JOB_STATE_SUCCEEDED',
      errorMessage: null,
      embeddingResults: fallbackTexts.map((_, idx) => ({
        index: idx,
        values: Array.from({ length: 8 }, (__, d) => (d === 0 ? 1 : 0)),
        tokenCount: 10,
      })),
    };
  }

  async embedAudioClipInstant(params: { outputDimensionality: number }) {
    return {
      embedding: Array.from({ length: params.outputDimensionality }, () => 0.1),
      usage: { inputTokens: 100, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 100 },
    };
  }
}

describe('proper-noun glossary loading, validation, formatting, and hot-reload', () => {
  it('resolves glossaryPath from default config dir, config.json, env, and explicit options', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vl-gloss-cfg-'));
    const cfgDir = path.join(tmpDir, 'cfg');
    await fs.promises.mkdir(cfgDir, { recursive: true });
    const configPath = path.join(cfgDir, 'config.json');
    const envFilePath = path.join(cfgDir, '.env');
    const dataDir = path.join(tmpDir, 'data');

    try {
      // 1. Default: sibling glossary.json next to config.json
      const cfg1 = loadConfig({ dataDir, configPath, envFilePath });
      assert.equal(cfg1.glossaryPath, path.join(cfgDir, 'glossary.json'));
      assert.equal(cfg1.glossaryMaxEntries, 100);
      assert.equal(cfg1.glossaryMaxChars, 4000);

      // 2. config.json relative glossaryPath resolves relative to config directory
      const rawCfg = JSON.parse(await fs.promises.readFile(configPath, 'utf8')) as Record<string, unknown>;
      rawCfg.glossaryPath = './custom-terms.json';
      rawCfg.glossaryMaxEntries = 42;
      rawCfg.glossaryMaxChars = 2500;
      await fs.promises.writeFile(configPath, JSON.stringify(rawCfg, null, 2));

      const cfg2 = loadConfig({ dataDir, configPath, envFilePath });
      assert.equal(cfg2.glossaryPath, path.join(cfgDir, 'custom-terms.json'));
      assert.equal(cfg2.glossaryMaxEntries, 42);
      assert.equal(cfg2.glossaryMaxChars, 2500);

      // 3. .env KIKITSUGI_GLOSSARY_PATH overrides config.json
      const envGlossary = path.join(tmpDir, 'env-glossary.json');
      await fs.promises.writeFile(
        envFilePath,
        `KIKITSUGI_GLOSSARY_PATH="${envGlossary}"\nKIKITSUGI_GLOSSARY_MAX_ENTRIES=60\nKIKITSUGI_GLOSSARY_MAX_CHARS=3000\n`,
      );
      const cfg3 = loadConfig({ dataDir, configPath, envFilePath });
      assert.equal(cfg3.glossaryPath, envGlossary);
      assert.equal(cfg3.glossaryMaxEntries, 60);
      assert.equal(cfg3.glossaryMaxChars, 3000);

      // 4. Explicit option overrides env
      const explicitGlossary = path.join(tmpDir, 'explicit-glossary.json');
      const cfg4 = loadConfig({
        dataDir,
        configPath,
        envFilePath,
        glossaryPath: explicitGlossary,
      });
      assert.equal(cfg4.glossaryPath, explicitGlossary);
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates examples/glossary.sample.json cleanly with zero errors or warnings', () => {
    const samplePath = path.resolve('examples/glossary.sample.json');
    const res = loadGlossaryFile(samplePath);
    assert.equal(res.status, 'loaded');
    assert.equal(res.valid, true);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(res.warnings, []);
    assert.equal(res.entries.length, 1);
    assert.equal(res.prompt.includedCount, 1);
    assert.ok(res.prompt.text.includes(GLOSSARY_ANTI_HALLUCINATION_INSTRUCTION));
    assert.ok(res.prompt.text.includes('架空観測室'));
    assert.ok(res.prompt.text.includes('誤変換注意: 架空感測室'));
  });

  it('safely handles missing, empty, corrupted, directory, and partially malformed glossary files', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vl-gloss-edge-'));
    try {
      // Missing file -> safe silent fallback
      const missing = loadGlossaryFile(path.join(tmpDir, 'nope.json'));
      assert.equal(missing.status, 'missing');
      assert.equal(missing.valid, true);
      assert.equal(missing.entries.length, 0);
      assert.equal(missing.prompt.text, '');

      // Empty file -> safe fallback
      const emptyPath = path.join(tmpDir, 'empty.json');
      await fs.promises.writeFile(emptyPath, '   \n\t  ');
      const empty = loadGlossaryFile(emptyPath);
      assert.equal(empty.status, 'empty');
      assert.equal(empty.valid, true);
      assert.equal(empty.prompt.text, '');

      // Corrupted JSON -> invalid with clear error & empty prompt
      const badJsonPath = path.join(tmpDir, 'corrupt.json');
      await fs.promises.writeFile(badJsonPath, '{"version": 1, "entries": [');
      const badJson = loadGlossaryFile(badJsonPath);
      assert.equal(badJson.status, 'invalid');
      assert.equal(badJson.valid, false);
      assert.ok(badJson.errors[0]?.includes('Invalid JSON syntax'));
      assert.equal(badJson.prompt.text, '');

      // Directory path -> error status
      const dirRes = loadGlossaryFile(tmpDir);
      assert.equal(dirRes.status, 'error');
      assert.equal(dirRes.valid, false);
      assert.equal(dirRes.prompt.text, '');

      // Partial errors + disabled entry + duplicate + unknown key + control char sanitization
      const mixed = parseGlossaryContent(
        JSON.stringify({
          version: 1,
          entries: [
            {
              term: 'Alpha\nTerm',
              reading: 'アルファ',
              aliases: ['Alpha\nTerm', 'アル'],
              misrecognitions: ['あるふぁ'],
              category: 'project',
              note: 'ライン1\nライン2',
              extraTypoKey: true,
            },
            { term: '' }, // invalid
            { term: 'Alpha Term' }, // duplicate after sanitization
            { term: 'alpha term' }, // case-insensitive duplicate
            { term: 'DisabledTerm', enabled: false },
          ],
        }),
        { filePath: path.join(tmpDir, 'mixed.json') },
      );
      assert.equal(mixed.valid, false);
      assert.equal(mixed.status, 'loaded');
      assert.equal(mixed.disabledCount, 1);
      assert.equal(mixed.entries.length, 2); // Alpha Term + alpha term
      assert.equal(mixed.entries[0].term, 'Alpha Term');
      assert.equal(mixed.entries[0].note, 'ライン1 ライン2');
      assert.ok(mixed.errors.some((e) => e.includes('entries[1].term')));
      assert.ok(mixed.warnings.some((w) => w.includes('unknown field "extraTypoKey"')));
      assert.ok(mixed.warnings.some((w) => w.includes('duplicate term "Alpha Term"')));
      assert.ok(mixed.warnings.some((w) => w.includes('case-insensitive duplicate')));
      assert.ok(!mixed.prompt.text.includes('DisabledTerm'));
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces maxEntries and maxChars guards cleanly and preserves baseline prompt when empty', () => {
    // Baseline unchanged when no glossary
    const basePrompt = buildTranscriptionPrompt({
      segmentIndex: 0,
      totalSegments: 1,
      segmentDurationSec: 60,
      hintTitle: 'sample.m4a',
    });
    const emptyGlossaryPrompt = buildTranscriptionPrompt({
      segmentIndex: 0,
      totalSegments: 1,
      segmentDurationSec: 60,
      hintTitle: 'sample.m4a',
      glossaryEntries: [],
    });
    assert.equal(emptyGlossaryPrompt, basePrompt);
    assert.ok(!basePrompt.includes(GLOSSARY_ANTI_HALLUCINATION_INSTRUCTION));

    // maxEntries guard
    const entries = Array.from({ length: 20 }, (_, i) => ({
      term: `SampleProject${i + 1}`,
      reading: `サンプルプロジェクト${i + 1}`,
      category: 'project',
    }));
    const cappedEntries = formatGlossaryPromptSection(entries, { maxEntries: 5, maxChars: 4000 });
    assert.equal(cappedEntries.includedCount, 5);
    assert.equal(cappedEntries.omittedCount, 15);
    assert.equal(cappedEntries.truncated, true);
    assert.equal(cappedEntries.truncatedReason, 'max_entries');
    assert.ok(cappedEntries.text.includes('SampleProject5'));
    assert.ok(!cappedEntries.text.includes('SampleProject6'));

    // maxChars guard (never exceeds maxChars, never splits a line)
    const cappedChars = formatGlossaryPromptSection(entries, { maxEntries: 100, maxChars: 240 });
    assert.ok(cappedChars.text.length <= 240);
    assert.ok(cappedChars.includedCount >= 1 && cappedChars.includedCount < 20);
    assert.equal(cappedChars.truncated, true);
    assert.equal(cappedChars.truncatedReason, 'max_chars');
    assert.ok(cappedChars.text.includes(GLOSSARY_ANTI_HALLUCINATION_INSTRUCTION));

    // Prompt injection includes instruction and terms
    const withGlossaryPrompt = buildTranscriptionPrompt({
      segmentIndex: 0,
      totalSegments: 1,
      segmentDurationSec: 60,
      glossaryEntries: entries.slice(0, 2),
    });
    assert.ok(withGlossaryPrompt.includes(GLOSSARY_ANTI_HALLUCINATION_INSTRUCTION));
    assert.ok(withGlossaryPrompt.includes('SampleProject1'));
    assert.ok(withGlossaryPrompt.includes('SampleProject2'));
  });

  it('auto-reloads on mtime/file change via GlossaryLoader and logs corruption warnings once per state', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vl-gloss-reload-'));
    const glossaryPath = path.join(tmpDir, 'glossary.json');
    const logs: string[] = [];
    const loader = new GlossaryLoader({
      filePath: glossaryPath,
      logger: (m) => logs.push(m),
    });

    try {
      // Initially missing -> no warnings
      const r0 = loader.load();
      assert.equal(r0.status, 'missing');
      assert.equal(r0.fromCache, false);
      assert.equal(logs.length, 0);

      // Cached missing hit
      const r0Cached = loader.load();
      assert.equal(r0Cached.fromCache, true);

      // Write initial glossary -> hot-reloaded immediately
      await fs.promises.writeFile(
        glossaryPath,
        JSON.stringify({
          version: 1,
          entries: [{ term: '初版用語', category: 'term' }],
        }),
      );
      const r1 = loader.load();
      assert.equal(r1.status, 'loaded');
      assert.equal(r1.fromCache, false);
      assert.equal(r1.entries.length, 1);
      assert.equal(r1.entries[0].term, '初版用語');

      // Second read hits cache
      const r1Cached = loader.load();
      assert.equal(r1Cached.fromCache, true);

      // Edit via atomic rename -> hot-reloaded immediately
      const tmpSwap = path.join(tmpDir, 'glossary.tmp.json');
      await fs.promises.writeFile(
        tmpSwap,
        JSON.stringify({
          version: 1,
          entries: [
            { term: '初版用語', category: 'term' },
            { term: '更新後用語', reading: 'コウシンゴヨウゴ', category: 'term' },
          ],
        }),
      );
      await fs.promises.rename(tmpSwap, glossaryPath);
      const r2 = loader.load();
      assert.equal(r2.fromCache, false);
      assert.equal(r2.entries.length, 2);
      assert.ok(r2.prompt.text.includes('更新後用語'));

      // Corrupt JSON -> silent read (e.g. /api/health) does NOT suppress subsequent warning on cache hit
      await fs.promises.writeFile(glossaryPath, '{ broken json');
      const r3Silent = loader.load({ emitWarnings: false });
      assert.equal(r3Silent.status, 'invalid');
      assert.equal(r3Silent.fromCache, false);
      assert.equal(r3Silent.prompt.text, '');
      assert.equal(logs.length, 0);

      // Next load with warnings enabled hits cache AND emits warning once
      const r3Warn = loader.load();
      assert.equal(r3Warn.status, 'invalid');
      assert.equal(r3Warn.fromCache, true);
      assert.equal(r3Warn.prompt.text, '');
      assert.equal(logs.length, 1);
      assert.ok(logs[0].includes('Invalid JSON syntax'));

      // Repeated load of same broken file does NOT spam warning
      const r3Cached = loader.load();
      assert.equal(r3Cached.fromCache, true);
      assert.equal(logs.length, 1);

      // Delete file -> falls back cleanly to missing
      await fs.promises.unlink(glossaryPath);
      const r4 = loader.load();
      assert.equal(r4.status, 'missing');
      assert.equal(r4.fromCache, false);
      assert.equal(r4.prompt.text, '');

      // Unreadable file (chmod 000) -> safe error fallback, recovers immediately after chmod 600
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        await fs.promises.writeFile(
          glossaryPath,
          JSON.stringify({ version: 1, entries: [{ term: '復旧テスト', category: 'term' }] }),
          { mode: 0o600 },
        );
        await fs.promises.chmod(glossaryPath, 0o000);
        try {
          const rUnreadable = loader.load();
          assert.equal(rUnreadable.status, 'error');
          assert.equal(rUnreadable.valid, false);
          assert.equal(rUnreadable.prompt.text, '');

          await fs.promises.chmod(glossaryPath, 0o600);
          const rRecovered = loader.load();
          assert.equal(rRecovered.status, 'loaded');
          assert.equal(rRecovered.fromCache, false);
          assert.equal(rRecovered.entries[0].term, '復旧テスト');
        } finally {
          await fs.promises.chmod(glossaryPath, 0o600).catch(() => {});
        }
      }
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('injects glossary into both Batch and instant worker jobs and hot-reloads edits without restart', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vl-gloss-worker-'));
    const glossaryPath = path.join(tmpDir, 'glossary.json');
    await fs.promises.writeFile(
      glossaryPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            term: 'AcmeCloud',
            reading: 'アクメクラウド',
            misrecognitions: ['悪目クラウド'],
            category: 'service',
          },
        ],
      }),
    );

    const config = loadConfig({
      dataDir: path.join(tmpDir, 'data'),
      configPath: path.join(tmpDir, 'config.json'),
      glossaryPath,
      geminiApiKey: 'test-key',
    });
    config.embeddingDimensions = 8;

    const db = new KikitsugiDb(config.dbPath);
    const mockGemini = new PromptCapturingMockGemini();
    const workerLogs: string[] = [];
    const worker = new KikitsugiWorker({
      config,
      db,
      gemini: mockGemini,
      logger: (m) => workerLogs.push(m),
    });

    try {
      const wav1 = path.join(tmpDir, 'a.wav');
      const wav2 = path.join(tmpDir, 'b.wav');
      const wav3 = path.join(tmpDir, 'c.wav');
      for (const [freq, out] of [
        [440, wav1],
        [520, wav2],
        [600, wav3],
      ] as const) {
        await execFileAsync('ffmpeg', [
          '-y', '-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=1.5`, out,
        ]);
      }

      // 1. Batch job receives initial glossary
      const ing1 = await ingestAudioFile({ config, db }, { sourcePath: wav1, source: 'cli', mode: 'batch' });
      await worker.tick(); // submit batch
      assert.equal(mockGemini.batchPrompts.length, 1);
      const batchPrompt1 = mockGemini.batchPrompts[0][0];
      assert.ok(batchPrompt1.includes(GLOSSARY_ANTI_HALLUCINATION_INSTRUCTION));
      assert.ok(batchPrompt1.includes('AcmeCloud'));
      assert.ok(batchPrompt1.includes('誤変換注意: 悪目クラウド'));
      await worker.tick(); // complete batch
      const batchJob = db.listJobsByRecording(ing1.recording.id).find((j) => j.kind === 'transcribe_batch')!;
      assert.equal(batchJob.resultMeta.glossaryEntries, 1);

      // 2. Edit glossary.json WITHOUT restarting worker -> instant job picks up new term immediately
      await fs.promises.writeFile(
        glossaryPath,
        JSON.stringify({
          version: 1,
          entries: [
            { term: 'AcmeCloud', reading: 'アクメクラウド', category: 'service' },
            { term: 'NovaDesk', reading: 'ノヴァデスク', misrecognitions: ['野場デスク'], category: 'project' },
          ],
        }),
      );

      const ing2 = await ingestAudioFile(
        { config, db },
        { sourcePath: wav2, source: 'cli', mode: 'instant', queueTranscription: false },
      );
      await worker.processRecordingInstant(ing2.recording.id);
      assert.equal(mockGemini.instantPrompts.length, 1);
      const instantPrompt = mockGemini.instantPrompts[0];
      assert.ok(instantPrompt.includes(GLOSSARY_ANTI_HALLUCINATION_INSTRUCTION));
      assert.ok(instantPrompt.includes('AcmeCloud'));
      assert.ok(instantPrompt.includes('NovaDesk'));
      assert.ok(instantPrompt.includes('誤変換注意: 野場デスク'));
      const instantJob = db.listJobsByRecording(ing2.recording.id).find((j) => j.kind === 'transcribe_instant')!;
      assert.equal(instantJob.resultMeta.glossaryEntries, 2);

      // 3. Corrupt glossary.json -> worker logs warning & safely continues Batch job without failing
      await fs.promises.writeFile(glossaryPath, '{ not valid json');
      const ing3 = await ingestAudioFile({ config, db }, { sourcePath: wav3, source: 'cli', mode: 'batch' });
      await worker.tick(); // submit batch
      assert.equal(mockGemini.batchPrompts.length, 2);
      const fallbackPrompt = mockGemini.batchPrompts[1][0];
      assert.ok(!fallbackPrompt.includes(GLOSSARY_ANTI_HALLUCINATION_INSTRUCTION));
      assert.ok(workerLogs.some((l) => l.includes('glossary:') && l.includes('Invalid JSON syntax')));
      assert.equal(db.getRecordingById(ing3.recording.id)!.status, 'batch_pending');
    } finally {
      db.close();
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports CLI glossary show/validate commands including error exit codes', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vl-gloss-cli-'));
    const env = {
      ...process.env,
      KIKITSUGI_DATA_DIR: path.join(tmpDir, 'data'),
      KIKITSUGI_CONFIG_FILE: path.join(tmpDir, 'config.json'),
      KIKITSUGI_ENV_FILE: path.join(tmpDir, 'missing.env'),
    };
    const cliPath = path.resolve('src/cli/main.ts');
    const samplePath = path.resolve('examples/glossary.sample.json');

    try {
      // Valid sample via validate --json
      const okRes = await execFileAsync(
        process.execPath,
        [cliPath, 'glossary', 'validate', '--glossary', samplePath, '--json'],
        { env },
      );
      const okJson = JSON.parse(okRes.stdout) as { valid: boolean; status: string; entryCount: number };
      assert.equal(okJson.valid, true);
      assert.equal(okJson.status, 'loaded');
      assert.equal(okJson.entryCount, 1);

      // Show --prompt prints anti-hallucination prompt preview
      const showRes = await execFileAsync(
        process.execPath,
        [cliPath, 'glossary', 'show', '--glossary', samplePath, '--prompt'],
        { env },
      );
      assert.ok(showRes.stdout.includes(GLOSSARY_ANTI_HALLUCINATION_INSTRUCTION));
      assert.ok(showRes.stdout.includes('架空観測室'));

      // Missing file fails validate with exit code 1
      await assert.rejects(
        execFileAsync(
          process.execPath,
          [cliPath, 'glossary', 'validate', '--glossary', path.join(tmpDir, 'absent.json'), '--json'],
          { env },
        ),
        (err: { code?: number; stdout?: string }) => {
          assert.equal(err.code, 1);
          const parsed = JSON.parse(err.stdout ?? '{}') as { valid: boolean; status: string };
          assert.equal(parsed.valid, false);
          assert.equal(parsed.status, 'missing');
          return true;
        },
      );

      // Corrupted JSON fails validate with exit code 1
      const corruptPath = path.join(tmpDir, 'bad.json');
      await fs.promises.writeFile(corruptPath, '{"entries": [bad]}');
      await assert.rejects(
        execFileAsync(
          process.execPath,
          [cliPath, 'glossary', 'validate', '--glossary', corruptPath, '--json'],
          { env },
        ),
        (err: { code?: number; stdout?: string }) => {
          assert.equal(err.code, 1);
          const parsed = JSON.parse(err.stdout ?? '{}') as { valid: boolean; errors: string[] };
          assert.equal(parsed.valid, false);
          assert.ok(parsed.errors.some((e) => e.includes('Invalid JSON syntax')));
          return true;
        },
      );
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
