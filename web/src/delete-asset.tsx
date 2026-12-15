import { useState } from 'react';
import { assetUrl, dateLabel, send, type Asset, type Run } from './client.js';

export function DeleteAssetButton({ asset, run, onDeleted, compact = false }: {
  asset: Asset; run: Run; onDeleted: () => void; compact?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  async function remove() {
    if (busy || !window.confirm([
      '「' + asset.name + '」（取り込み ' + dateLabel(asset.createdAt) + '）を削除しますか？ この操作は元に戻せません。',
      '取り込んだ原本、編集版、文字起こし、場面画像、レクチャー、根拠、知識、KT・操作手順と検証結果を削除します。',
      'この素材を使った人物の考察や解説動画も、該当する版を削除します。',
      '端末の元ファイルやダウンロード済みの資料は残ります。',
    ].join('\n\n'))) return;
    setBusy(true);
    const result = await run(() => send<{ purgePending: boolean }>(assetUrl(asset.id), 'DELETE'),
      ({ purgePending }) => purgePending
        ? '素材と生成情報を削除しました。一部のファイルは削除待ちです。自動で再試行します。'
        : '素材と生成情報を削除しました。');
    if (result) onDeleted();
    else setBusy(false);
  }
  return <button type="button" className="danger" disabled={busy} onClick={() => void remove()}
    aria-label={compact ? asset.name + ' を削除' : undefined}>
    {busy ? '削除中…' : compact ? '削除' : '素材を削除'}
  </button>;
}
