import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  detectSpeechFromPcm16k,
  resolveSileroModelPath,
  SILERO_SAMPLE_RATE,
} from '../src/audio/silero-vad.ts';
import {
  computeTimelineFromSpeechSegments,
  extractSpeechSegmentsFromProbabilities,
  mapOriginalToTrimmedMs,
  mapTrimmedToOriginalMs,
} from '../src/audio/timeline.ts';
import { loadConfig } from '../src/config.ts';
import { KikitsugiDb } from '../src/db/database.ts';
import { ingestAudioFile } from '../src/pipeline/ingest.ts';
import type { VadStats } from '../src/types.ts';

const execFileAsync = promisify(execFile);

async function generateToneWithLongSilence(outPath: string): Promise<void> {
  // 2s tone + 6s pure silence + 2s tone = 10s WAV
  await execFileAsync('ffmpeg', [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=2',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=16000:cl=mono:d=6',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=660:duration=2',
    '-filter_complex',
    '[0:a][1:a][2:a]concat=n=3:v=0:a=1[a]',
    '-map',
    '[a]',
    '-ac',
    '1',
    '-ar',
    '16000',
    outPath,
  ]);
}

describe('Silero VAD speech timeline, ONNX runtime, and automatic energy fallback', () => {
  it('extracts speech segments with hysteresis and preserves short interjections without clipping', () => {
    // 32ms per frame: build 200 frames (6.4s)
    const probs = new Float32Array(200).fill(0.05);
    // Short interjection (~160ms = 5 frames) around 1.6s (frame 50..54)
    for (let i = 50; i < 55; i++) probs[i] = 0.45;
    // Brief single-frame glitch (32ms < minSpeechMs 64ms) at frame 100 -> must be ignored
    probs[100] = 0.8;
    // Longer utterance around 4.8s (frame 150..170) with hysteresis tail >= 0.15
    for (let i = 150; i < 165; i++) probs[i] = 0.72;
    for (let i = 165; i < 170; i++) probs[i] = 0.2; // above negThr 0.15 -> stays inside speech

    const segs = extractSpeechSegmentsFromProbabilities(probs, 6_400, {
      frameDurationMs: 32,
      positiveThreshold: 0.28,
      negativeThreshold: 0.15,
      minSpeechMs: 64,
    });

    assert.equal(segs.length, 2);
    assert.equal(segs[0].startMs, 50 * 32);
    assert.equal(segs[0].endMs, 55 * 32);
    assert.equal(segs[1].startMs, 150 * 32);
    assert.equal(segs[1].endMs, 170 * 32);
  });

  it('applies generous padding, merges gaps < 2.5s, preserves leading ambient window, and maps timestamps accurately', () => {
    // 100s audio with speech bursts at:
    // - 41.0s - 41.8s (short interjection, e.g. "鹿じゃない？")
    // - 57.5s - 60.0s and 63.0s - 66.0s (padded -> 56.5-61.0 and 62.0-67.0 -> gap 1.0s < 2.5s -> merged!)
    // - 90.0s - 92.0s (late utterance)
    const timeline = computeTimelineFromSpeechSegments(
      [
        { startMs: 41_000, endMs: 41_800 },
        { startMs: 57_500, endMs: 60_000 },
        { startMs: 63_000, endMs: 66_000 },
        { startMs: 90_000, endMs: 92_000 },
      ],
      100_000,
      {
        paddingMs: 1_000,
        mergeGapMs: 2_500,
        leadingAmbientMs: 2_500,
      },
    );

    assert.equal(timeline.allSilenceFallback, false);
    assert.equal(timeline.intervals.length, 4);

    // 1. Leading ambient window: 0 - 2.5s
    assert.deepEqual(timeline.intervals[0], {
      trimmedStartMs: 0,
      trimmedEndMs: 2_500,
      originalStartMs: 0,
      originalEndMs: 2_500,
    });
    // 2. Short interjection with +/-1.0s padding: 40.0s - 42.8s (len 2.8s)
    assert.deepEqual(timeline.intervals[1], {
      trimmedStartMs: 2_500,
      trimmedEndMs: 5_300,
      originalStartMs: 40_000,
      originalEndMs: 42_800,
    });
    // 3. Merged dialogue span: 56.5s - 67.0s (len 10.5s)
    assert.deepEqual(timeline.intervals[2], {
      trimmedStartMs: 5_300,
      trimmedEndMs: 15_800,
      originalStartMs: 56_500,
      originalEndMs: 67_000,
    });
    // 4. Late utterance: 89.0s - 93.0s (len 4.0s)
    assert.deepEqual(timeline.intervals[3], {
      trimmedStartMs: 15_800,
      trimmedEndMs: 19_800,
      originalStartMs: 89_000,
      originalEndMs: 93_000,
    });

    assert.equal(timeline.trimmedDurationMs, 19_800);
    assert.equal(timeline.silenceRemovedMs, 80_200);

    // Exact piecewise trimmed -> original mapping across every kept island
    assert.equal(mapTrimmedToOriginalMs(1_000, timeline.intervals), 1_000);
    assert.equal(mapTrimmedToOriginalMs(3_500, timeline.intervals), 41_000);
    assert.equal(mapTrimmedToOriginalMs(6_300, timeline.intervals), 57_500);
    assert.equal(mapTrimmedToOriginalMs(16_800, timeline.intervals), 90_000);

    // Round-trip inverse mapping
    assert.equal(mapOriginalToTrimmedMs(41_000, timeline.intervals), 3_500);
    assert.equal(mapOriginalToTrimmedMs(90_000, timeline.intervals), 16_800);
  });

  it('falls back to keeping entire recording untouched when zero speech segments are detected', () => {
    const timeline = computeTimelineFromSpeechSegments([], 30_000);
    assert.equal(timeline.allSilenceFallback, true);
    assert.equal(timeline.trimmedDurationMs, 30_000);
    assert.equal(timeline.silenceRemovedMs, 0);
    assert.equal(mapTrimmedToOriginalMs(12_345, timeline.intervals), 12_345);
  });

  it('loads bundled Silero VAD v5 ONNX model on CPU and runs inference cleanly', async () => {
    const modelPath = resolveSileroModelPath();
    assert.ok(fs.existsSync(modelPath), `model should exist at ${modelPath}`);

    // 1 second of silence -> 0 speech segments
    const silencePcm = new Float32Array(SILERO_SAMPLE_RATE);
    const res = await detectSpeechFromPcm16k(silencePcm);
    assert.equal(res.speechSegments.length, 0);
    assert.ok(res.frameCount >= 31);
  });

  it('records silero VAD stats by default, supports explicit energy mode, and falls back to energy if ONNX model is missing', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vl-vad-fb-'));
    const wavPath = path.join(tmpDir, 'tone-silence.wav');
    await generateToneWithLongSilence(wavPath);

    try {
      // 1. Default Silero VAD run
      const cfgSilero = loadConfig({
        dataDir: path.join(tmpDir, 'd1'),
        configPath: path.join(tmpDir, 'c1.json'),
        geminiApiKey: null,
        vadEngine: 'silero',
      });
      const db1 = new KikitsugiDb(cfgSilero.dbPath);
      try {
        const ing = await ingestAudioFile(
          { config: cfgSilero, db: db1 },
          { sourcePath: wavPath, source: 'cli', queueTranscription: false },
        );
        const vad = ing.recording.metadata.vad as VadStats;
        assert.equal(vad.engine, 'silero');
        assert.equal(vad.requestedEngine, 'silero');
        assert.equal(vad.fallbackReason, null);
        // Synthetic sine wave is non-speech -> safe allSilenceFallback keeps full audio
        assert.equal(vad.allSilenceFallback, true);
        assert.equal(vad.trimmedMs, vad.originalMs);
      } finally {
        db1.close();
      }

      // 2. Explicit --vad energy trims the 6s silence directly
      const cfgEnergy = loadConfig({
        dataDir: path.join(tmpDir, 'd2'),
        configPath: path.join(tmpDir, 'c2.json'),
        geminiApiKey: null,
        vadEngine: 'energy',
      });
      const db2 = new KikitsugiDb(cfgEnergy.dbPath);
      try {
        const ing = await ingestAudioFile(
          { config: cfgEnergy, db: db2 },
          { sourcePath: wavPath, source: 'cli', vadEngine: 'energy', queueTranscription: false },
        );
        const vad = ing.recording.metadata.vad as VadStats;
        assert.equal(vad.engine, 'energy');
        assert.equal(vad.requestedEngine, 'energy');
        assert.equal(vad.fallbackReason, null);
        assert.ok(vad.silenceRemovedMs >= 4_500, `expected >=4.5s trimmed, got ${vad.silenceRemovedMs}`);
        assert.ok(vad.savedPercent >= 45, `expected >=45% saved, got ${vad.savedPercent}`);
      } finally {
        db2.close();
      }

      // 3. Missing ONNX model triggers automatic fallback from silero -> energy
      const cfgMissing = loadConfig({
        dataDir: path.join(tmpDir, 'd3'),
        configPath: path.join(tmpDir, 'c3.json'),
        geminiApiKey: null,
        vadEngine: 'silero',
        vadModelPath: path.join(tmpDir, 'does-not-exist.onnx'),
      });
      const db3 = new KikitsugiDb(cfgMissing.dbPath);
      const warnings: string[] = [];
      try {
        const ing = await ingestAudioFile(
          { config: cfgMissing, db: db3, logger: (m) => warnings.push(m) },
          { sourcePath: wavPath, source: 'cli', queueTranscription: false },
        );
        const vad = ing.recording.metadata.vad as VadStats;
        assert.equal(vad.requestedEngine, 'silero');
        assert.equal(vad.engine, 'energy');
        assert.ok(vad.fallbackReason && vad.fallbackReason.includes('not found'));
        assert.ok(vad.silenceRemovedMs >= 4_500);
        assert.ok(warnings.some((w) => w.includes('falling back to energy')));
      } finally {
        db3.close();
      }
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
