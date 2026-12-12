import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { MediaInfo, Step } from '../src/contracts.js';
import { cleanUrl, formatNavigationLog, parseNavigationLog, urlAt } from '../src/navigation.js';
import { addressBarUrl, applyNavigation } from '../src/steps.js';
import { Store } from '../src/store.js';
import { temporary, testConfig } from './fixtures.js';

test('cleanUrl: keeps origin and path only, and refuses credentials and other schemes', () => {
  assert.equal(cleanUrl('https://www.youtube.com/results?search_query=x&token=abc#top'), 'https://www.youtube.com/results');
  assert.equal(cleanUrl('https://www.youtube.com/@channel/videos'), 'https://www.youtube.com/@channel/videos');
  assert.equal(cleanUrl('https://user:pass@example.com/'), null);
  assert.equal(cleanUrl('javascript:alert(1)'), null);
  assert.equal(cleanUrl('file:///etc/passwd'), null);
  assert.equal(cleanUrl('example.com'), null);
  // パスの中のトークンらしい部分は手前までにする。記事名（%xx）や slug は残す
  assert.equal(cleanUrl('https://app.example.com/reset/AbCdEf0123456789XyZ9876/confirm'), 'https://app.example.com/reset/');
  assert.equal(cleanUrl('https://app.example.com/invite/3f2c1a9e-8b7d-4c6e-9f10-2a3b4c5d6e7f'), 'https://app.example.com/invite/');
  assert.equal(cleanUrl('https://blog.example.com/posts/playwright-tutorial-2024-guide'), 'https://blog.example.com/posts/playwright-tutorial-2024-guide');
  assert.equal(cleanUrl('https://ja.wikipedia.org/wiki/%E3%83%A1%E3%82%A4%E3%83%B3'), 'https://ja.wikipedia.org/wiki/%E3%83%A1%E3%82%A4%E3%83%B3');
});

test('parseNavigationLog: reads Playwright JSON, absolute times and text lines', () => {
  const json = parseNavigationLog(JSON.stringify([
    { atMs: 120, url: 'https://ja.wikipedia.org/wiki/メインページ' },
    { atMs: 5400, url: 'https://ja.wikipedia.org/w/index.php?search=Playwright' },
    { atMs: 5500, url: 'https://ja.wikipedia.org/w/index.php?search=Playwright&ns0=1' },
    { atMs: 9000, url: 'https://ja.wikipedia.org/wiki/Playwright' },
  ]));
  assert.deepEqual(json.problems, []);
  // クエリだけの変化はまとめる
  assert.deepEqual(json.entries.map((entry) => entry.atUs), [120_000, 5_400_000, 9_000_000]);
  assert.equal(json.entries[0]!.url, 'https://ja.wikipedia.org/wiki/%E3%83%A1%E3%82%A4%E3%83%B3%E3%83%9A%E3%83%BC%E3%82%B8');

  const absolute = parseNavigationLog(JSON.stringify({ startedAt: '2026-12-12T00:00:00.000Z', entries: [
    { time: '2026-12-12T00:00:02.500Z', url: 'https://example.com/b' }, { time: '2026-12-12T00:00:00.100Z', url: 'https://example.com/a' },
  ] }));
  assert.deepEqual(absolute.entries, [{ atUs: 100_000, url: 'https://example.com/a' }, { atUs: 2_500_000, url: 'https://example.com/b' }]);

  const text = parseNavigationLog('https://app.example.com/login\n# 注記\n0:12.5 https://app.example.com/orders\n1:02:03 https://app.example.com/done');
  assert.deepEqual(text.problems, []);
  assert.deepEqual(text.entries.map((entry) => entry.atUs), [0, 12_500_000, 3_723_000_000]);
  assert.deepEqual(parseNavigationLog(formatNavigationLog(text.entries)).entries, text.entries);

  // 保存した記録を表示し直しても、ミリ秒まで同じ時刻になる。100分以上や1時間以上も読める
  const precise = [{ atUs: 1_234_000, url: 'https://a.example/' }, { atUs: 7_503_456_000, url: 'https://a.example/b' }];
  assert.deepEqual(parseNavigationLog(formatNavigationLog(precise)).entries, precise);
  assert.equal(parseNavigationLog('125:03 https://a.example/').entries[0]!.atUs, 7_503_000_000);
  // 録画の開始よりわずかに前の時刻は、録画の開始とみなす
  assert.deepEqual(parseNavigationLog(JSON.stringify([{ atMs: -5, url: 'https://a.example/' }])), { entries: [{ atUs: 0, url: 'https://a.example/' }], problems: [] });
  const bad = parseNavigationLog('0:00 https://a.example.com/\nhttps://b.example.com/\nfoo https://c.example.com/\n0:05 https://u:p@d.example.com/');
  assert.equal(bad.entries.length, 1);
  assert.equal(bad.problems.length, 3);
  assert.equal(urlAt(text.entries, 13_000_000), 'https://app.example.com/orders');
  assert.equal(urlAt([{ atUs: 1_000_000, url: 'https://x.example/' }], 0), null);
});

const step = (id: string, action: Step['action'], startUs: number, endUs: number, extra: Partial<Step> = {}): Step => ({
  id, action, expect: [], intent: '', source: '映像', span: { startUs, endUs }, segmentIds: [], evidence: {}, destructive: false,
  knowledgeIds: [], ...extra,
});

test('applyNavigation: fills the start URL, origins and URL expectations', () => {
  const navigation = [
    { atUs: 200_000, url: 'https://ja.wikipedia.org/wiki/Main' },
    { atUs: 6_000_000, url: 'https://ja.wikipedia.org/wiki/Playwright' },
    { atUs: 15_000_000, url: 'https://shop.example.com/' },
  ];
  const steps = [
    step('st-001', 'navigate', 0, 1_000_000, { source: '未確認' }),
    step('st-002', 'fill', 3_000_000, 4_000_000, { target: { placeholder: '検索' }, value: { kind: 'literal', text: 'Playwright' } }),
    step('st-003', 'click', 5_000_000, 5_800_000, { target: { role: 'button', name: '検索' } }),
    step('st-004', 'wait', 14_500_000, 15_500_000),
  ];
  const result = applyNavigation(steps, navigation);
  assert.deepEqual(result.origins, ['https://ja.wikipedia.org', 'https://shop.example.com']);
  assert.equal(result.startUrl, 'https://ja.wikipedia.org/wiki/Main');
  assert.deepEqual(result.steps[0]!.url, { kind: 'literal', text: '/wiki/Main' });
  assert.equal(result.steps[0]!.source, '推定');
  assert.deepEqual(result.steps[1]!.expect, []);
  // 押した手順の後（次の手順の前）にURLが変わった
  assert.deepEqual(result.steps[2]!.expect, [{ kind: 'url', text: { kind: 'literal', text: '/wiki/Playwright' } }]);
  // 別の接続先の「/」は、接続先を含めて確認する。待機だけの手順は人に確認を求める
  assert.deepEqual(result.steps[3]!.expect, [{ kind: 'url', text: { kind: 'literal', text: 'https://shop.example.com/' } }]);
  assert.match(result.steps[3]!.note ?? '', /「移動」/);
  assert.equal(steps[2]!.expect.length, 0, 'the input steps are not changed');
  // 開始の接続先を先頭にする
  const later = applyNavigation([step('st-001', 'navigate', 0, 1)], [{ atUs: 0, url: 'https://b.example/' }, { atUs: 0, url: 'https://a.example/' }].reverse());
  assert.equal(later.origins[0], new URL(later.startUrl!).origin);
});

test('applyNavigation: adds an opening step when the recording starts on a page', () => {
  const result = applyNavigation([step('st-001', 'click', 2_000_000, 3_000_000, { target: { role: 'link', name: '注文' } })],
    [{ atUs: 0, url: 'https://app.example.com/home' }, { atUs: 3_200_000, url: 'https://app.example.com/orders' }]);
  assert.deepEqual(result.steps.map((entry) => [entry.id, entry.action]), [['st-001', 'navigate'], ['st-002', 'click']]);
  assert.deepEqual(result.steps[0]!.url, { kind: 'literal', text: '/home' });
  assert.deepEqual(result.steps[1]!.expect, [{ kind: 'url', text: { kind: 'literal', text: '/orders' } }]);
  // 読み込みが映像に先に現れ、遷移の記録が遅れても、最初の操作より前なら開始のURLとする
  const late = applyNavigation([step('st-001', 'navigate', 600_000, 800_000), step('st-002', 'fill', 7_800_000, 9_500_000)],
    [{ atUs: 2_900_000, url: 'https://www.youtube.com/' }]);
  assert.deepEqual(late.steps[0]!.url, { kind: 'literal', text: '/' });
  // 記録がなければ何も変えない
  const none = applyNavigation([step('st-001', 'navigate', 0, 1)], []);
  assert.equal(none.startUrl, null);
  assert.equal(none.steps[0]!.url, undefined);
});

test('addressBarUrl: reads a URL only from the top of the screen', () => {
  const line = (text: string, y: number) => ({ text, box: [0.2, y, 0.3, 0.03] as [number, number, number, number], score: 0.9 });
  assert.equal(addressBarUrl([line('geekly.co.jp', 0.5), line('app.example.com/orders?id=3', 0.04)]), 'https://app.example.com/orders');
  assert.equal(addressBarUrl([line('geekly.co.jp', 0.5)]), null);
  assert.equal(addressBarUrl([line('受注一覧', 0.04)]), null);
});

test('Store: URL logs are saved with the asset, cleaned and kept when only the share area changes', async (t) => {
  const temp = await temporary();
  const store = new Store(testConfig(temp.path));
  t.after(async () => { store.close(); await temp.cleanup(); });
  const project = store.createProject('owner', { name: '画面' });
  const info: MediaInfo = {
    originUs: 0, durationUs: 8_000_000, format: 'matroska', audio: null,
    video: { index: 0, startUs: 0, timeBase: '1/1000', width: 320, height: 240, codec: 'ffv1', frameRate: '20/1', vfr: false, rotation: 0 },
  };
  const { asset } = store.registerAsset(project.id, 'owner', randomUUID(), { name: 'screen.mkv', path: 'original.mkv', size: 1, sha256: 'x', info },
    'Fast', 'screen', 'all', [{ atUs: 500, url: 'https://app.example.com/b?token=1' }, { atUs: 0, url: 'https://app.example.com/a' }]);
  assert.deepEqual(asset.screen.navigation, [{ atUs: 0, url: 'https://app.example.com/a' }, { atUs: 500, url: 'https://app.example.com/b' }]);
  const moved = store.setScreen(asset.id, 'owner', 'screen', { roi: { x: 0, y: 0, width: 320, height: 200 } });
  assert.equal(moved.screen.navigation?.length, 2);
  const cleared = store.setScreen(asset.id, 'owner', 'screen', { roi: null, navigation: [] });
  assert.equal(cleared.screen.navigation, undefined);
  assert.throws(() => store.setScreen(asset.id, 'owner', 'screen', { roi: null, navigation: [{ atUs: 0, url: 'https://u:p@x.example/' }] }), { statusCode: 422 });
  const camera = store.registerAsset(project.id, 'owner', randomUUID(), { name: 'c.mkv', path: 'original.mkv', size: 1, sha256: 'y', info },
    'Fast', 'camera', 'all', [{ atUs: 0, url: 'https://app.example.com/a' }]);
  assert.equal(camera.asset.screen.navigation, undefined);
});
