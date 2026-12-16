import { useEffect, useState } from 'react';
import {
  assetUrl, projectUrl, RequestError, scenarioUrl, send, useRemote,
  type Detail, type Run, type ScenarioBody, type ScenarioItem, type SecretInfo,
} from '../client.js';
import { cleanBody, fresh, minimalBody, reconcile } from './body.js';
import type { Edit } from './shared.js';

/** シナリオ一覧・選択中の版・編集中の下書き・保存/承認/削除をまとめて持つ。 */
export function useScenarioRevision({ detail, time, run, refresh }: {
  detail: Detail; time: number; run: Run; refresh: () => void;
}) {
  const { asset } = detail;
  const [version, setVersion] = useState(0);
  const jobKey = detail.jobs.map((job) => job.id + job.state + (job.scope === 'screen' || job.scope === 'kt' ? job.progress : '')).join(',');
  const key = version + ':' + jobKey;
  const list = useRemote<ScenarioItem[]>(assetUrl(asset.id) + '/scenarios', key);
  const secretsResult = useRemote<SecretInfo[]>(projectUrl(asset.projectId) + '/secrets', key);
  const items = list?.value ?? [];
  const projectSecrets = secretsResult?.value ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const item = items.find((entry) => entry.id === selected) ?? (selected === null ? items[0] : undefined);
  const [edit, setEdit] = useState<Edit>();
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState<string>();
  const [approveError, setApproveError] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const track = detail.transcripts.find((entry) => entry.id === (edit?.transcriptId ?? asset.transcriptId));
  const segments = track?.segments ?? [];
  const latest = edit && items.find((entry) => entry.id === edit.id);
  const conflict = !!latest && !!edit?.dirty && latest.draftId !== edit.base;
  const reload = () => setVersion((value) => value + 1);

  useEffect(() => {
    if (!item) { setEdit(undefined); return; }
    setEdit((current) => current && current.id === item.id && (current.dirty || current.base === item.draftId) ? current : fresh(item));
  }, [item]);
  useEffect(() => {
    if (!edit?.dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [edit?.dirty]);

  const change = (body: ScenarioBody) => setEdit((current) => current ? { ...current, body, dirty: true } : current);

  function choose(id: string) {
    if (edit?.dirty && id !== edit.id && !window.confirm('未保存の変更があります。破棄して切り替えますか？')) return;
    setSelected(id); setConfirm(false); setStale(undefined); setApproveError(undefined);
    const next = items.find((entry) => entry.id === id);
    if (next) setEdit(fresh(next));
  }
  function create() {
    if (busy) return;
    setBusy(true);
    void run(async () => {
      const created = await send<ScenarioItem>(assetUrl(asset.id) + '/scenarios', 'POST', {
        base: null, transcriptId: asset.transcriptId, body: minimalBody(time, detail.evidence, segments),
      });
      setSelected(created.id);
      setEdit(fresh(created));
      reload();
    }, '操作手順を追加しました。タイトルと手順を入力してください。').finally(() => setBusy(false));
  }
  function save(next?: ScenarioBody) {
    if (!edit || busy) return;
    const body = cleanBody(reconcile(next ?? edit.body));
    setBusy(true);
    return run(async () => {
      try {
        const saved = await send<ScenarioItem>(assetUrl(asset.id) + '/scenarios/' + edit.id, 'PUT', {
          base: edit.base, transcriptId: edit.transcriptId, body,
        });
        setEdit(fresh(saved)); setStale(undefined); setConfirm(false); setApproveError(undefined);
        reload(); refresh();
        return saved;
      } catch (error) {
        if (error instanceof RequestError && error.status === 409) { setStale(error.message); reload(); }
        throw error;
      }
    }, '操作手順の下書きを保存しました。').finally(() => setBusy(false));
  }
  function approve(current: ScenarioItem) {
    if (!confirm || busy) return;
    setBusy(true);
    setApproveError(undefined);
    void run(async () => {
      try {
        await send<ScenarioItem>(scenarioUrl(current.id) + '/approve', 'POST', { revision: current.draftId });
        setConfirm(false); reload(); refresh();
      } catch (error) {
        if (error instanceof RequestError && error.status === 422) { setApproveError(error.message); return; }
        throw error;
      }
    }, '操作手順の版を承認しました。').finally(() => setBusy(false));
  }
  function remove(current: ScenarioItem) {
    if (!window.confirm('「' + current.draft.body.title + '」を削除しますか？')) return;
    void run(async () => {
      await send(scenarioUrl(current.id), 'DELETE');
      setSelected(null); setEdit(undefined); reload();
    }, '操作手順を削除しました。');
  }

  return {
    key, list, items, item, projectSecrets, edit, setEdit, busy, stale, setStale, approveError, confirm, setConfirm,
    segments, latest, conflict, change, choose, create, save, approve, remove, reload, chooseLatest: () => setSelected(null),
  };
}

export type ScenarioRevision = ReturnType<typeof useScenarioRevision>;
