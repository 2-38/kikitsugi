import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeSpeechTimeline,
  formatTimestamp,
  mapOriginalToTrimmedMs,
  mapTrimmedToOriginalMs,
  parseSilenceDetectOutput,
  planAudioSegments,
} from '../src/audio/timeline.ts';
import { mergeSegmentOutputs, parseGeminiSegmentOutput } from '../src/gemini/prompts.ts';
import type { RecordingSegmentRecord } from '../src/types.ts';

describe('audio timeline & silence mapping', () => {
  it('parses ffmpeg silencedetect output including trailing EOF silence', () => {
    const stderr = `
[silencedetect @ 0x1] silence_start: 10.5
[silencedetect @ 0x1] silence_end: 16.0 | silence_duration: 5.5
[silencedetect @ 0x1] silence_start: 40.0
`;
    const silences = parseSilenceDetectOutput(stderr, 45_000);
    assert.deepEqual(silences, [
      { startMs: 10_500, endMs: 16_000 },
      { startMs: 40_000, endMs: 45_000 },
    ]);
  });

  it('trims long silences while keeping exact trimmed -> original mapping with padding', () => {
    // 60s total audio: speech 0-10s, silence 10-20s (10s), speech 20-35s, short pause 35-36s (1s, kept), speech 36-60s
    const silences = [
      { startMs: 10_000, endMs: 20_000 },
      { startMs: 35_000, endMs: 36_000 },
    ];
    const timeline = computeSpeechTimeline(silences, 60_000, {
      minSilenceMs: 2500,
      paddingMs: 500,
    });

    assert.equal(timeline.allSilenceFallback, false);
    assert.equal(timeline.intervals.length, 2);
    // First kept span: 0 -> 10500 (includes 500ms trailing pad)
    assert.deepEqual(timeline.intervals[0], {
      trimmedStartMs: 0,
      trimmedEndMs: 10_500,
      originalStartMs: 0,
      originalEndMs: 10_500,
    });
    // Second kept span: 19500 -> 60000 (includes 500ms leading pad; 1s short pause stays intact)
    assert.deepEqual(timeline.intervals[1], {
      trimmedStartMs: 10_500,
      trimmedEndMs: 51_000,
      originalStartMs: 19_500,
      originalEndMs: 60_000,
    });
    assert.equal(timeline.trimmedDurationMs, 51_000);
    assert.equal(timeline.silenceRemovedMs, 9_000);

    // Check trimmed -> original mapping across the gap
    assert.equal(mapTrimmedToOriginalMs(0, timeline.intervals), 0);
    assert.equal(mapTrimmedToOriginalMs(5_000, timeline.intervals), 5_000);
    // 10_500 + 2_000 = 12_500 trimmed -> 19_500 + 2_000 = 21_500 original
    assert.equal(mapTrimmedToOriginalMs(12_500, timeline.intervals), 21_500);
    assert.equal(mapTrimmedToOriginalMs(51_000, timeline.intervals), 60_000);

    // Inverse mapping round-trip
    assert.equal(mapOriginalToTrimmedMs(21_500, timeline.intervals), 12_500);
  });

  it('falls back gracefully when entire audio is silence', () => {
    const timeline = computeSpeechTimeline([{ startMs: 0, endMs: 8_000 }], 8_000, {
      minSilenceMs: 2500,
      paddingMs: 300,
    });
    assert.equal(timeline.allSilenceFallback, true);
    assert.equal(timeline.trimmedDurationMs, 8_000);
    assert.equal(mapTrimmedToOriginalMs(4_000, timeline.intervals), 4_000);
  });

  it('splits long recordings into 15-30m segments preserving exact original clock mapping', () => {
    // 55 minutes of continuous speech with a 5-minute silence at 22m-27m
    const totalMs = 60 * 60 * 1000;
    const silences = [{ startMs: 22 * 60 * 1000, endMs: 27 * 60 * 1000 }];
    const timeline = computeSpeechTimeline(silences, totalMs, {
      minSilenceMs: 2500,
      paddingMs: 0,
    });

    const segments = planAudioSegments(timeline.intervals, {
      targetSegmentMs: 20 * 60 * 1000,
      maxSegmentMs: 30 * 60 * 1000,
    });

    // Segment 0: 0..22m (22m <= 30m max, >= 20m target -> flushed at natural silence boundary!)
    // Remaining 33m (27m..60m original) > 30m max -> sliced at 20m target into Segment 1 (27m..47m) & Segment 2 (47m..60m)
    assert.equal(segments.length, 3);
    assert.equal(segments[0].durationTrimmedMs, 22 * 60 * 1000);
    assert.equal(segments[1].durationTrimmedMs, 20 * 60 * 1000);
    assert.equal(segments[2].durationTrimmedMs, 13 * 60 * 1000);

    // Check segment-local timestamp mapping back to original clock
    assert.equal(mapTrimmedToOriginalMs(60_000, segments[0].intervals), 60_000);
    assert.equal(mapTrimmedToOriginalMs(60_000, segments[1].intervals), 28 * 60 * 1000);
    assert.equal(mapTrimmedToOriginalMs(60_000, segments[2].intervals), 48 * 60 * 1000);
  });

  it('merges multi-segment Gemini JSON outputs into one coherent timeline', () => {
    const seg0: RecordingSegmentRecord = {
      id: 1,
      recordingId: 'rec_1',
      segmentIndex: 0,
      filePath: '/tmp/s0.m4a',
      mimeType: 'audio/mp4',
      durationTrimmedMs: 10_000,
      originalStartMs: 0,
      originalEndMs: 10_000,
      timelineMap: [
        { trimmedStartMs: 0, trimmedEndMs: 10_000, originalStartMs: 0, originalEndMs: 10_000 },
      ],
      remoteFileName: null,
      remoteFileUri: null,
      createdAt: new Date().toISOString(),
    };
    const seg1: RecordingSegmentRecord = {
      id: 2,
      recordingId: 'rec_1',
      segmentIndex: 1,
      filePath: '/tmp/s1.m4a',
      mimeType: 'audio/mp4',
      durationTrimmedMs: 10_000,
      originalStartMs: 25_000,
      originalEndMs: 35_000,
      timelineMap: [
        { trimmedStartMs: 0, trimmedEndMs: 10_000, originalStartMs: 25_000, originalEndMs: 35_000 },
      ],
      remoteFileName: null,
      remoteFileUri: null,
      createdAt: new Date().toISOString(),
    };

    const out0 = parseGeminiSegmentOutput(
      JSON.stringify({
        title: '設計ミーティング',
        summary: '前半ではアーキテクチャを決定。',
        transcript: [{ start_sec: 1.5, end_sec: 4.5, speaker: '話者A', text: 'SQLiteにしましょう。' }],
        insights: {
          atmosphere_tone: '落ち着いた議論',
          inferred_setting: { description: '静かな室内', cues: ['反響が少ない'], confidence: 'medium' },
          decisions: ['SQLite採用'],
          action_items: [{ task: 'スキーマ作成', owner: '話者A', due_hint: '明日' }],
          schedule_candidates: [{ title: 'レビュー', datetime_hint: '金曜15時', source_sec: 3.0 }],
          topics: ['SQLite'],
        },
      }),
    );

    const out1 = parseGeminiSegmentOutput(
      '```json\n' +
        JSON.stringify({
          title: '後半',
          summary: '後半ではBatch運用を確認。',
          transcript: [{ start_sec: 2.0, end_sec: 6.0, speaker: '話者B', text: 'Batch APIなら半額です。' }],
          insights: {
            atmosphere_tone: '前向きなトーン',
            inferred_setting: { description: '静かな室内', cues: ['キーボード音'], confidence: 'high' },
            decisions: ['SQLite採用', 'Batch APIを既定にする'],
            action_items: [],
            schedule_candidates: [{ title: 'リリース確認', datetime_hint: '来週月曜', source_sec: 4.0 }],
            topics: ['Batch API'],
          },
        }) +
        '\n```',
    );

    const merged = mergeSegmentOutputs('rec_1', [
      { segment: seg1, output: out1 },
      { segment: seg0, output: out0 },
    ]);

    assert.equal(merged.title, '設計ミーティング');
    assert.equal(merged.utterances.length, 2);
    assert.equal(merged.utterances[0].startMs, 1_500);
    assert.equal(merged.utterances[1].startMs, 27_000);
    assert.equal(merged.utterances[1].endMs, 31_000);
    assert.equal(merged.insights.inferredSetting.isInferred, true);
    assert.equal(merged.insights.inferredSetting.confidence, 'high');
    assert.deepEqual(merged.insights.decisions, ['SQLite採用', 'Batch APIを既定にする']);
    assert.equal(merged.insights.scheduleCandidates[1].startMs, 29_000);
    assert.equal(formatTimestamp(3_665_000), '01:01:05');
  });
});
