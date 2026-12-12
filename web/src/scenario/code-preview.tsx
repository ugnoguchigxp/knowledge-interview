import { useDeferredValue, useMemo } from 'react';
import { generateSpec, lintScenario } from '../../../src/codegen.js';
import { errorText, type Detail, type ScenarioItem, type SecretInfo } from '../client.js';
import { cleanBody, reconcile } from './body.js';
import type { Edit } from './shared.js';

export function CodePreview({ edit, item, asset, secrets }: {
  edit: Edit; item: ScenarioItem; asset: Detail['asset']; secrets: SecretInfo[];
}) {
  const body = useDeferredValue(edit.body);
  const result = useMemo(() => {
    try {
      const cleaned = cleanBody(reconcile(body));
      const problems = lintScenario(cleaned, secrets.map((entry) => entry.name));
      const code = generateSpec(cleaned, {
        scenarioId: item.id, revisionId: edit.base, projectId: asset.projectId, sourceName: asset.name,
        secrets: secrets.map(({ name, kind, origins, passwordOnly }) => ({ name, kind, origins, passwordOnly })),
        audience: 'review', generatedAt: item.draft.createdAt,
      });
      return { code, problems, error: null as string | null };
    } catch (error) {
      return { code: '', problems: [] as string[], error: errorText(error) };
    }
  }, [body, secrets, item.id, item.draft.createdAt, edit.base, asset.projectId, asset.name]);
  return <section className="panel code-preview" aria-labelledby="code-heading">
    <div className="panel-heading"><h3 id="code-heading">生成コードのプレビュー</h3>
      <span className="muted">{edit.dirty ? '編集中の内容' : '保存済みの内容'}</span></div>
    {result.error && <p role="alert" className="error-text">プレビューを生成できません: {result.error}</p>}
    {result.problems.length > 0 && <div className="questions" role="status"><h4>確認が必要な点 {result.problems.length} 件</h4>
      <ul aria-label="コード生成の問題点">{result.problems.map((problem, i) =>
        // biome-ignore lint/suspicious/noArrayIndexKey: 問題点は文字列のみで ID を持たず、読み取り専用で並べ替えない
        <li key={i}>{problem}</li>)}</ul></div>}
    {!result.error && result.problems.length === 0 && <p className="muted" role="status">コード生成の問題はありません。</p>}
    {result.code && (
      // biome-ignore lint/a11y/noNoninteractiveTabindex: 横にあふれるコードをキーボードでスクロールできるよう、フォーカス可能にしている
      // biome-ignore lint/a11y/useAriaPropsSupportedByRole: 生成コードを読み上げ・ラベル指定（テストでも getByLabel）で特定するための名前で、役割を足すと region 扱いになる
      <pre className="code" tabIndex={0} aria-label="生成されたPlaywrightコード"><code>{result.code}</code></pre>
    )}
  </section>;
}
