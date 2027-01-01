import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildSearchChunksForRecording, KikitsugiDb } from '../src/db/database.ts';
import { calculateUsageCostUsd } from '../src/pricing.ts';

describe('SQLite storage, Japanese FTS5, and hybrid vector search', () => {
  it('supports Japanese + English FTS5, cosine vector search, hybrid fusion, speaker rename, and budget tracking', () => {
    const db = new KikitsugiDb(':memory:');
    try {
      const r1 = db.createRecording({
        title: '棚の組み立てメモ',
        source: 'browser',
        status: 'completed',
        durationMs: 120_000,
        summary: '棚板と固定具の組み立て方を確認した。',
        insights: {
          summary: '棚板と固定具の組み立て方を確認した。',
          atmosphereTone: '落ち着いた技術メモ',
          inferredSetting: {
            description: '静かな書斎（推定）',
            cues: ['キーボード音'],
            confidence: 'medium',
            isInferred: true,
          },
          decisions: ['SQLite FTS5を使う'],
          actionItems: [{ task: 'systemdユニットを作成する', owner: '話者A' }],
          scheduleCandidates: [],
          topics: ['Linux', 'SQLite', 'Gemini'],
        },
      });

      const r2 = db.createRecording({
        title: '架空の温泉旅行の相談',
        source: 'upload',
        status: 'completed',
        durationMs: 90_000,
        summary: '週末に温泉宿へ行く計画を相談した。',
        insights: {
          summary: '週末に温泉宿へ行く計画を相談した。',
          atmosphereTone: '楽しい会話',
          inferredSetting: {
            description: 'カフェ（推定）',
            cues: ['周囲の話し声'],
            confidence: 'medium',
            isInferred: true,
          },
          decisions: ['列車を予約する'],
          actionItems: [],
          scheduleCandidates: [{ title: '旅の出発', datetime_hint: '土曜9時', startMs: 45_000 } as never],
          topics: ['温泉', '旅行'],
        },
      });

      db.replaceTranscript(r1.id, [
        {
          recordingId: r1.id,
          segmentIndex: 0,
          utteranceIndex: 0,
          startMs: 12_000,
          endMs: 25_000,
          speakerKey: '話者A',
          text: '棚板の寸法を部品番号 KIT-24A の図面で確認する。',
        },
      ]);
      db.replaceTranscript(r2.id, [
        {
          recordingId: r2.id,
          segmentIndex: 0,
          utteranceIndex: 0,
          startMs: 45_000,
          endMs: 60_000,
          speakerKey: '話者A',
          text: '土曜日の朝に駅から宿へ移動して露天風呂に入ろう。',
        },
      ]);

      const chunks1 = db.replaceTextSearchChunks(
        r1.id,
        buildSearchChunksForRecording(r1.id, r1.title, db.getTranscript(r1.id), r1.insights),
      );
      const chunks2 = db.replaceTextSearchChunks(
        r2.id,
        buildSearchChunksForRecording(r2.id, r2.title, db.getTranscript(r2.id), r2.insights),
      );

      // Synthetic unit-direction embeddings:
      // dim 0 = server/tech, dim 1 = travel/onsen, dim 2 = audio vibe
      db.upsertEmbeddings([
        ...chunks1.map((c) => ({
          chunkId: c.id,
          recordingId: r1.id,
          modality: 'text' as const,
          model: 'gemini-embedding-2',
          vector: [0.95, 0.05, 0.1, 0.0],
        })),
        ...chunks2.map((c) => ({
          chunkId: c.id,
          recordingId: r2.id,
          modality: 'text' as const,
          model: 'gemini-embedding-2',
          vector: [0.05, 0.96, 0.1, 0.0],
        })),
      ]);

      // Add opt-in audio clip highlight on r2
      db.addAudioClipEmbedding({
        recordingId: r2.id,
        startMs: 45_000,
        endMs: 55_000,
        label: '楽しそうな笑い声と温泉の話',
        model: 'gemini-embedding-2',
        vector: [0.0, 0.3, 0.95, 0.0],
      });

      // 1. Japanese 2-char FTS5 search ("寸法")
      const ftsJp = db.search({ query: '寸法', mode: 'fts' });
      assert.ok(ftsJp.length >= 1);
      assert.equal(ftsJp[0].recordingId, r1.id);
      assert.equal(ftsJp[0].startMs, 12_000);

      // 2. English alphanumeric FTS5 search ("KIT-24A")
      const ftsEn = db.search({ query: 'KIT-24A', mode: 'fts' });
      assert.ok(ftsEn.length >= 1);
      assert.equal(ftsEn[0].recordingId, r1.id);

      // 3. Semantic vector search without exact lexical match ("リラックスできる宿" -> travel vector)
      const vecHits = db.search({
        query: 'リラックスできる宿',
        queryVector: [0.02, 0.99, 0.05, 0.0],
        mode: 'hybrid',
      });
      assert.ok(vecHits.length >= 1);
      assert.equal(vecHits[0].recordingId, r2.id);
      assert.ok(vecHits[0].matchSources.includes('vector'));

      // 4. Audio-native vector match
      const audioHits = db.search({
        query: '笑い声',
        queryVector: [0.0, 0.2, 0.98, 0.0],
        mode: 'vector',
      });
      assert.ok(audioHits.length >= 1);
      assert.equal(audioHits[0].chunkType, 'audio_clip');
      assert.ok(audioHits[0].matchSources.includes('audio_vector'));
      assert.equal(audioHits[0].startMs, 45_000);

      // 5. Speaker rename persists and immediately updates transcript & FTS5
      db.renameSpeaker(r1.id, '話者A', '案');
      const transcript = db.getTranscript(r1.id);
      assert.equal(transcript[0].speakerLabel, '案');
      const speakerSearch = db.search({ query: '案', mode: 'fts' });
      assert.ok(speakerSearch.some((h) => h.recordingId === r1.id));

      // 6. Monthly budget aggregation
      const cost1 = calculateUsageCostUsd({
        model: 'gemini-4-neon',
        mode: 'batch',
        modality: 'audio',
        inputTokens: 100_000,
        outputTokens: 10_000,
        thoughtTokens: 5_000,
      });
      db.recordUsage({
        recordingId: r1.id,
        model: 'gemini-4-neon',
        mode: 'batch',
        modality: 'audio',
        operation: 'transcribe_batch',
        inputTokens: 100_000,
        outputTokens: 10_000,
        thoughtTokens: 5_000,
        cachedTokens: 0,
        totalTokens: 115_000,
        estimatedUsd: cost1,
      });

      const budget = db.getBudgetStatus(100);
      assert.equal(budget.totalCalls, 1);
      // 0.1M * $1.50 + 0.015M * $7.50 = 0.15 + 0.1125 = 0.2625
      assert.equal(budget.spentUsd, 0.2625);
      assert.equal(budget.remainingUsd, 99.7375);
      assert.equal(budget.breakdown.length, 1);
    } finally {
      db.close();
    }
  });
});
