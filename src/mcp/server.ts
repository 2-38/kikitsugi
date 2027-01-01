#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { formatTimestamp } from '../audio/timeline.ts';
import { loadConfig } from '../config.ts';
import { KikitsugiDb } from '../db/database.ts';
import { LiveGeminiClient } from '../gemini/client.ts';
import { KikitsugiWorker } from '../pipeline/worker.ts';
import type { PlaudSyncStage, RecordingSource, RecordingStatus } from '../types.ts';

export function createKikitsugiMcpServer(options: { dataDir?: string } = {}) {
  const config = loadConfig({ dataDir: options.dataDir, envFilePath: null, geminiApiKey: null });
  const db = new KikitsugiDb(config.dbPath, { readOnly: true });
  const gemini = new LiveGeminiClient(null);
  const worker = new KikitsugiWorker({
    config,
    db,
    gemini,
    logger: (m) => console.error(`[kikitsugi-mcp] ${m}`),
  });

  const server = new McpServer({
    name: 'kikitsugi',
    version: '0.1.0',
  });

  server.registerTool(
    'list_recordings',
    {
      description: 'List private voice recordings with optional filters (status, source, date range, text query).',
      inputSchema: {
        status: z
          .enum([
            'stored',
            'queued',
            'preprocessing',
            'batch_pending',
            'batch_running',
            'processing',
            'completed',
            'failed',
          ])
          .optional(),
        source: z.enum(['browser', 'upload', 'cli', 'inbox', 'plaud']).optional(),
        from: z.string().optional().describe('ISO-8601 start timestamp filter'),
        to: z.string().optional().describe('ISO-8601 end timestamp filter'),
        query: z.string().optional().describe('Filter by title or summary substring'),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
      },
    },
    async (args) => {
      const recordings = db.listRecordings({
        status: args.status as RecordingStatus | undefined,
        source: args.source as RecordingSource | undefined,
        from: args.from,
        to: args.to,
        query: args.query,
        limit: args.limit,
        offset: args.offset,
      });

      const payload = {
        total: db.countRecordings(),
        count: recordings.length,
        recordings: recordings.map((r) => ({
          id: r.id,
          title: r.title,
          source: r.source,
          externalId: r.externalId,
          status: r.status,
          recordedAt: r.recordedAt,
          durationMs: r.durationMs,
          durationFormatted: formatTimestamp(r.durationMs),
          summary: r.summary,
          model: r.model,
          processingMode: r.processingMode,
        })),
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    },
  );

  server.registerTool(
    'get_recording',
    {
      description:
        'Get full details of a recording including structured insights, speaker labels, and timestamped Japanese transcript.',
      inputSchema: {
        id: z.string().describe('Recording ID (e.g., rec_...)'),
        includeTranscript: z.boolean().default(true),
      },
    },
    async ({ id, includeTranscript }) => {
      const detail = db.getRecordingDetail(id);
      if (!detail) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Recording not found: ${id}` }],
        };
      }

      const payload = {
        id: detail.id,
        title: detail.title,
        source: detail.source,
        externalId: detail.externalId,
        status: detail.status,
        recordedAt: detail.recordedAt,
        durationMs: detail.durationMs,
        durationFormatted: formatTimestamp(detail.durationMs),
        trimmedDurationMs: detail.trimmedDurationMs,
        silenceRemovedMs: detail.silenceRemovedMs,
        model: detail.model,
        processingMode: detail.processingMode,
        speakers: detail.speakers,
        summary: detail.summary,
        insights: detail.insights,
        vad: detail.metadata?.vad ?? null,
        backups: detail.backups.map((b) => ({
          backupKind: b.backupKind,
          title: b.title,
          summary: b.summary,
          existingNote: b.existingNote,
          utteranceCount: b.transcript.length,
          createdAt: b.createdAt,
        })),
        audioClips: detail.audioClips,
        transcript: includeTranscript
          ? detail.transcript.map((u) => ({
              timestamp: formatTimestamp(u.startMs),
              startMs: u.startMs,
              endMs: u.endMs,
              speaker: u.speakerLabel ?? u.speakerKey,
              text: u.text,
            }))
          : undefined,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    },
  );

  server.registerTool(
    'search_recordings',
    {
      description:
        'Local SQLite keyword search with transcript timestamps.',
      inputSchema: {
        query: z.string().min(1).describe('Japanese or English search query'),
        limit: z.number().int().min(1).max(50).default(10),
        recordingId: z.string().optional().describe('Optional recording ID to scope search'),
      },
    },
    async ({ query, limit, recordingId }) => {
      const mode = 'fts';
      const res = await worker.searchHybrid(query, { mode, limit, recordingId });
      const payload = {
        query,
        mode,
        usedVector: res.usedVector,
        hits: res.hits.map((h) => ({
          ...h,
          timestamp: formatTimestamp(h.startMs),
        })),
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    },
  );

  server.registerTool(
    'get_budget_status',
    {
      description:
        'Get monthly Gemini API token usage and estimated USD spend against the configured monthly budget.',
      inputSchema: {
        month: z
          .string()
          .regex(/^\d{4}-\d{2}$/)
          .optional()
          .describe('Target month in YYYY-MM format (defaults to current UTC month)'),
      },
    },
    async ({ month }) => {
      const status = db.getBudgetStatus(config.monthlyBudgetUsd, month);
      return {
        content: [{ type: 'text', text: JSON.stringify(status, null, 2) }],
      };
    },
  );

  server.registerTool(
    'get_plaud_sync_status',
    {
      description:
        'List already-imported Plaud external_ids with their sync stage (indexed_existing, queued_batch, completed_neon, failed) so sync runners can skip existing items.',
      inputSchema: {
        stage: z
          .enum(['indexed_existing', 'queued_batch', 'completed_neon', 'failed'])
          .optional()
          .describe('Optional filter by Plaud sync stage'),
      },
    },
    async ({ stage }) => {
      const status = db.getPlaudSyncStatus({ stage: stage as PlaudSyncStage | undefined });
      return {
        content: [{ type: 'text', text: JSON.stringify(status, null, 2) }],
      };
    },
  );

  return {
    server,
    close: () => db.close(),
  };
}

const isDirect =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').slice(-2).join('/'));

if (isDirect) {
  const { server, close } = createKikitsugiMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.on('SIGINT', () => {
    close();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    close();
    process.exit(0);
  });
}
