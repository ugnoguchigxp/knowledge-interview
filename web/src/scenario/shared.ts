import { type expectationKinds, paramNamePattern, type stepActions, type stepSources } from '../../../src/contracts.js';
import type { ScenarioBody, StepRunResult } from '../client.js';
import { originPattern } from '../secrets-settings.js';

export type ActionName = (typeof stepActions)[number];
export type Source = (typeof stepSources)[number];
export type Edit = { id: string; base: string; transcriptId: string | null; body: ScenarioBody; dirty: boolean };

export const statusLabel = { draft: '下書き', approved: '承認済み', needs_review: '要再確認' } as const;
export const originLabel = { generated: '解析で生成', human: '手動' } as const;
export const actionLabel: Record<ActionName, string> = {
  navigate: '移動（navigate）', click: 'クリック（click）', dblclick: 'ダブルクリック（dblclick）', fill: '入力（fill）',
  press: 'キー操作（press）', select: '選択（select）', check: 'チェック（check）', uncheck: 'チェック解除（uncheck）',
  upload: 'ファイル添付（upload）', hover: 'ホバー（hover）', dialog: 'ダイアログ（dialog）', wait: '待機（wait）',
  assert: '確認（assert）', human: '人に依頼（human）',
};
export const expectationLabel: Record<(typeof expectationKinds)[number], string> = {
  exactText: '文字を完全一致で確認', visible: '表示されている', hidden: '表示されていない', url: 'URLに含む', text: 'テキストを含む', title: 'タイトルに含む',
  checked: 'チェックあり', unchecked: 'チェックなし', result: '検索結果（指定した値または0件）', value: '入力値が一致する', selected: '選択肢の表示名が一致する',
};
export const valueKindLabel = { literal: '直接値', param: 'パラメータ', secret: '伏字', human: '人に依頼' } as const;
export const runStateLabel: Record<StepRunResult['state'], string> = {
  passed: '成功', failed: '失敗', skipped: '省略', human: '人の操作', repair: '修正候補あり',
};
export const roleHints = ['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'option', 'row', 'cell', 'tab', 'menuitem', 'heading', 'dialog', 'switch'];
export const targetActions: ActionName[] = ['click', 'dblclick', 'fill', 'press', 'select', 'check', 'uncheck', 'upload', 'hover', 'assert', 'wait'];
export const valueActions: ActionName[] = ['fill', 'select', 'upload', 'human'];
export const nameRule = new RegExp(paramNamePattern);
export const originRule = new RegExp(originPattern);
