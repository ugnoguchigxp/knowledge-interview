/**
 * 実素材の評価コーパス。素材・正解・結果はリポジトリの外（KI_EVAL_DIR、既定は ~/ki-eval）に置き、
 * リポジトリには形式と採点のコードだけを置く。
 */
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { kinds } from '../../src/contracts.js';

const strict = { additionalProperties: false };
const id = Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' });
/** 秒の数値、または "m:ss(.f)"・"h:mm:ss(.f)" の文字列。 */
const clock = Type.Union([Type.Number({ minimum: 0 }), Type.String({ pattern: '^\\d+(:\\d{1,2}){1,2}(\\.\\d+)?$' })]);

export const scenarioSchema = Type.Object({
  id,
  title: Type.String({ minLength: 1 }),
  /** media/ からの相対パス。画面録画などまだ用意していない素材は null。 */
  file: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  sha256: Type.Optional(Type.String({ pattern: '^[0-9a-f]{64}$' })),
  bytes: Type.Optional(Type.Integer({ minimum: 0 })),
  durationSeconds: Type.Optional(Type.Number({ minimum: 0 })),
  source: Type.Object({
    url: Type.String(), page: Type.Optional(Type.String()), publisher: Type.String(),
    retrievedAt: Type.String(), terms: Type.String(),
  }, strict),
  /** tune=調整に使う。holdout=調整に使わない検証用（--split holdout で明示したときだけ実行する）。 */
  split: Type.Union([Type.Literal('tune'), Type.Literal('holdout')]),
  capture: Type.Union([Type.Literal('camera'), Type.Literal('screen')]),
  tags: Type.Array(Type.String()),
  project: Type.Optional(Type.Object({
    equipment: Type.Optional(Type.String()), process: Type.Optional(Type.String()),
  }, strict)),
}, strict);
export type Scenario = Static<typeof scenarioSchema>;

export const manifestSchema = Type.Object({
  version: Type.Literal(1),
  scenarios: Type.Array(scenarioSchema),
}, strict);
export type Manifest = Static<typeof manifestSchema>;

export const annotationSchema = Type.Object({
  version: Type.Literal(1),
  scenario: id,
  /** todo=未着手、draft=書きかけ、done=採点に使える。todo の正解は採点しない。 */
  status: Type.Union([Type.Literal('todo'), Type.Literal('draft'), Type.Literal('done')]),
  annotator: Type.Optional(Type.String()),
  notes: Type.Optional(Type.String()),
  /** 実行前に承認済みの辞書として登録する用語。 */
  dictionary: Type.Array(Type.Object({
    spelling: Type.String({ minLength: 1 }), reading: Type.String(), alias: Type.Optional(Type.String()),
  }, strict)),
  /** 文字起こしに出るべき用語。at を書くと、その前後15秒の発話にあるときだけ一致とする。 */
  terms: Type.Array(Type.Object({ text: Type.String({ minLength: 1 }), at: Type.Optional(clock) }, strict)),
  /** 発言どおりの書き起こし（CER用）。区間は発話の切れ目に合わせる。 */
  references: Type.Array(Type.Object({ start: clock, end: clock, text: Type.String({ minLength: 1 }) }, strict)),
  /** 話者の人数。話者分離のモデルを設定したときに比べる。 */
  speakers: Type.Optional(Type.Integer({ minimum: 1 })),
  /** 根拠として静止画が欲しい場面。その区間（±toleranceSeconds、既定1秒）の画像があれば一致。 */
  moments: Type.Array(Type.Object({
    id, description: Type.String({ minLength: 1 }), start: clock, end: clock,
    toleranceSeconds: Type.Optional(Type.Number({ minimum: 0 })),
  }, strict)),
  /** 取り出されるべき知識。keywords の半分以上を含み、根拠の発話が区間（±10秒）に重なれば一致。 */
  knowledge: Type.Array(Type.Object({
    id, kind: Type.Enum(kinds), statement: Type.String({ minLength: 1 }), start: clock, end: clock,
    keywords: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    /** 画面にしか現れない知識（ナレーションにない）。既定は false。画面だけの知識の再現の分母になる。 */
    visualOnly: Type.Optional(Type.Boolean()),
  }, strict)),
  /** 素材にない主張。keywords をすべて含む知識が生成されたら違反として数える。 */
  mustNotClaim: Type.Array(Type.Object({
    statement: Type.String({ minLength: 1 }), keywords: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  }, strict)),
  /** 承認後の横断検索。expect は knowledge の id。上位5件に対応する知識があれば一致。 */
  searches: Type.Array(Type.Object({ query: Type.String({ minLength: 1 }), expect: Type.Array(id, { minItems: 1 }) }, strict)),
}, strict);
export type Annotation = Static<typeof annotationSchema>;

export const labelValues = ['correct', 'partial', 'wrong', 'duplicate'] as const;
export type LabelValue = (typeof labelValues)[number];
export const labelsSchema = Type.Object({
  version: Type.Literal(1),
  scenario: id,
  /** 生成された知識の内容ハッシュごとの人の判定。label が null のものは未判定。 */
  items: Type.Record(Type.String(), Type.Object({
    label: Type.Union([Type.Literal('correct'), Type.Literal('partial'), Type.Literal('wrong'), Type.Literal('duplicate'), Type.Null()]),
    note: Type.Optional(Type.String()),
    kind: Type.String(), title: Type.String(), claims: Type.Array(Type.String()),
    cited: Type.Array(Type.String()), firstSeenRun: Type.String(),
  }, strict)),
}, strict);
export type Labels = Static<typeof labelsSchema>;

export function seconds(value: number | string): number {
  if (typeof value === 'number') return value;
  return value.split(':').map(Number).reduce((total, part) => total * 60 + part, 0);
}
export const us = (value: number | string) => Math.round(seconds(value) * 1e6);

/** dist/test/eval から見たリポジトリの根。 */
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** シンボリックリンクを解いた絶対パス。まだない部分は、存在する親を解いてからつなぐ。 */
function real(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync.native(absolute);
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(real(parent), basename(absolute));
}

/** a が b と同じか、b の中にあるか。 */
function within(a: string, b: string) {
  const inside = relative(b, a);
  return inside === '' || (!inside.startsWith('..') && !isAbsolute(inside));
}

export function evalRoot(env: NodeJS.ProcessEnv = process.env, root = repoRoot): string {
  const path = resolve(env.KI_EVAL_DIR || join(homedir(), 'ki-eval'));
  if (within(path, root) || within(real(path), real(root))) {
    throw new Error('KI_EVAL_DIR はリポジトリの外を指定してください: ' + path);
  }
  return path;
}

/** 素材のパス。media/ の外を指すものは拒否する。 */
export function mediaFile(mediaDir: string, file: string): string {
  const path = resolve(mediaDir, file);
  if (!within(path, mediaDir) || path === resolve(mediaDir)) throw new Error('素材は media/ の中を指定してください: ' + file);
  return path;
}

export const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\p{Z}\s]/gu, '');

export const paths = (root: string) => ({
  manifest: join(root, 'corpus.json'),
  media: join(root, 'media'),
  annotation: (scenario: string) => join(root, 'annotations', scenario + '.json'),
  labels: (scenario: string) => join(root, 'labels', scenario + '.json'),
  runs: join(root, 'runs'),
});

function check<T>(schema: TSchema, value: unknown, file: string): T {
  if (Value.Check(schema, value)) return value as T;
  const problems = Array.from(Value.Errors(schema, value)).slice(0, 5)
    .map((error) => (error.instancePath || '/') + ' ' + error.message);
  throw new Error(file + ' の形式が正しくありません: ' + problems.join('; '));
}

export async function readJson<T>(schema: TSchema, file: string): Promise<T> {
  return check<T>(schema, JSON.parse(await readFile(file, 'utf8')), file);
}
export async function readOptional<T>(schema: TSchema, file: string): Promise<T | null> {
  return existsSync(file) ? readJson<T>(schema, file) : null;
}
/** 途中で止まっても元のファイルが壊れないよう、一時ファイルに書いてから置き換える。 */
export async function writeJson(file: string, value: unknown) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = file + '.tmp-' + process.pid;
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n');
  await rename(temporary, file);
}

export function emptyAnnotation(scenario: string): Annotation {
  return { version: 1, scenario, status: 'todo', dictionary: [], terms: [], references: [], moments: [],
    knowledge: [], mustNotClaim: [], searches: [] };
}

/** 採点に使う前に、正解どうしの参照と時刻の前後を確かめる。 */
export function annotationProblems(annotation: Annotation, durationSeconds?: number): string[] {
  const problems: string[] = [];
  const known = new Set(annotation.knowledge.map((entry) => entry.id));
  const spans: [string, number | string, number | string][] = [
    ...annotation.references.map((entry, index) => ['references[' + index + ']', entry.start, entry.end] as [string, number | string, number | string]),
    ...annotation.moments.map((entry) => ['moments.' + entry.id, entry.start, entry.end] as [string, number | string, number | string]),
    ...annotation.knowledge.map((entry) => ['knowledge.' + entry.id, entry.start, entry.end] as [string, number | string, number | string]),
  ];
  for (const [name, start, end] of spans) {
    if (seconds(start) > seconds(end)) problems.push(name + ' の開始が終了より後です。');
    if (durationSeconds != null && seconds(end) > durationSeconds + 1) problems.push(name + ' が素材の長さを超えています。');
  }
  for (const group of [annotation.moments, annotation.knowledge]) {
    const ids = group.map((entry) => entry.id);
    for (const duplicate of new Set(ids.filter((value, index) => ids.indexOf(value) !== index))) problems.push('id が重複しています: ' + duplicate);
  }
  const keywordSets = [...annotation.knowledge.map((entry) => ['knowledge.' + entry.id, entry.keywords] as const),
    ...annotation.mustNotClaim.map((entry, index) => ['mustNotClaim[' + index + ']', entry.keywords] as const)];
  for (const [name, keywords] of keywordSets) {
    if (keywords.some((keyword) => !normalize(keyword))) problems.push(name + ' に記号や空白だけのキーワードがあります。');
  }
  for (const search of annotation.searches) {
    for (const expected of search.expect) if (!known.has(expected)) problems.push('searches の expect が knowledge にありません: ' + expected);
  }
  return problems;
}
