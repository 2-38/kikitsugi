import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { KikitsugiDb, buildSearchChunksForRecording } from '../src/db/database.ts';

test('MCP stdio reads the selected recording store and exposes no import or mutation tools', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kikitsugi-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new KikitsugiDb(path.join(dir, 'kikitsugi.sqlite'));
  const recording = db.createRecording({ title: '合成録音', source: 'cli' });
  const transcript = [{
    recordingId: recording.id, segmentIndex: 0, utteranceIndex: 0,
    startMs: 1200, endMs: 2100, speakerKey: 'A', text: '私が備品を確認します。',
  }];
  db.replaceTranscript(recording.id, transcript);
  db.replaceTextSearchChunks(recording.id, buildSearchChunksForRecording(
    recording.id, recording.title, transcript, null,
  ));
  db.close();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve('src/mcp/server.ts')],
    env: {
      ...process.env,
      KIKITSUGI_DATA_DIR: dir,
      KIKITSUGI_CONFIG_FILE: path.join(dir, 'config.json'),
      KIKITSUGI_GEMINI_API_KEY: 'unused-fixture',
    },
  });
  const client = new Client({ name: 'kikitsugi-test-client', version: '0.1.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      'get_budget_status', 'get_plaud_sync_status', 'get_recording', 'list_recordings', 'search_recordings',
    ]);
    const get = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError);
      return JSON.parse((result.content as Array<{ text: string }>)[0].text);
    };
    assert.equal((await get('list_recordings', {})).total, 1);
    assert.equal((await get('get_recording', { id: recording.id })).transcript[0].startMs, 1200);
    const search = await get('search_recordings', { query: '備品' });
    assert.equal(search.usedVector, false);
    assert.ok(search.hits.some((hit: { startMs: number }) => hit.startMs === 1200));
  } finally {
    await client.close();
  }
});
