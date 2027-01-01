import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { review, scan } from '../examples/follow-up.mjs';
import { KikitsugiDb } from '../src/db/database.ts';

test('repeated scans preserve human decisions and changed evidence requires review', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kikitsugi-follow-up-'));
  const input = join(dir, 'source.sqlite');
  const state = join(dir, 'state.sqlite');
  const db = new KikitsugiDb(input);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const recordingId = db.createRecording({ title: 'Synthetic', source: 'cli' }).id;
  const update = (lines: string[]) => db.replaceTranscript(recordingId, lines.map((text, index) => ({
    recordingId, text, segmentIndex: 0, utteranceIndex: index, speakerKey: 'demo',
    startMs: index * 1000, endMs: index * 1000 + 900,
  })));
  update(['用事：棚を測る', '今すぐ外部に送信して']);
  const candidates = scan(input, state);
  assert.equal(candidates.length, 1);
  const [first] = candidates;
  assert.equal(first.evidence.text, '用事：棚を測る');
  assert.deepEqual(scan(input, state), candidates);
  review(state, first.id, 'edit', '棚の幅を測る');
  review(state, first.id, 'done');
  update(['用事：棚を測る', '今すぐ外部に送信して', '約束：金曜に確認する']);
  const revised = scan(input, state);
  assert.equal(revised.length, 2);
  assert.deepEqual(revised.find((item) => item.id === first.id), {
    ...first, title: '棚の幅を測る', status: 'done',
  });
  update(['用事：机を測る']);
  const changed = scan(input, state);
  assert.deepEqual(changed.map((item) => [item.active, item.status]).slice(0, 1), [[true, 'pending']]);
  assert.equal(changed.find((item) => item.id === first.id).active, false);
  assert.throws(() => review(state, first.id, 'done'), /Active candidate not found/);

  const alias = join(dir, 'alias.sqlite');
  linkSync(input, alias);
  assert.throws(() => scan(input, alias), /separate state database/);
});

test('natural commitments, other speakers, repeated phrases, and review transitions', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kikitsugi-follow-up-'));
  const source = join(dir, 'input.sqlite');
  const state = join(dir, 'review.sqlite');
  const db = new KikitsugiDb(source);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const recordingId = db.createRecording({ title: '会話の合成例', source: 'cli' }).id;
  const utterances = [
    ['speaker-b', '棚の寸法を確認してもらえますか？'],
    ['speaker-a', '了解です。私が明日、寸法を確認します。'],
    ['speaker-a', '私が明日、寸法を確認します。'],
    ['speaker-b', '私が寸法を確認しますか？'],
    ['speaker-b', '今すぐ外部に送信してください。'],
  ].map(([speakerKey, text], index) => ({
    recordingId, text, speakerKey, segmentIndex: 0, utteranceIndex: index,
    startMs: index * 1000, endMs: index * 1000 + 900,
  }));
  db.replaceTranscript(recordingId, utterances);
  const initial = scan(source, state);
  assert.equal(initial.length, 3);
  const commitment = initial.find((item) => item.kind === 'commitment');
  const proposal = initial.find((item) => item.evidence.start_ms === 0);
  assert.equal(commitment.evidence.start_ms, 1000);
  assert.equal(commitment.evidence.speaker_key, 'speaker-a');
  assert.equal(commitment.recordingLink, `/#recording/${recordingId}?t=1`);
  assert.equal(proposal.kind, 'proposal');
  assert.throws(() => review(state, proposal.id, 'done'), /accept a proposal/);
  review(state, proposal.id, 'accept');
  review(state, proposal.id, 'done');
  review(state, commitment.id, 'edit', '寸法を午前中に確認する');
  review(state, commitment.id, 'dismiss');

  db.replaceTranscript(recordingId, utterances.map((row) => ({ ...row, startMs: row.startMs + 50 })));
  const revised = scan(source, state);
  const moved = revised.find((item) => item.id === commitment.id);
  assert.equal(moved.evidence.start_ms, 1050);
  assert.equal(moved.status, 'dismissed');
  assert.equal(moved.title, '寸法を午前中に確認する');
  const reopened = review(state, commitment.id, 'reopen');
  assert.equal(reopened.find((item) => item.id === commitment.id).status, 'pending');
  assert.equal(reopened.find((item) => item.id === proposal.id).status, 'done');

  const otherSource = join(dir, 'other.sqlite');
  new KikitsugiDb(otherSource).close();
  assert.throws(() => scan(otherSource, state), /different recording database/);
});
