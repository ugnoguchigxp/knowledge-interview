import { useEffect, useState } from 'react';
import { renderStatus, type RenderJob } from '../presentation-client.js';

/** 描画ジョブの一覧と再生中のジョブ。実行中のジョブは3秒ごとに状態を取り直す。 */
export function useRenders(renders: RenderJob[]) {
  const [jobs, setJobs] = useState(renders);
  const [play, setPlay] = useState<string>();
  useEffect(() => { setJobs(renders); }, [renders]);
  const activeIds = jobs.filter((job) => job.state === 'queued' || job.state === 'running').map((job) => job.id).join(',');
  useEffect(() => {
    if (!activeIds) return;
    let stopped = false;
    const timer = window.setInterval(() => {
      void Promise.all(activeIds.split(',').map((jobId) => renderStatus(jobId).catch(() => null))).then((updated) => {
        if (stopped) return;
        setJobs((current) => current.map((job) => updated.find((entry) => entry?.id === job.id) ?? job));
      });
    }, 3000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [activeIds]);
  return { jobs, setJobs, play, setPlay };
}
