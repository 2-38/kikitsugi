import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  computeSha256,
  detectSilence,
  extractAudioClip,
  extractTrimmedSegmentAudio,
  probeAudio,
  transcodePlaybackM4a,
} from '../src/audio/ffmpeg.ts';
import {
  computeSpeechTimeline,
  mapTrimmedToOriginalMs,
  planAudioSegments,
} from '../src/audio/timeline.ts';
import { loadConfig } from '../src/config.ts';
import { KikitsugiDb } from '../src/db/database.ts';
import { ingestPath, scanInboxFolder } from '../src/pipeline/ingest.ts';

const execFileAsync = promisify(execFile);

async function generateSyntheticAudioWithSilence(outPath: string): Promise<void> {
  // 3s 440Hz tone + 5s pure silence + 4s 660Hz tone = 12s WAV
  await execFileAsync('ffmpeg', [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=3',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=44100:cl=mono:d=5',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=660:duration=4',
    '-filter_complex',
    '[0:a][1:a][2:a]concat=n=3:v=0:a=1[a]',
    '-map',
    '[a]',
    '-ac',
    '1',
    '-ar',
    '44100',
    outPath,
  ]);
}

describe('ffmpeg local audio preprocessing & ingest', () => {
  it('detects silence, trims audio accurately, maps timestamps back, and preserves originals', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vl-ffmpeg-'));
    try {
      const origWav = path.join(tmpDir, 'sample.wav');
      await generateSyntheticAudioWithSilence(origWav);
      const origHashBefore = await computeSha256(origWav);

      const probe = await probeAudio(origWav);
      assert.ok(probe.durationMs >= 11_800 && probe.durationMs <= 12_200, `got ${probe.durationMs}ms`);

      const playbackPath = path.join(tmpDir, 'playback.m4a');
      await transcodePlaybackM4a(origWav, playbackPath);
      const pbProbe = await probeAudio(playbackPath);
      assert.ok(pbProbe.durationMs >= 11_500);

      const silences = await detectSilence(playbackPath, pbProbe.durationMs, {
        noiseDb: -38,
        minSilenceSec: 2.5,
      });
      assert.equal(silences.length, 1);
      assert.ok(silences[0].startMs >= 2_800 && silences[0].startMs <= 3_300);
      assert.ok(silences[0].endMs >= 7_800 && silences[0].endMs <= 8_300);

      const timeline = computeSpeechTimeline(silences, pbProbe.durationMs, {
        minSilenceMs: 2500,
        paddingMs: 350,
      });
      assert.equal(timeline.intervals.length, 2);
      assert.ok(timeline.silenceRemovedMs >= 4_000, `removed ${timeline.silenceRemovedMs}ms`);

      const plans = planAudioSegments(timeline.intervals);
      assert.equal(plans.length, 1);

      const segPath = path.join(tmpDir, 'seg0.m4a');
      await extractTrimmedSegmentAudio(playbackPath, plans[0], segPath, tmpDir);
      const segProbe = await probeAudio(segPath);
      assert.ok(
        Math.abs(segProbe.durationMs - timeline.trimmedDurationMs) < 500,
        `seg=${segProbe.durationMs} vs planned=${timeline.trimmedDurationMs}`,
      );

      // A timestamp 1s into the second speech region (trimmed ~4.7s) maps to ~9.0s original
      const secondRegionTrimmedMs = timeline.intervals[1].trimmedStartMs + 1_000;
      const mappedOriginal = mapTrimmedToOriginalMs(secondRegionTrimmedMs, plans[0].intervals);
      assert.ok(mappedOriginal >= 8_400 && mappedOriginal <= 9_300, `mapped=${mappedOriginal}`);

      // Clip extraction enforces <= 180s hard cap
      const clipPath = path.join(tmpDir, 'clip.mp3');
      const clip = await extractAudioClip(playbackPath, 1_000, 4_000, clipPath);
      assert.equal(clip.durationMs, 3_000);
      assert.ok(fs.existsSync(clipPath));

      await assert.rejects(
        () => extractAudioClip(playbackPath, 0, 181_000, path.join(tmpDir, 'too-long.mp3')),
        /180 seconds/,
      );

      // Original file untouched
      const origHashAfter = await computeSha256(origWav);
      assert.equal(origHashAfter, origHashBefore);
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('ingests DR-40XP multi-file sessions, deduplicates by SHA-256, and scans inbox untouched', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vl-ingest-'));
    const configPath = path.join(tmpDir, 'config.json');
    const dataDir = path.join(tmpDir, 'data');
    const drDir = path.join(tmpDir, 'dr40xp');
    await fs.promises.mkdir(drDir, { recursive: true });

    const config = loadConfig({ dataDir, configPath, geminiApiKey: null });
    const db = new KikitsugiDb(config.dbPath);

    try {
      const f1 = path.join(drDir, 'DR0001_0001.wav');
      const f2 = path.join(drDir, 'DR0001_0002.wav');
      await execFileAsync('ffmpeg', [
        '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', f1,
      ]);
      await execFileAsync('ffmpeg', [
        '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=2', f2,
      ]);

      const grouped = await ingestPath({ config, db }, drDir, { groupSessions: true });
      assert.equal(grouped.length, 1);
      assert.equal(grouped[0].deduplicated, false);
      assert.equal(grouped[0].recording.originalPaths.length, 2);
      assert.ok(grouped[0].recording.durationMs >= 3_800);

      // Re-ingesting same grouped session deduplicates via composite SHA-256
      const dup = await ingestPath({ config, db }, drDir, { groupSessions: true });
      assert.equal(dup.length, 1);
      assert.equal(dup[0].deduplicated, true);
      assert.equal(dup[0].recording.id, grouped[0].recording.id);

      // Inbox scan ingests new file and leaves original in inbox untouched
      const inboxFile = path.join(config.inboxDir, 'memo.wav');
      await fs.promises.copyFile(f1, inboxFile);
      const scan1 = await scanInboxFolder({ config, db }, { minAgeMs: 0 });
      assert.equal(scan1.ingested.length, 1);
      assert.ok(fs.existsSync(inboxFile));

      const scan2 = await scanInboxFolder({ config, db }, { minAgeMs: 0 });
      assert.equal(scan2.ingested.length, 0);
      assert.equal(scan2.skippedDuplicates, 1);
    } finally {
      db.close();
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
