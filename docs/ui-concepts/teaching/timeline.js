// 試作用の単一トラック。時間は整数ミリ秒、各区間は [start, end) で扱う。
window.teachingTimeline = (() => {
  function duration(clip) { return clip.end - clip.start; }
  function length(clips) { return clips.reduce((sum, clip) => sum + duration(clip), 0); }
  function offset(clips, index) { return length(clips.slice(0, index)); }

  function locate(clips, time) {
    let start = 0;
    for (const [index, clip] of clips.entries()) {
      const next = start + duration(clip);
      if (time < next || index === clips.length - 1) {
        return { index, source: Math.min(clip.end, clip.start + Math.max(0, time - start)) };
      }
      start = next;
    }
  }

  function edit(clips, index, source, action, change) {
    const current = clips[index];
    const next = [...clips];
    let selected = index;
    if (action === 'split') {
      if (source <= current.start || source >= current.end) return;
      next.splice(index, 1, { ...current, end: source }, { ...current, start: source });
      selected++;
    } else if (action === 'remove') {
      if (next.length === 1) return;
      next.splice(index, 1);
      selected = Math.min(index, next.length - 1);
    } else if (action === 'left' || action === 'right') {
      selected += action === 'left' ? -1 : 1;
      if (!next[selected]) return;
      [next[index], next[selected]] = [next[selected], current];
    } else if (action === 'apply') {
      if (!(change.start >= 0 && change.start < change.end)) return;
      next[index] = change;
    } else return;
    return { clips: next, time: offset(next, selected) };
  }
  return { length, offset, locate, edit };
})();
