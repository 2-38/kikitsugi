import { Type, type Schema } from '@google/genai';
import { mapTrimmedToOriginalMs } from '../audio/timeline.ts';
import { formatGlossaryPromptSection } from '../glossary.ts';
import type {
  ActionItem,
  GeminiSegmentOutput,
  GlossaryEntry,
  GlossaryLimits,
  RecordingInsights,
  RecordingSegmentRecord,
  ScheduleCandidate,
  TranscriptUtterance,
} from '../types.ts';

export const TRANSCRIPTION_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    title: {
      type: Type.STRING,
      description: '録音の簡潔でわかりやすい日本語タイトル（30文字以内目安）',
    },
    summary: {
      type: Type.STRING,
      description: '録音全体の要点まとめ（日本語、3〜6文程度）',
    },
    transcript: {
      type: Type.ARRAY,
      description: '発話ごとの忠実な日本語書き起こし（この音声セグメントの0秒基準のタイムスタンプ付き）',
      items: {
        type: Type.OBJECT,
        properties: {
          start_sec: {
            type: Type.NUMBER,
            description: 'この音声セグメント先頭からの発話開始秒数（小数可）',
          },
          end_sec: {
            type: Type.NUMBER,
            description: 'この音声セグメント先頭からの発話終了秒数（小数可）',
          },
          speaker: {
            type: Type.STRING,
            description: '話者ラベル（話者A, 話者B, 話者C... のように一貫して命名）',
          },
          text: {
            type: Type.STRING,
            description: '発話内容の忠実な書き起こし（固有名詞・数字を正確に保持）',
          },
        },
        required: ['start_sec', 'end_sec', 'speaker', 'text'],
      },
    },
    insights: {
      type: Type.OBJECT,
      properties: {
        atmosphere_tone: {
          type: Type.STRING,
          description:
            '音声そのものから聴き取れる雰囲気・話し方のトーン・感情・テンポ・間や笑いのニュアンス',
        },
        inferred_setting: {
          type: Type.OBJECT,
          description: '環境音・残響・背景音など音声手がかりからの場所・状況の推定（必ず推定であることを前提に記載）',
          properties: {
            description: {
              type: Type.STRING,
              description: '推定される場所・録音状況（例: 静かな室内での1対1の打ち合わせ（推定））',
            },
            cues: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: '推定の根拠となった音声手がかり（例: 室内の軽い残響、キーボード打鍵音、背景雑音なし）',
            },
            confidence: {
              type: Type.STRING,
              enum: ['low', 'medium', 'high'],
            },
          },
          required: ['description', 'cues', 'confidence'],
        },
        decisions: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '会話・メモ内で決まった事項（なければ空配列）',
        },
        action_items: {
          type: Type.ARRAY,
          description: '今後やるべきタスク・宿題（なければ空配列）',
          items: {
            type: Type.OBJECT,
            properties: {
              task: { type: Type.STRING },
              owner: { type: Type.STRING, nullable: true },
              due_hint: { type: Type.STRING, nullable: true },
            },
            required: ['task'],
          },
        },
        schedule_candidates: {
          type: Type.ARRAY,
          description: 'カレンダー予定候補になりそうな日時・予定の言及（なければ空配列）',
          items: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              datetime_hint: { type: Type.STRING },
              details: { type: Type.STRING, nullable: true },
              source_sec: { type: Type.NUMBER, nullable: true },
            },
            required: ['title', 'datetime_hint'],
          },
        },
        topics: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '検索用トピックタグ（3〜8個程度）',
        },
      },
      required: [
        'atmosphere_tone',
        'inferred_setting',
        'decisions',
        'action_items',
        'schedule_candidates',
        'topics',
      ],
    },
  },
  required: ['title', 'summary', 'transcript', 'insights'],
};

export function buildTranscriptionPrompt(options: {
  segmentIndex: number;
  totalSegments: number;
  segmentDurationSec: number;
  hintTitle?: string;
  glossaryEntries?: GlossaryEntry[];
  glossaryLimits?: Partial<GlossaryLimits>;
  glossaryPromptSection?: string;
}): string {
  const segLabel =
    options.totalSegments > 1
      ? `これは長い録音のセグメント ${options.segmentIndex + 1} / ${options.totalSegments}（長さ約 ${options.segmentDurationSec.toFixed(1)} 秒）です。`
      : `この音声の長さは約 ${options.segmentDurationSec.toFixed(1)} 秒です。`;

  const hint = options.hintTitle
    ? `参考ファイル名・仮タイトル: ${options.hintTitle}\n`
    : '';

  const glossarySection =
    typeof options.glossaryPromptSection === 'string' && options.glossaryPromptSection.trim()
      ? options.glossaryPromptSection.trim()
      : options.glossaryEntries && options.glossaryEntries.length > 0
        ? formatGlossaryPromptSection(options.glossaryEntries, options.glossaryLimits).text
        : '';

  return [
    'あなたは高精度な日本語音声理解・議事録アシスタントです。添付された音声を直接聴き取り、指定されたJSONスキーマに従って構造化出力を作成してください。',
    segLabel,
    hint,
    '重要なルール:',
    '1. transcriptは省略や意訳をせず、発話内容を忠実に日本語で書き起こしてください（英語などの外国語が混ざる場合はそのまま正確に記載）。',
    '2. start_sec / end_sec は必ずこの添付音声の先頭を 0.0 秒とした正確な秒数で記載してください（0 〜 ' +
      options.segmentDurationSec.toFixed(1) +
      ' 秒の範囲内）。',
    '3. speaker は「話者A」「話者B」「話者C」のように一貫したラベルを使い、独り言・メモなら「話者A」のみを使用してください。',
    '4. atmosphere_tone には、文字だけでは分からない声のトーン・テンション・速度・落ち着き・ためらい・笑い等の音声的特徴を簡潔に記載してください。',
    '5. inferred_setting には、残響・環境音・マイク距離などの音響手がかりから推定される場所・状況を記載し、断定せず「推定」であることを明示してください。',
    '6. decisions / action_items / schedule_candidates は音声中に実際に言及された内容のみ抽出し、捏造しないでください（該当がなければ空配列）。',
    '7. 出力は有効なJSONオブジェクトのみとし、余計な前置きやマークダウン記号を含めないでください。',
    glossarySection ? `\n${glossarySection}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

export function parseGeminiSegmentOutput(rawText: string): GeminiSegmentOutput {
  const cleaned = stripJsonFences(rawText);
  const parsed = JSON.parse(cleaned) as Partial<GeminiSegmentOutput>;

  const rawTranscript = Array.isArray(parsed.transcript) ? parsed.transcript : [];
  const transcript = rawTranscript
    .filter((u) => u && typeof u.text === 'string' && u.text.trim().length > 0)
    .map((u) => {
      const start = Number.isFinite(Number(u.start_sec)) ? Math.max(0, Number(u.start_sec)) : 0;
      const endRaw = Number.isFinite(Number(u.end_sec)) ? Math.max(start, Number(u.end_sec)) : start + 1;
      return {
        start_sec: start,
        end_sec: Math.max(start, endRaw),
        speaker:
          typeof u.speaker === 'string' && u.speaker.trim() ? u.speaker.trim() : '話者A',
        text: u.text.trim(),
      };
    });

  const rawInsights = parsed.insights ?? ({} as Partial<GeminiSegmentOutput['insights']>);
  const rawSetting = rawInsights.inferred_setting ?? {
    description: '音声手がかりが少なく場所の推定が困難（推定）',
    cues: [],
    confidence: 'low' as const,
  };

  const confidence: 'low' | 'medium' | 'high' =
    rawSetting.confidence === 'high' || rawSetting.confidence === 'medium'
      ? rawSetting.confidence
      : 'low';

  return {
    title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : '無題の録音',
    summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
    transcript,
    insights: {
      atmosphere_tone:
        typeof rawInsights.atmosphere_tone === 'string' ? rawInsights.atmosphere_tone.trim() : '',
      inferred_setting: {
        description:
          typeof rawSetting.description === 'string' && rawSetting.description.trim()
            ? rawSetting.description.trim()
            : '不明（推定）',
        cues: Array.isArray(rawSetting.cues)
          ? rawSetting.cues.map((c) => String(c).trim()).filter(Boolean)
          : [],
        confidence,
      },
      decisions: Array.isArray(rawInsights.decisions)
        ? rawInsights.decisions.map((d) => String(d).trim()).filter(Boolean)
        : [],
      action_items: Array.isArray(rawInsights.action_items)
        ? rawInsights.action_items
            .filter((a) => a && typeof a.task === 'string' && a.task.trim())
            .map((a) => ({
              task: a.task.trim(),
              owner: a.owner ? String(a.owner).trim() : null,
              due_hint: a.due_hint ? String(a.due_hint).trim() : null,
            }))
        : [],
      schedule_candidates: Array.isArray(rawInsights.schedule_candidates)
        ? rawInsights.schedule_candidates
            .filter((s) => s && typeof s.title === 'string' && s.title.trim())
            .map((s) => ({
              title: s.title.trim(),
              datetime_hint: s.datetime_hint ? String(s.datetime_hint).trim() : '',
              details: s.details ? String(s.details).trim() : null,
              source_sec:
                s.source_sec !== null && s.source_sec !== undefined && Number.isFinite(Number(s.source_sec))
                  ? Number(s.source_sec)
                  : null,
            }))
        : [],
      topics: Array.isArray(rawInsights.topics)
        ? rawInsights.topics.map((t) => String(t).trim()).filter(Boolean)
        : [],
    },
  };
}

export interface MergedRecordingResult {
  title: string;
  summary: string;
  utterances: TranscriptUtterance[];
  insights: RecordingInsights;
}

/**
 * Maps segment-relative Gemini outputs back onto the original audio clock
 * and merges multiple segments cleanly into one recording timeline.
 */
export function mergeSegmentOutputs(
  recordingId: string,
  segmentOutputs: Array<{ segment: RecordingSegmentRecord; output: GeminiSegmentOutput }>,
  options: { existingTitle?: string; existingNote?: string | null } = {},
): MergedRecordingResult {
  const ordered = [...segmentOutputs].sort(
    (a, b) => a.segment.segmentIndex - b.segment.segmentIndex,
  );

  const utterances: TranscriptUtterance[] = [];
  const summaries: string[] = [];
  const tones: string[] = [];
  const settingDescriptions: string[] = [];
  const settingCues = new Set<string>();
  let bestConfidence: 'low' | 'medium' | 'high' = 'low';
  const confidenceRank = { low: 1, medium: 2, high: 3 };

  const decisions = new Set<string>();
  const actionItems: ActionItem[] = [];
  const actionKeySet = new Set<string>();
  const scheduleCandidates: ScheduleCandidate[] = [];
  const scheduleKeySet = new Set<string>();
  const topics = new Set<string>();

  let utteranceCounter = 0;

  for (const { segment, output } of ordered) {
    if (output.summary) {
      summaries.push(
        ordered.length > 1
          ? `[パート${segment.segmentIndex + 1}] ${output.summary}`
          : output.summary,
      );
    }
    if (output.insights.atmosphere_tone) {
      tones.push(output.insights.atmosphere_tone);
    }
    if (output.insights.inferred_setting.description) {
      settingDescriptions.push(output.insights.inferred_setting.description);
    }
    for (const cue of output.insights.inferred_setting.cues) {
      settingCues.add(cue);
    }
    if (
      confidenceRank[output.insights.inferred_setting.confidence] >
      confidenceRank[bestConfidence]
    ) {
      bestConfidence = output.insights.inferred_setting.confidence;
    }

    for (const d of output.insights.decisions) decisions.add(d);
    for (const a of output.insights.action_items) {
      const k = `${a.task}|${a.owner ?? ''}|${a.due_hint ?? ''}`;
      if (!actionKeySet.has(k)) {
        actionKeySet.add(k);
        actionItems.push({ task: a.task, owner: a.owner ?? null, dueHint: a.due_hint ?? null });
      }
    }
    for (const s of output.insights.schedule_candidates) {
      const mappedMs =
        s.source_sec !== null && s.source_sec !== undefined
          ? mapTrimmedToOriginalMs(s.source_sec * 1000, segment.timelineMap)
          : segment.originalStartMs;
      const k = `${s.title}|${s.datetime_hint}`;
      if (!scheduleKeySet.has(k)) {
        scheduleKeySet.add(k);
        scheduleCandidates.push({
          title: s.title,
          datetimeHint: s.datetime_hint,
          details: s.details ?? null,
          startMs: mappedMs,
        });
      }
    }
    for (const t of output.insights.topics) topics.add(t);

    for (const u of output.transcript) {
      const mappedStart = mapTrimmedToOriginalMs(u.start_sec * 1000, segment.timelineMap);
      const mappedEndRaw = mapTrimmedToOriginalMs(u.end_sec * 1000, segment.timelineMap);
      const mappedEnd = Math.max(mappedStart, mappedEndRaw);
      utterances.push({
        recordingId,
        segmentIndex: segment.segmentIndex,
        utteranceIndex: utteranceCounter++,
        startMs: mappedStart,
        endMs: mappedEnd,
        speakerKey: u.speaker || '話者A',
        text: u.text,
      });
    }
  }

  utterances.sort((a, b) => a.startMs - b.startMs || a.utteranceIndex - b.utteranceIndex);

  const generatedTitle = ordered[0]?.output.title?.trim();
  const title =
    generatedTitle && generatedTitle !== '無題の録音'
      ? generatedTitle
      : options.existingTitle || '無題の録音';

  const summary = summaries.join('\n\n');

  const insights: RecordingInsights = {
    summary,
    atmosphereTone: Array.from(new Set(tones)).join(' / '),
    inferredSetting: {
      description: Array.from(new Set(settingDescriptions)).join(' / ') || '不明（推定）',
      cues: Array.from(settingCues),
      confidence: bestConfidence,
      isInferred: true,
    },
    decisions: Array.from(decisions),
    actionItems,
    scheduleCandidates,
    topics: Array.from(topics),
    existingNote: options.existingNote ?? null,
  };

  return { title, summary, utterances, insights };
}
