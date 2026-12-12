import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import archiver from 'archiver';
import { createApi } from '../src/api.js';
import type { MediaInfo } from '../src/contracts.js';
import {
  corpusRows, dialogueRows, maskedSpeech, normalizeProfile, speakerSummary, turns, utterancesOf, type Meeting, type Participant,
} from '../src/people.js';
import { processClaim } from '../src/pipeline.js';
import { Store } from '../src/store.js';
import { parseClock, parseTranscriptFile } from '../src/transcript-import.js';
import { multipart, temporary, testConfig } from './fixtures.js';

const teamsVtt = `WEBVTT

0c1f2a/12-0
00:00:01.000 --> 00:00:03.500
<v 山田 太郎>ポンプの圧力が0.4MPaを下回ったら</v>

0c1f2a/12-1
00:00:03.900 --> 00:00:06.000
<v 山田 太郎>必ずバルブを閉めてください。</v>

0c1f2a/13-0
00:00:06.500 --> 00:00:08.000
<v 佐藤 花子>なぜ閉める必要があるのですか？</v>

0c1f2a/14-0
00:00:08.200 --> 00:00:12.000
<v 山田 太郎>以前、閉めずに運転してシールを壊したことがあるからです。</v>

0c1f2a/15-0
00:00:12.500 --> 00:00:14.000
<v SPEAKER_02>私も同じ経験があります。</v>
`;

function docx(paragraphs: string[]) {
  const xml = '<?xml version="1.0"?><w:document xmlns:w="w"><w:body>'
    + paragraphs.map((text) => '<w:p><w:r><w:t xml:space="preserve">' + text.replace(/&/g, '&amp;') + '</w:t></w:r></w:p>').join('')
    + '</w:body></w:document>';
  return new Promise<Buffer>((resolve, reject) => {
    const archive = archiver('zip');
    const chunks: Buffer[] = [];
    const sink = new PassThrough();
    sink.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
    archive.on('error', reject).pipe(sink);
    archive.append('<Types/>', { name: '[Content_Types].xml' });
    archive.append(xml, { name: 'word/document.xml' });
    void archive.finalize();
  });
}

test('meeting transcripts keep speakers and times from Teams, SRT, DOCX and plain text', async () => {
  assert.equal(parseClock('1:02:03.5'), 3_723_500_000);
  assert.equal(parseClock('00:01,250'), 1_250_000);
  assert.equal(parseClock('0:0:3.120'), 3_120_000);
  assert.equal(parseClock('1:75'), null);

  const vtt = parseTranscriptFile('meeting.vtt', Buffer.from(teamsVtt));
  assert.equal(vtt.timed, true);
  assert.deepEqual(vtt.speakers, ['山田 太郎', '佐藤 花子', 'SPEAKER_02']);
  // 同じ話者の近接したキューは1つの発話にまとめる。
  assert.equal(vtt.segments[0].text, 'ポンプの圧力が0.4MPaを下回ったら 必ずバルブを閉めてください。');
  assert.deepEqual([vtt.segments[0].startUs, vtt.segments[0].endUs], [1_000_000, 6_000_000]);
  assert.equal(vtt.segments.length, 4);

  const srt = parseTranscriptFile('meeting.srt', Buffer.from(['鈴木: 始めます。', '高橋: お願いします。', '注意: 足元に気をつけて', '鈴木: 次へ進みます。', '高橋: はい。']
    .map((line, i) => (i + 1) + '\n00:00:' + String(i * 3 + 1).padStart(2, '0') + ',000 --> 00:00:' + String(i * 3 + 2).padStart(2, '0')
      + ',000\n' + line + '\n').join('\n')));
  // 1回しか現れない「注意:」は話者にしない。
  assert.deepEqual(srt.segments.map((s) => [s.speaker, s.text]), [['鈴木', '始めます。'], ['高橋', 'お願いします。'],
    [undefined, '注意: 足元に気をつけて'], ['鈴木', '次へ進みます。'], ['高橋', 'はい。']]);
  assert.deepEqual(srt.speakers, ['鈴木', '高橋']);

  const headed = parseTranscriptFile('meeting.txt', Buffer.from('山田 太郎   0:03\nおはようございます。\n\n佐藤 花子   1:02\nよろしくお願いします。\n'));
  assert.deepEqual(headed.segments.map((s) => [s.speaker, s.startUs]), [['山田 太郎', 3_000_000], ['佐藤 花子', 62_000_000]]);
  assert.ok(headed.segments[0].endUs <= 62_000_000);

  const untimed = parseTranscriptFile('minutes.txt', Buffer.from('山田: 次の議題です。\n佐藤: 了解です。\n補足があります。\n山田: 進めます。\n佐藤: はい。\n'));
  assert.equal(untimed.timed, false);
  assert.deepEqual(untimed.segments.map((s) => s.text), ['次の議題です。', '了解です。 補足があります。', '進めます。', 'はい。']);
  assert.ok(untimed.segments[1].startUs >= untimed.segments[0].endUs);

  const old = parseTranscriptFile('old.docx', await docx(['0:0:1.0 --> 0:0:3.0', '山田 太郎', '点検を始めます。', '0:0:3.5 --> 0:0:5.0', '佐藤 花子', '計器を見ます。']));
  assert.deepEqual(old.segments.map((s) => [s.speaker, s.text, s.startUs]), [['山田 太郎', '点検を始めます。', 1_000_000], ['佐藤 花子', '計器を見ます。', 3_500_000]]);
  const current = parseTranscriptFile('new.docx', await docx(['山田 太郎   0:05', '温度を確認します。', '佐藤 花子   0:09', 'R&Dに共有します。']));
  assert.deepEqual(current.segments.map((s) => [s.speaker, s.text]), [['山田 太郎', '温度を確認します。'], ['佐藤 花子', 'R&Dに共有します。']]);

  const started = performance.now();
  parseTranscriptFile('hostile.vtt', Buffer.from('00:00:01.000 --> 00:00:02.000\n<v ' + '<'.repeat(400_000)));
  assert.ok(performance.now() - started < 2000, '閉じていないタグの列は線形時間で処理する');
  assert.equal(parseTranscriptFile('long.vtt', Buffer.from('00:00:01.000 --> 00:00:02.000\n' + 'あ'.repeat(7000))).segments.length, 2);
  assert.throws(() => parseTranscriptFile('meeting.pdf', Buffer.from('x')), { statusCode: 415 });
  assert.throws(() => parseTranscriptFile('broken.docx', Buffer.from('not a zip')), { statusCode: 422 });
  assert.throws(() => parseTranscriptFile('empty.vtt', Buffer.from('WEBVTT\n\n')), { statusCode: 422 });
});

const person = (id: string, name: string, consent: boolean): Participant => ({
  id, projectId: 'p', name, note: '', consent, consentNote: '', consentActor: null, consentAt: null,
  profileId: null, approvedProfileId: null, updatedAt: '',
  publishFace: false, publishVoice: false, publishNote: '', publishActor: null, publishAt: null,
});

test('learning data is grouped by person and masks speech without consent', () => {
  const meeting: Meeting = {
    assetId: 'm1', name: '定例', createdAt: '', transcriptId: 't1', provider: 'Teams', links: { A: 'a', B: 'b' },
    segments: [
      { id: 's1', startUs: 0, endUs: 1_000_000, text: '圧力はどう見ますか？', speaker: 'B' },
      { id: 's2', startUs: 1_000_000, endUs: 3_000_000, text: '0.4MPaを下回ったら止めます。', speaker: 'A' },
      { id: 's3', startUs: 3_000_000, endUs: 4_000_000, text: '理由は経験です。', speaker: 'A' },
      { id: 's4', startUs: 4_000_000, endUs: 5_000_000, text: 'ありがとうございます。', speaker: 'C' },
      { id: 's5', startUs: 5_000_000, endUs: 7_000_000, text: '次回は計器の写真を残しましょう。', speaker: 'A' },
      { id: 's6', startUs: 7_000_000, endUs: 8_000_000, text: '未割り当て', speaker: undefined },
    ],
  };
  const summary = speakerSummary(meeting);
  assert.equal(summary.participants, 3);
  assert.equal(summary.rows[0].label, 'A');
  assert.equal(summary.rows[0].segments, 3);
  assert.equal(summary.unlabeled.segments, 1);
  assert.equal(turns(meeting).length, 5);
  assert.deepEqual(utterancesOf([meeting], 'a').map((u) => [u.segment.id, u.context?.label]), [['s2', 'B'], ['s3', 'B'], ['s5', 'C']]);

  const people = new Map([['a', person('a', '山田', true)], ['b', person('b', '佐藤', false)]]);
  const corpus = corpusRows([meeting], people) as { participant_id: string; segment_id: string; context: { speaker: string; text: string }[] }[];
  assert.deepEqual(corpus.map((row) => row.segment_id), ['s2', 's3', 's5']);
  assert.ok(corpus.every((row) => row.participant_id === 'a'));
  assert.deepEqual(corpus[0].context, [{ speaker: '他の参加者', text: maskedSpeech }]);
  assert.ok(!JSON.stringify(corpus).includes('圧力はどう見ますか'));

  const dialogue = dialogueRows([meeting], people);
  // どちらのターンも直前の話者に同意がないため、対話ペアを作らない。
  assert.equal(dialogue.rows.length, 0);
  assert.equal(dialogue.skipped, 2);
  people.set('b', person('b', '佐藤', true));
  const allowed = dialogueRows([meeting], people);
  const first = allowed.rows[0] as { messages: { role: string; content: string }[]; metadata: { segment_ids: string[] } };
  assert.deepEqual(first.messages.map((m) => m.role), ['system', 'user', 'assistant']);
  assert.equal(first.messages[1].content, '佐藤: 圧力はどう見ますか？');
  assert.equal(first.messages[2].content, '0.4MPaを下回ったら止めます。 理由は経験です。');
  assert.deepEqual(first.metadata.segment_ids, ['s2', 's3']);
  assert.ok(!JSON.stringify(dialogueRows([meeting], people, 'b').rows).includes('山田'));
});

test('model profiles keep citations and mark unsupported findings', () => {
  const meeting: Meeting = { assetId: 'm', name: '', createdAt: '', transcriptId: 't', provider: '', links: { A: 'a' },
    segments: [{ id: 's1', startUs: 0, endUs: 1, text: '0.4MPaを下回ったら止めます。', speaker: 'A' }] };
  const ids = new Map([['u1', utterancesOf([meeting], 'a')[0]]]);
  const body = normalizeProfile({ summary: '保全の担当者', findings: [
    { category: '判断基準', text: '0.4MPaを下回ったら止める', source: '発話', refs: ['u1'] },
    { category: '判断基準', text: '0.5MPaを下回ったら止める', source: '発話', refs: ['u1'] },
    { category: '経験', text: '根拠なし', source: '発話', refs: ['u9'] },
    { category: '性格', text: '慎重', source: '推定', refs: ['u1'] },
  ], questions: ['適用範囲は？'] }, ids)!;
  assert.deepEqual(body.findings.map((f) => f.source), ['発話', '未確認', '未確認']);
  assert.deepEqual(body.findings[0].refs, [{ assetId: 'm', segmentId: 's1' }]);
  assert.ok(body.questions.some((q) => q.includes('未確認')));
});

test('a Teams transcript becomes participants, a profile and consented learning data', async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path);
  const store = new Store(config);
  const app = createApi(config, store);
  t.after(async () => { await app.close(); store.close(); await temp.cleanup(); });
  const projectId = (await app.inject({ method: 'POST', url: '/api/projects', payload: { name: '定例会議' } })).json().id;

  const refused = await app.inject({ method: 'POST', url: '/api/projects/' + projectId + '/transcripts', ...multipart(Buffer.from(teamsVtt), 'meeting.vtt') });
  assert.equal(refused.statusCode, 400);
  const created = await app.inject({ method: 'POST', url: '/api/projects/' + projectId + '/transcripts?consent=yes',
    ...multipart(Buffer.from(teamsVtt), 'meeting.vtt') });
  assert.equal(created.statusCode, 201, created.payload);
  const { asset, job } = created.json();
  assert.equal(asset.info.format, 'transcript');
  assert.equal(job.scope, 'knowledge');

  // 録画のない素材は知識候補の工程だけを実行する。
  const claim = store.claim()!;
  let failure: unknown;
  await processClaim(config, store, claim, { onError: (error) => { failure = error; } });
  assert.ifError(failure);
  assert.equal(store.job(job.id).state, 'succeeded', JSON.stringify(store.job(job.id)));
  assert.ok(store.items(asset.id).length > 0);

  const speakers = (await app.inject('/api/assets/' + asset.id + '/speakers')).json();
  assert.equal(speakers.participants, 3);
  assert.deepEqual(speakers.people.map((p: Participant) => p.name).sort(), ['佐藤 花子', '山田 太郎']);
  const yamada = speakers.people.find((p: Participant) => p.name === '山田 太郎') as Participant;
  const sato = speakers.people.find((p: Participant) => p.name === '佐藤 花子') as Participant;
  assert.equal(speakers.rows.find((row: { label: string }) => row.label === 'SPEAKER_02').participantId, null);
  const linked = await app.inject({ method: 'PUT', url: '/api/assets/' + asset.id + '/speakers', payload: { label: 'SPEAKER_02', name: '鈴木 一郎' } });
  assert.equal(linked.statusCode, 200, linked.payload);
  assert.equal(linked.json().participants, 3);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/assets/' + asset.id + '/speakers', payload: { label: '存在しない', participantId: null } })).statusCode, 400);

  // 同意がない人物の学習データは出力しない。
  assert.equal((await app.inject('/api/projects/' + projectId + '/learning-data/corpus?participant=' + yamada.id)).statusCode, 409);
  assert.equal((await app.inject('/api/projects/' + projectId + '/learning-data/corpus')).payload, '');
  const consent = await app.inject({ method: 'PUT', url: '/api/participants/' + yamada.id + '/consent', payload: { consent: true, note: '書面で取得' } });
  assert.equal(consent.statusCode, 200, consent.payload);
  assert.equal(consent.json().consentActor, 'local');

  const corpus = (await app.inject('/api/projects/' + projectId + '/learning-data/corpus')).payload.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(corpus.length, 2);
  assert.ok(corpus.every((row) => row.participant === '山田 太郎'));
  assert.equal(corpus[1].context[0].text, maskedSpeech);
  const summary = (await app.inject('/api/projects/' + projectId + '/learning-data')).json();
  assert.equal(summary.find((row: { name: string }) => row.name === '山田 太郎').skippedPairs, 1);
  await app.inject({ method: 'PUT', url: '/api/participants/' + sato.id + '/consent', payload: { consent: true, note: '' } });
  const dialogue = (await app.inject('/api/projects/' + projectId + '/learning-data/dialogue?participant=' + yamada.id)).payload.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(dialogue.length, 1);
  assert.equal(dialogue[0].messages.at(-1).content, '以前、閉めずに運転してシールを壊したことがあるからです。');
  assert.equal(dialogue[0].messages.at(-2).content, '佐藤 花子: なぜ閉める必要があるのですか？');

  // テキスト生成モデルがない環境では、発言の引用から考察の下書きを作る。
  const generated = await app.inject({ method: 'POST', url: '/api/participants/' + yamada.id + '/profile' });
  assert.equal(generated.statusCode, 200, generated.payload);
  const profile = generated.json().profile;
  assert.match(generated.json().notice, /未設定/);
  assert.ok(profile.body.findings.some((f: { category: string }) => f.category === '経験'));
  const unapproved = (await app.inject('/api/projects/' + projectId + '/learning-data/profiles?participant=' + yamada.id)).payload;
  assert.equal(JSON.parse(unapproved).profile_status, 'unapproved');
  assert.equal(JSON.parse(unapproved).profile, null);
  const detail = (await app.inject('/api/participants/' + yamada.id)).json();
  assert.equal(detail.stats.segments, 2);
  assert.ok(detail.references.length > 0);
  const stale = await app.inject({ method: 'PUT', url: '/api/participants/' + yamada.id + '/profile', payload: { base: null, body: profile.body } });
  assert.equal(stale.statusCode, 409);
  const edited = await app.inject({ method: 'PUT', url: '/api/participants/' + yamada.id + '/profile',
    payload: { base: profile.id, body: { ...profile.body, summary: '設備保全の判断基準を持つ担当者' } } });
  assert.equal(edited.statusCode, 200, edited.payload);
  assert.equal((await app.inject({ method: 'POST', url: '/api/participants/' + yamada.id + '/profile/approve', payload: { profile: profile.id } })).statusCode, 409);
  const approved = await app.inject({ method: 'POST', url: '/api/participants/' + yamada.id + '/profile/approve', payload: { profile: edited.json().id } });
  assert.equal(approved.statusCode, 200, approved.payload);
  const profiles = (await app.inject('/api/projects/' + projectId + '/learning-data/profiles')).payload.trim().split('\n').map((line) => JSON.parse(line));
  const exported = profiles.find((row) => row.participant === '山田 太郎');
  assert.equal(exported.profile_status, 'approved');
  assert.equal(exported.profile.summary, '設備保全の判断基準を持つ担当者');
  assert.ok(exported.profile.findings[0].refs[0].text);

  // 同意済みの人物には、別の会議の同名の話者を自動で対応付けない。
  const second = (await app.inject({ method: 'POST', url: '/api/projects/' + projectId + '/transcripts?consent=yes',
    ...multipart(Buffer.from(teamsVtt), 'second.vtt') })).json().asset;
  const secondSpeakers = (await app.inject('/api/assets/' + second.id + '/speakers')).json();
  assert.equal(secondSpeakers.rows.find((row: { label: string }) => row.label === '山田 太郎').participantId, null);
  assert.equal(secondSpeakers.people.length, 3);
  await app.inject({ method: 'PUT', url: '/api/assets/' + second.id + '/speakers', payload: { label: '山田 太郎', participantId: yamada.id } });
  const regenerated = (await app.inject({ method: 'POST', url: '/api/participants/' + yamada.id + '/profile' })).json().profile;
  assert.equal(store.participant(yamada.id).profileId, regenerated.id);
  // 発言の対応を外すと、その会議に基づく考察の版は失効する。承認済みの版（別の会議だけに基づく）は残る。
  await app.inject({ method: 'PUT', url: '/api/assets/' + second.id + '/speakers', payload: { label: '山田 太郎', participantId: null } });
  assert.equal(store.participant(yamada.id).profileId, null);
  assert.equal(store.participant(yamada.id).approvedProfileId, edited.json().id);

  // 原本を削除すると、その発言に基づく考察も削除する。
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/assets/' + asset.id })).statusCode, 200);
  const after = store.participant(yamada.id);
  assert.equal(after.profileId, null);
  assert.equal(after.approvedProfileId, null);
  assert.equal(store.profiles(yamada.id).length, 0);
  assert.equal((await app.inject('/api/projects/' + projectId + '/learning-data/corpus')).payload, '');
});

test('a transcript import into a recording keeps the recording time range', async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path);
  const store = new Store(config);
  t.after(async () => { store.close(); await temp.cleanup(); });
  const project = store.createProject('local', { name: '録画' });
  const info: MediaInfo = { originUs: 0, durationUs: 10_000_000, format: 'mov,mp4', video: null,
    audio: { index: 0, startUs: 0, timeBase: '1/48000', rate: 48000, channels: 1, codec: 'aac' } };
  const { asset } = store.registerAsset(project.id, 'local', randomUUID(), { name: 'teams.mp4', path: 'original.mp4', size: 1, sha256: 'x', info }, 'Fast');
  const untimed = parseTranscriptFile('minutes.txt', Buffer.from('山田: 始めます。'));
  assert.throws(() => store.importTranscript(asset.id, 'local', untimed, null), { statusCode: 422 });
  const result = store.importTranscript(asset.id, 'local', parseTranscriptFile('meeting.vtt', Buffer.from(teamsVtt)), null);
  assert.equal(result.dropped, 1);
  const adopted = store.transcript(asset.id, store.asset(asset.id).transcriptId)!;
  assert.equal(adopted.id, result.transcriptId);
  assert.ok(adopted.segments.every((s) => s.endUs <= 10_000_000));
  assert.throws(() => store.importTranscript(asset.id, 'local', parseTranscriptFile('meeting.vtt', Buffer.from(teamsVtt)), null), { statusCode: 409 });
  assert.deepEqual(Object.keys(store.meeting(asset.id).links).sort(), ['佐藤 花子', '山田 太郎']);
});
