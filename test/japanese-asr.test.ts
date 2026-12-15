import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { configuration } from '../src/config.js';
import { acceptable, dictionaryCorrection, dictionaryNormalizer, localCorrectionModel, localReplacements } from '../src/correction.js';
import { homophones } from '../src/japanese-asr.js';
import { transcribe } from '../src/providers.js';

const config = configuration();

test('ASRの指定を優先し、端末内の補正と外部補正の送信を区別する', () => {
  assert.equal(configuration({ KI_ASR_URL: 'http://127.0.0.1:44521/v1' }).japaneseAsr, undefined);
  assert.equal(configuration({ KI_WHISPER_MODEL: '/tmp/other.bin' }).japaneseAsr, undefined);
  assert.equal(configuration({ KI_JA_ASR_DIR: '0' }).japaneseAsr, undefined);
  const settings = { KI_KNOWLEDGE_MODEL: 'example', KI_KNOWLEDGE_RUNTIME: 'mlx', KI_MLX_PYTHON: '/tmp/python' };
  assert.equal(localCorrectionModel(configuration(settings)), 'example');
  assert.equal(localCorrectionModel(configuration({ ...settings, KI_TRANSCRIPT_CORRECTION: '0' })), undefined);
  assert.equal(localCorrectionModel(configuration({ ...settings, KI_LLM_URL: 'http://localhost:44521/v1' })), undefined);
});

test('日本語ASRのデモ音声を端末内で認識し、オフセット付きの原音時刻を保つ', {
  skip: !config.japaneseAsr && 'ASR-Mac 未導入', timeout: 120_000,
}, async () => {
  const asr = config.japaneseAsr!;
  const progress: number[] = [];
  const result = await transcribe(config, join(asr.root, 'sample.wav'), 1_856_688, 5_000_000,
    'demo', () => { throw Error('外部送信'); }, undefined, false, '', false, fraction => progress.push(fraction));
  assert.equal(progress.at(-1), 1);
  assert.match(result.provider, /ja-t3-160/);
  assert.equal(result.segments.map(s => s.text).join('').replace(/[。！]/gu, ''), '足元に注意して歩いてね');
  assert(result.segments.every(s => s.startUs >= 5_000_000 && s.endUs > s.startUs && s.endUs <= 6_856_688));
  if (asr.aligner) {
    const words = result.segments.flatMap(s => s.words || []);
    assert(words.length > 2 && words.every((w, i) => w.startUs >= (words[i - 1]?.endUs ?? 5_000_000) && w.endUs > w.startUs));
    assert.equal(words.map(w => w.text).join(''), result.segments.map(s => s.text).join(''));
  }
  if (asr.readings) {
    const pairs = await homophones(asr, ['解答の登録'], '回答を選ぶ', []);
    assert.deepEqual(pairs, [[0, '解答', '回答']]);
  }
});

test('文意が同じ質問は許容し、質問の断定化、条件や留保の削除、操作対象の逆転を防ぐ', () => {
  assert.equal(acceptable('どうなんですかね', 'どうでしょうか'), true);
  assert.equal(acceptable('登録できますか。', '登録できます。'), false);
  assert.equal(acceptable('初回のみ登録します', '初回登録します'), false);
  assert.equal(acceptable('多分登録できます', '登録できます'), false);
  assert.equal(acceptable('親フォルダを選択', '子フォルダを選択'), false);
  const source = [{ id: 's1', text: '最終解答を選択' }, { id: 's2', text: 'どうなんですかね' }];
  const choices = [{ id: 's1', from: '解答', to: '回答' }];
  assert.deepEqual(localReplacements(source, choices, '回答', { accept: [] }), []);
  assert.deepEqual(localReplacements(source, choices, '回答', {
    accept: ['c1', 'c9'], edits: [['s2', 'どうなんですかね', 'どうでしょうか'], ['s1', '選択', '削除'], ['s3', '項目', '回答']],
  }), [['s1', '最終回答を選択'], ['s2', 'どうでしょうか']]);
});

test('辞書は複数の別名と読みを同じ正式表記にそろえ、曖昧な別名や数値・否定を維持する', () => {
  const glossary = [
    { spelling: 'Informatica', alias: 'インフォディカ', reading: 'インフォマティカ' },
    { spelling: 'Informatica', alias: 'インフォマチカ', reading: '' },
    { spelling: 'CSV', alias: 'C S V', reading: '' },
    { spelling: 'Lab', alias: 'ラボ', reading: '' },
    { spelling: '研究所', alias: 'ラボ', reading: '' },
    { spelling: '80件', alias: '30件', reading: '' },
    { spelling: '開始する', alias: '開始しない', reading: '' },
  ];
  const normalize = dictionaryNormalizer(glossary);
  assert.equal(normalize('インフォディカでインフォマチカとインフォマティカ'), 'InformaticaでInformaticaとInformatica');
  assert.equal(normalize('C S Vとc s v、AC S V、ラボ'), 'CSVとCSV、AC S V、ラボ');
  assert.equal(normalize('30件、開始しない'), '30件、開始しない');
  const text = 'インフォディカです';
  const first = { id: 'id', startUs: 5000, endUs: 9000, text, words: [{ text, startUs: 5000, endUs: 9000 }] };
  const corrected = dictionaryCorrection([first], { name: '転記', terms: [], glossary });
  assert.deepEqual(corrected.segments, [{ id: 'id', startUs: 5000, endUs: 9000, text: 'Informaticaです' }]);
  assert.equal(corrected.changed, 1);
  assert.equal(first.text, text);
});
