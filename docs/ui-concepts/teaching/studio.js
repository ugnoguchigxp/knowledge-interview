(() => {
  const root = document.getElementById('ki-studio');
  const get = id => root.querySelector('#ks-' + id);
  const show = (id, value) => { get(id).hidden = !value; };
  const write = (id, text) => { get(id).textContent = text; };
  const click = (id, fn) => { get(id).onclick = fn; };
  function append(parent, tag, text) {
    const el = document.createElement(tag);
    el.textContent = text;
    parent.append(el);
    return el;
  }
  function onSubmit(id, fn) {
    get(id).onsubmit = event => { event.preventDefault(); fn(); };
  }
  function requireText(input) {
    input.setCustomValidity(input.value.trim() ? '' : '空白以外の文字を入力してください。');
    input.oninput = () => input.setCustomValidity('');
    return input.reportValidity();
  }
  function clock(ms) {
    const tenths = Math.floor(ms / 100);
    const pad = n => String(n).padStart(2, '0');
    return pad(Math.floor(tenths / 600)) + ':' + pad(Math.floor(tenths / 10) % 60) + '.' + tenths % 10;
  }

  const timeline = window.teachingTimeline;
  const film = get('film');
  const raw = get('raw');
  const form = get('project');
  const projects = [];
  const emptyDraft = () => ({ text: '', why: '', question: '', citation: null });
  function project(info) {
    return { page: 'assets', clips: [], time: 0, history: [], quote: '', draft: emptyDraft(), revising: null, points: [], ...info };
  }

  const art = project({
    name: '遠い山と近い山の描き分け', learners: '風景画を始めた人', goal: '色の濃さで奥行きを表現できる',
    page: 'editor', url: get('cover').src, filename: '山の描き分け.webm', duration: 24000,
    clips: [
      { start: 0, end: 4000, caption: '山の色の濃さを比べてみましょう' },
      { start: 4500, end: 9500, caption: '遠くの山は空に近い淡い色で' },
      { start: 12000, end: 17000, caption: '少しずつ手前の山を濃くします' },
      { start: 18000, end: 24000, caption: '手前に濃い木を描くと奥行きが出ます' },
    ],
  });
  const quote = '入店直後は挨拶だけ。同じ二足を何度も履き替えていたら、「どこか気になるところはありますか」と聞きます。';
  const talk = project({
    name: 'お客さまに声をかけるタイミング', learners: '靴売り場に初めて立つ人', goal: 'お客さまの様子を見て声をかけられる',
    page: 'points', quote,
    draft: { text: '同じ二足を何度も履き替えているときに、気になるところを尋ねる。', why: '',
      question: '声をかけずに待つのはどんなときですか？', citation: { quote } },
  });

  let current;
  let editing = false;
  let dirty = false;
  // サンプルを開いても、入力しかけた新規プロジェクトを上書きしない。
  let pending = {};
  function values() { return Object.fromEntries([...new FormData(form)].map(([key, v]) => [key, v.trim()])); }
  function start(edit) {
    if (!canLeave()) return;
    pause();
    editing = edit;
    write('heading', edit ? '題材を編集' : '新規プロジェクト');
    write('create', edit ? '変更を反映' : 'プロジェクトを作成 →');
    show('work', false);
    show('start', true);
    show('examples', !edit);
    show('cancel', edit);
    show('recent', !edit && projects.length > 0);
    get('list').replaceChildren();
    for (const p of projects) {
      const button = append(get('list'), 'button', p.name + ' →');
      button.onclick = () => openProject(p, p.page);
    }
    const data = edit ? current : pending;
    for (const field of form.querySelectorAll('input, textarea')) {
      field.value = data[field.name] || '';
      field.setCustomValidity('');
    }
    form.querySelector('details').open = !!(data.tags || data.about);
    form.elements.namedItem('name').focus();
  }
  click('home', () => start(false));
  click('info', () => start(true));
  click('cancel', () => openProject(current, current.page));
  click('art', () => openProject(art, 'editor'));
  click('talk', () => openProject(talk, 'points'));
  onSubmit('project', () => {
    if (!requireText(form.elements.namedItem('name'))) return;
    if (editing) {
      Object.assign(current, values());
      openProject(current, current.page);
    } else {
      const created = project(values());
      projects.unshift(created);
      form.reset();
      openProject(created, 'assets');
    }
  });
  function openProject(p, page) {
    if (!editing) pending = values();
    current = p;
    show('start', false);
    show('work', true);
    write('title', p.name);
    write('purpose', [p.learners, p.goal].filter(Boolean).join('　/　'));
    get('quote').value = p.quote;
    get('quote').setCustomValidity('');
    get('file').value = '';
    write('error', '');
    setSource();
    navigate(page);
  }
  function setSource() {
    show('upload', !current.url);
    show('original', current.url);
    show('cut', current.url);
    show('empty', !current.url);
    write('filename', current.filename || '');
    for (const player of [raw, film]) {
      if (current.url && player.src === current.url) continue;
      if (current.url) player.src = current.url;
      else { player.removeAttribute('src'); player.load(); }
    }
  }
  function navigate(page) {
    if (!canLeave()) return;
    pause();
    write('message', '');
    current.page = page;
    for (const tab of get('tabs').children) {
      const active = page === tab.dataset.page;
      tab.setAttribute('aria-pressed', String(active));
      show(tab.dataset.page, active);
    }
    if (page === 'editor' && current.url) drawEditor();
    if (page === 'points') drawPoints();
    if (page === 'lesson') {
      drawSaved('document');
      const count = current.points.filter(point => point.question.trim()).length;
      write('pending', count ? '本人への質問 ' + count + ' 件は教材から除いています。' : '');
      show('pending', count > 0);
    }
  }
  for (const tab of get('tabs').children) tab.onclick = () => navigate(tab.dataset.page);
  click('find', () => { navigate('assets'); get('file').focus(); });
  click('to-editor', () => navigate('editor'));
  click('return', () => navigate('points'));
  click('review', () => navigate('lesson'));

  // 動画はこの画面の Blob URL だけで扱う。送信やディスクへの保存はしない。
  get('file').onchange = () => {
    const file = get('file').files[0];
    if (!file) return;
    const owner = current;
    const url = URL.createObjectURL(file);
    const probe = document.createElement('video');
    probe.preload = 'metadata';
    write('error', '');
    get('file').disabled = true;
    function finish() {
      get('file').disabled = false;
      const duration = Math.floor(probe.duration * 1000);
      if (probe.error || !probe.videoWidth || !Number.isSafeInteger(duration) || duration < 1) {
        URL.revokeObjectURL(url);
        if (owner === current) {
          write('error', '再生できる動画を選んでください。長さを取得できない形式は試作の対象外です。');
          get('file').value = '';
        }
        return;
      }
      Object.assign(owner, { url, duration, filename: file.name, clips: [{ start: 0, end: duration, caption: '' }] });
      if (owner === current) {
        setSource();
        if (current.page === 'editor') drawEditor();
      }
    }
    probe.onloadedmetadata = probe.onerror = () => {
      probe.onloadedmetadata = probe.onerror = null;
      finish();
    };
    probe.src = url;
  };

  function original(source) {
    if (!canLeave()) return;
    navigate('assets');
    raw.currentTime = source / 1000;
    write('message', '原本の ' + clock(source) + ' を開きました。');
    raw.focus();
  }

  // 原本への参照はポイントを作った時点の区間を保持し、場面の並びとは独立させる。
  function cite(parent, citation) {
    if (!citation) append(parent, 'small', '出典なし・要確認');
    else if (citation.quote) append(parent, 'blockquote', citation.quote);
    else {
      const button = append(parent, 'button', '原本 ' + clock(citation.start) + ' – ' + clock(citation.end) + ' ↗');
      button.type = 'button';
      button.onclick = () => original(citation.start);
    }
  }
  function hasDraft() {
    const { text, why, question } = current.draft;
    return current.revising !== null || !!(text || why || question);
  }
  function beginPoint(citation) {
    if (!canLeave()) return;
    const draft = current.draft;
    const occupied = hasDraft() && JSON.stringify(draft.citation) !== JSON.stringify(citation);
    if (!occupied) draft.citation = citation;
    navigate('points');
    if (occupied) write('message', '入力中のポイントがあります。下書きに追加するか、入力をクリアしてから出典を選び直してください。');
    get('point').focus();
  }
  get('quote').addEventListener('input', () => { current.quote = get('quote').value; });
  onSubmit('words', () => {
    if (requireText(get('quote'))) beginPoint({ quote: current.quote.trim() });
  });
  function drawPoints() {
    get('citation').replaceChildren();
    cite(get('citation'), current.draft.citation);
    get('point').value = current.draft.text;
    get('point').setCustomValidity('');
    get('why').value = current.draft.why;
    get('question').value = current.draft.question;
    write('add', current.revising === null ? '教材の下書きに追加' : '下書きを更新');
    write('discard', current.revising === null ? '入力をクリア' : '変更を取り消す');
    drawSaved('saved');
  }
  function drawSaved(id) {
    const list = get(id);
    list.replaceChildren();
    if (!current.points.length) append(list, 'p', '教えるポイントを追加すると、ここに表示されます。');
    for (const [index, point] of current.points.entries()) {
      const entry = append(list, 'article', '');
      append(entry, 'strong', point.text);
      if (point.why) append(entry, 'p', point.why);
      if (id === 'saved') {
        cite(entry, point.citation);
        if (point.question.trim()) append(entry, 'p', '本人への質問　' + point.question);
        const button = append(entry, 'button', 'ポイントを編集');
        button.onclick = () => {
          if (hasDraft()) {
            write('message', '先に入力中のポイントを下書きに反映するか、入力を取り消してください。');
            return;
          }
          current.revising = index;
          current.draft = { ...point };
          write('message', '');
          drawPoints();
          get('point').focus();
        };
      } else if (!point.citation) append(entry, 'small', '出典なし・要確認');
      else if (!point.citation.quote) cite(entry, point.citation);
    }
  }
  get('point').addEventListener('input', () => { current.draft.text = get('point').value; });
  get('why').oninput = () => { current.draft.why = get('why').value; };
  get('question').oninput = () => { current.draft.question = get('question').value; };
  onSubmit('draft', () => {
    if (!requireText(get('point'))) return;
    current.points[current.revising ?? current.points.length] = current.draft;
    write('message', current.revising === null ? '教材の下書きに追加しました。' : '下書きを更新しました。');
    current.revising = null;
    current.draft = emptyDraft();
    drawPoints();
  });
  click('discard', () => {
    current.revising = null;
    current.draft = emptyDraft();
    drawPoints();
    write('message', '');
  });

  let selected = -1;
  let frame;
  let playing = false;
  const position = () => timeline.locate(current.clips, current.time);
  function pause() {
    playing = false;
    cancelAnimationFrame(frame);
    raw.pause();
    film.pause();
    write('play', '▶ 再生');
  }
  function canLeave() {
    if (dirty) {
      write('invalid', '先に変更を適用するか、取り消してください。');
      get('apply').focus();
    }
    return !dirty;
  }
  function select(index) {
    const clip = current.clips[index];
    selected = index;
    write('selected', '場面 ' + (index + 1) + ' / ' + current.clips.length);
    write('sub', clip.caption);
    get('in').value = clip.start / 1000;
    get('out').value = clip.end / 1000;
    get('out').max = get('in').max = current.duration / 1000;
    get('text').value = clip.caption;
    get('mute').checked = film.muted = !!clip.muted;
    get('left').disabled = !index;
    get('right').disabled = index === current.clips.length - 1;
    get('remove').disabled = current.clips.length === 1;
    for (const [i, button] of Array.from(get('track').children).entries()) {
      button.setAttribute('aria-pressed', String(i === index));
    }
  }
  function display(seek) {
    const { index, source } = position();
    if (index !== selected) select(index);
    if (seek) film.currentTime = source / 1000;
    const clip = current.clips[index];
    get('seek').value = current.time;
    write('current', clock(current.time));
    write('clock', clock(source));
    get('split').disabled = source <= clip.start || source >= clip.end;
  }
  function drawEditor() {
    selected = -1;
    const length = timeline.length(current.clips);
    write('total', clock(length));
    get('seek').max = length;
    get('undo').disabled = !current.history.length;
    get('track').replaceChildren();
    current.clips.forEach((clip, index) => {
      const button = append(get('track'), 'button', '');
      const duration = clip.end - clip.start;
      button.style.flexGrow = String(duration / length * 100);
      button.setAttribute('aria-label', '場面 ' + (index + 1) + '、' + duration / 1000 + '秒　' + clip.caption);
      append(button, 'strong', String(index + 1));
      append(button, 'span', clip.caption || clock(clip.start));
      button.onclick = () => {
        if (!canLeave()) return;
        pause();
        current.time = timeline.offset(current.clips, index);
        display(true);
      };
    });
    display(true);
  }
  get('seek').oninput = event => {
    if (!canLeave()) { event.target.value = current.time; return; }
    pause();
    current.time = event.target.valueAsNumber;
    display(true);
  };
  click('source', () => original(position().source));
  click('link', () => {
    const clip = current.clips[selected];
    beginPoint({ start: clip.start, end: clip.end });
  });

  // プレビューは動画の原本時計で進め、編集の境目で次の区間へシークする。
  function play() {
    playing = true;
    write('play', 'Ⅱ 一時停止');
    film.play().catch(error => {
      if (error.name === 'AbortError') return;
      pause();
      write('message', 'このブラウザでは動画を再生できません。');
    });
    frame = requestAnimationFrame(tick);
  }
  function tick() {
    if (!playing) return;
    if (!film.seeking) {
      const clip = current.clips[selected];
      const source = Math.floor(film.currentTime * 1000);
      const start = timeline.offset(current.clips, selected);
      const next = film.ended || source >= clip.end;
      current.time = start + (next ? clip.end : Math.max(clip.start, source)) - clip.start;
      const last = next && selected === current.clips.length - 1;
      display(next);
      if (last) { pause(); return; }
      if (next && film.paused) { play(); return; }
    }
    frame = requestAnimationFrame(tick);
  }
  click('play', () => {
    if (!canLeave()) return;
    if (playing) { pause(); return; }
    if (current.time === timeline.length(current.clips)) {
      current.time = 0;
      display(true);
    }
    play();
  });

  function modify(action, change) {
    if (!canLeave()) return;
    pause();
    const { clips, time, history } = current;
    const next = timeline.edit(clips, selected, position().source, action, change);
    if (!next) return;
    history.push({ clips, time });
    Object.assign(current, next);
    drawEditor();
    write('message', ({ left: '前へ移動しました。', right: '後ろへ移動しました。', remove: '編集版から場面を外しました。',
      split: '2つの場面に分割しました。', apply: '編集版に変更を適用しました。' })[action]);
  }
  for (const action of ['left', 'right', 'remove', 'split']) click(action, () => modify(action));
  click('undo', () => {
    if (!canLeave()) return;
    pause();
    Object.assign(current, current.history.pop());
    drawEditor();
    write('message', '直前の編集を元に戻しました。');
  });
  function edited(value) {
    dirty = value;
    get('apply').disabled = !value;
    show('revert', value);
    write('invalid', '');
  }
  get('inspector').oninput = () => { pause(); edited(true); };
  click('revert', () => { edited(false); select(selected); });
  onSubmit('inspector', () => {
    const start = Math.round(get('in').valueAsNumber * 1000);
    const end = Math.round(get('out').valueAsNumber * 1000);
    if (start >= end || end > current.duration) {
      write('invalid', '原本の範囲内で、終了を開始より後にしてください。');
      return;
    }
    edited(false);
    modify('apply', { start, end, caption: get('text').value.trim(), muted: get('mute').checked });
  });
})();
