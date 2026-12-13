import type { ScenarioBody, Step } from '../../src/contracts.js';
import { DEMO_ORIGIN, DEMO_PASSWORD } from './demo.js';

/** 録画と検証の実行時に使う値。秘密情報の値はデモアプリ専用の公開値。 */
export const demoValues: Record<string, string> = { SALES_USER: 'sales01', SALES_PASSWORD: DEMO_PASSWORD };

const step = (id: string, intent: string, rest: Partial<Step>): Step => ({
  id, action: 'click', expect: [], intent, source: '映像', span: null, segmentIds: [], evidence: {},
  destructive: false, knowledgeIds: [], ...rest,
});
const literal = (text: string) => ({ kind: 'literal' as const, text });
const row = (id: string) => ({ role: 'row', name: id, exact: false });
const button = (name: string, within?: ReturnType<typeof row>[]) => ({ role: 'button', name, exact: true, ...(within ? { within } : {}) });

const base = (title: string, description: string, steps: Step[], questions: string[] = []): ScenarioBody => ({
  title, description,
  baseUrl: literal(DEMO_ORIGIN),
  origins: [DEMO_ORIGIN],
  parameters: [
    { name: 'SALES_USER', kind: 'param', description: '受注管理システムのユーザーID', example: 'sales01' },
    { name: 'SALES_PASSWORD', kind: 'sensitive', description: '受注管理システムのパスワード' },
  ],
  secrets: ['SALES_PASSWORD'],
  steps, questions,
});

const loginSteps = (): Step[] => [
  step('open', 'ログイン画面を開く', { action: 'navigate', url: literal('/login.html') }),
  step('user', 'ユーザーIDを入力する', { action: 'fill', target: { label: 'ユーザーID' }, value: { kind: 'param', name: 'SALES_USER' } }),
  step('password', 'パスワードを入力する', { action: 'fill', target: { label: 'パスワード' }, value: { kind: 'secret', name: 'SALES_PASSWORD' } }),
  step('login', 'ログインする', {
    target: button('ログイン'),
    expect: [{ kind: 'url', text: literal('/orders.html') }, { kind: 'visible', target: { role: 'heading', name: '受注一覧', exact: true } }],
  }),
];

const search = (id: string): Step[] => [
  step('search-input', '受注番号で検索する', { action: 'fill', target: { label: '検索' }, value: literal(id) }),
  step('search', '検索を実行する', { target: button('検索'), expect: [{ kind: 'visible', target: { role: 'row', name: id, exact: false } }] }),
];

const dialog = { role: 'dialog', name: '数量の編集', exact: true };

/** 正解のシナリオ。録画・解析・コード生成・検証の評価に使う。 */
export const login = (): ScenarioBody => base('ログインする', 'デモの受注管理システムにログインする。', loginSteps());

export const editQuantity = (): ScenarioBody => base('受注の数量を変更する', '受注を検索して数量を直し、保存する。', [
  ...loginSteps(),
  ...search('A-1001'),
  step('edit', '編集ダイアログを開く', { target: { ...button('編集', [row('A-1001')]) }, expect: [{ kind: 'visible', target: dialog }] }),
  step('quantity', '数量を12に変更する', { action: 'fill', target: { label: '数量', within: [dialog] }, value: literal('12') }),
  step('save', '保存する', {
    target: button('保存', [dialog]), expect: [{ kind: 'text', text: literal('保存しました') }],
    knowledgeIds: ['K-1'], note: '保存後に画面右下へ通知が出る。',
  }),
]);

export const deleteOrder = (): ScenarioBody => base('受注を削除する', '受注を削除する。削除前の確認ダイアログで承諾する。', [
  ...loginSteps(),
  step('accept', '確認ダイアログを承諾する準備をする', { action: 'dialog', value: literal('accept') }),
  step('delete', 'A-1003を削除する', {
    target: button('削除', [row('A-1003')]), destructive: true,
    expect: [{ kind: 'text', text: literal('削除しました') }, { kind: 'hidden', target: row('A-1003') }],
  }),
]);

/** 「エラーが出た場合は」という条件を語る台本。 */
export const conditionalEdit = (): ScenarioBody => base('数量エラーの場合に直す', '数量に0を入れるとエラーになる。エラーが出たら入れ直す。', [
  ...loginSteps(),
  step('edit', '編集ダイアログを開く', { target: button('編集', [row('A-1002')]), expect: [{ kind: 'visible', target: dialog }] }),
  step('zero', '数量に0を入れる', { action: 'fill', target: { label: '数量', within: [dialog] }, value: literal('0') }),
  step('save-zero', '保存を試す', { target: button('保存', [dialog]), expect: [{ kind: 'visible', target: { text: '数量は1以上の整数で入力してください' } }] }),
  step('fix', 'エラーが出た場合は数量を入れ直す', {
    action: 'fill', target: { label: '数量', within: [dialog] }, value: literal('8'),
    when: { kind: 'visible', target: { text: '数量は1以上の整数で入力してください' } },
  }),
  step('save', '保存する', { target: button('保存', [dialog]), expect: [{ kind: 'text', text: literal('保存しました') }] }),
], ['数量が在庫を超える場合はどう扱いますか。']);

/** 台本（ナレーション）。キーはステップID。 */
const loginNarration = {
  open: 'まず、受注管理システムのログイン画面を開きます。',
  user: 'ユーザーIDを入力します。',
  password: '次にパスワードを入力します。',
  login: 'ログインボタンを押します。',
};
export const narrations = {
  login: loginNarration,
  editQuantity: {
    ...loginNarration,
    'search-input': '受注番号で検索します。',
    search: '検索ボタンを押します。',
    edit: '次に編集ボタンを押して、編集画面を開きます。',
    quantity: '数量を十二に変更します。',
    save: '最後に保存を押します。保存しましたと表示されれば完了です。',
  },
  deleteOrder: {
    ...loginNarration,
    delete: '不要な受注は削除ボタンで削除します。確認ダイアログが出たら、削除を承諾します。',
  },
  conditionalEdit: {
    ...loginNarration,
    edit: '編集ボタンを押します。',
    zero: '数量にゼロを入れてみます。',
    'save-zero': '保存を押すと、数量はイチ以上で入力してくださいとエラーが出ます。',
    fix: 'エラーが出た場合は、正しい数量を入れ直します。',
    save: 'もう一度保存を押します。',
  },
} satisfies Record<string, Record<string, string>>;

/**
 * 似たレイアウトの2つのフォーム（顧客の登録・配送先の登録）を往復する。場面画像の試験用:
 * 画面は「A（空）」「A（氏名を入力）」「B」の3種類（録画の最初の白紙も含めて4種類）で、AとBに戻ったときは再登場になる。
 */
export const formRoundTrip = (): ScenarioBody => base('2つのフォームを往復する', '顧客の登録と配送先の登録を行き来する。', [
  step('open', '顧客の登録を開く', { action: 'navigate', url: literal('/form-a.html') }),
  step('to-b', '配送先へ進む', { target: button('配送先へ進む'), expect: [{ kind: 'url', text: literal('/form-b.html') }] }),
  step('to-a', '顧客へ戻る', { target: button('顧客へ戻る'), expect: [{ kind: 'url', text: literal('/form-a.html') }] }),
  step('name', '氏名を入力する', { action: 'fill', target: { label: '氏名' }, value: literal('山田太郎') }),
  step('to-b-again', '配送先へ進む（2回目）', { target: button('配送先へ進む'), expect: [{ kind: 'url', text: literal('/form-b.html') }] }),
]);

/** 画面に収まらない手順書の下にあるボタンを押す。押す前にスクロールが起きる（スクロールだけの状態の試験用）。 */
export const longPage = (): ScenarioBody => base('長い手順書を確認する', '下までスクロールして確認ボタンを押す。', [
  step('open', '手順書を開く', { action: 'navigate', url: literal('/long.html') }),
  step('confirm', '確認する', { target: button('確認する'), expect: [{ kind: 'text', text: literal('確認しました') }] }),
]);
