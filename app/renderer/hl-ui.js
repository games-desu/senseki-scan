// SENSEKI SCAN ハイライト生成 — UI
// index.html のメインスクリプトの後に読み込む（$ / V / TPL / SETTINGS / loadTemplates / userDataReady /
// SCENE_CACHE / gateRatings / LAST_FILE / processing を共有）。認識は highlight.js、切り抜きは main.js の ffmpeg。
//
// 流れ: 1. 切り抜く区間の種類（得点前N秒 / ラリー全体 / 試合ごと）→ 2. 録画 → 解析 →
//       3. 保存する区間にチェック（既定＝自分の得点）→ 4. 保存形式（区間ごとに1本ずつ / 1本に繋げる）
(() => {
  const H = window.Highlight;
  const hv = $('hlVideo');
  const HL = { file: null, path: null, url: null, key: null, windows: [], points: [], busy: false, cancel: false, curJob: null, edit: null };
  const fmtT = t => { t = Math.max(0, t); const m = Math.floor(t / 60), s = t - m * 60; return m + ':' + s.toFixed(1).padStart(4, '0'); };
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const safeName = s => String(s).replace(/\s+/g, '').replace(/[\\/:*?"<>|]/g, '');
  const newJobId = () => 'hl' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); // 連結ジョブの子は main 側が jobId-… を付ける

  // 区間の種類: 'short'（得点前N秒）/ 'full'（ラリー全体）/ 'match'（試合ごと＝全ラリーをつなぐ）
  const hlType = () => (document.querySelector('input[name=hlType]:checked') || {}).value || 'short';
  const rangeKey = () => hlType() === 'short' ? 'short' : 'full';
  const shortSec = () => Math.max(2, Math.min(20, +$('hlSec').value || 5));

  // 進捗は一覧の上と保存ボタンの横の2か所に出す（ポイントが多いと一覧が長く、上の進捗が見えない）
  function hlProg(msg, ratio) {
    $('hlProg').textContent = msg;
    $('hlProgWrap').style.display = msg ? 'block' : 'none';
    $('hlProg2').textContent = msg;
    $('hlProg2').style.display = msg ? 'inline' : 'none';
    if (ratio != null) $('hlBar').firstElementChild.style.width = (Math.max(0, Math.min(1, ratio)) * 100).toFixed(1) + '%';
    if (ratio != null) $('hlBar').classList.toggle('scan', ratio > 0 && ratio < 1); // 走査線は途中だけ
  }
  function setBusy(b) {
    for (const id of ['hlExportEach', 'hlExportJoined', 'hlPick', 'hlUseLast']) $(id).disabled = b;
    refreshUseLast();
  }
  // 「直近の録画で作る」ボタンと、畳んだ見出しのヒント。LAST_FILE の更新(index.html の sc-lastfile)・busy切替・パネル開閉のときだけ更新
  function refreshUseLast() {
    const panel = $('hlPanel');
    $('hlUseLast').style.display = (LAST_FILE && !HL.busy) ? 'inline-block' : 'none';
    if (LAST_FILE) $('hlUseLast').textContent = t('直近の録画で作る（{0}）', LAST_FILE.name);
    const hint = $('hlSumHint'); if (hint) hint.textContent = (LAST_FILE && !panel.open) ? t('直近の録画（{0}）で作れます', LAST_FILE.name) : '';
  }
  function hlLog(m) { const el = $('hlLog'); el.textContent += (el.textContent ? '\n' : '') + m; el.style.display = 'block'; el.scrollTop = 1e9; if (typeof log === 'function') log(t('[ハイライト] ') + m); }

  // 切り抜き区間（手修正があればそれを優先）
  function ranges(p) {
    const auto = H.clipRanges(p, { shortSec: shortSec() });
    return { full: (p.edit && p.edit.full) || auto.full, short: (p.edit && p.edit.short) || auto.short };
  }
  function hlJpeg(width) {
    const s = V.srcRect(hv);
    const c = document.createElement('canvas');
    c.width = width; c.height = Math.round(width * s.h / s.w);
    c.getContext('2d').drawImage(hv, s.x, s.y, s.w, s.h, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.8);
  }

  // 回線切れ等でレート画面が出ないまま終わった試合は、次の試合と同じ窓に入る（matchWindows は rating まで vs を読み飛ばす）。
  // 読み飛ばした vs のうちコート名が読めるもの（本物の VS 画面）で窓を分け、次の試合の自分のキャラ・対戦相手を正しい VS 画面から取る。
  // 戦績CSV側の pickVs と同じ判定（2026-11-02 ぴんやさん: 1試合目の相手マリオが2試合目に付いた）
  async function splitAtLaterVs(wins) {
    const seek = V.makeSeeker(hv), out = [];
    for (const w of wins) {
      let cur = w;
      for (const cand of w.vsLater || []) {
        if (!(await vsCourtReadable(hv, seek, cand))) continue;
        hlLog(t('{0}秒のVS画面の試合はレート画面が出ないまま終わっています（回線切れ等）。{1}秒のVS画面を次の試合の始まりとして使います', cur.vs.t0.toFixed(0), cand.t0.toFixed(0)));
        const next = { ...cur, vs: cand, t0: cand.t1 + 0.5 };
        cur.t1 = cand.t0; delete cur.rating;
        if (cur.winner && cur.winner.t0 >= cand.t0) delete cur.winner;
        if (next.winner && next.winner.t0 < cand.t1) delete next.winner;
        out.push(cur); cur = next;
      }
      out.push(cur);
    }
    return out;
  }

  // ---- 自分のキャラ（試合窓の VS 画面から・戦績CSV解析と同じ照合）----
  function hlCropCanvas(r, outW) {
    const s = V.srcRect(hv), kx = s.w / 1920, ky = s.h / 1080;
    const c = document.createElement('canvas');
    c.width = outW; c.height = Math.round(outW * r.h / r.w);
    c.getContext('2d').drawImage(hv, s.x + r.x * kx, s.y + r.y * ky, r.w * kx, r.h * ky, 0, 0, c.width, c.height);
    return c;
  }
  // 自分のキャラ画像（VS画面の自分側カードの切り抜き）。名前は照合しない（バッジは画像だけ・ユーザー指定 2026-09-02）。
  // ダブルスは左列2行のどちらが自分かを、シングルスのVS画面から自動学習した自分の名前で判定（index.html の myRowFromSigs）。
  // 判定できなければ上の行を仮に選び、ヘッダで選び直してもらう
  async function detectMyChar(w) {
    w.my = { icon: null, icons: null, isDoubles: false, row: 1, sure: true, show: true };
    w.vsCard = null; w.who = null;
    if (!w.vs) return;
    const R = V.REGIONS, seek = V.makeSeeker(hv);
    await seek((w.vs.t0 + w.vs.t1) / 2);
    w.my.isDoubles = V.detectDoublesVs(hv); // 戦績CSV解析と同じ判定（vision.js）
    if (!w.my.isDoubles) {
      // R.myicon(700,898,90x88) は認識用で、下側約30%がカードの外(コートや黄色いライン)。
      // バッジは自分側カードの内側(実測 y888〜958・x690〜808)だけを使い、顔が中央に来るようにする(ユーザー指摘 2026-09-05)
      w.my.icon = hlCropCanvas({ x: 698, y: 890, w: 96, h: 66 }, 120).toDataURL('image/png');
    } else {
      // ダブルスのアイコン枠(118x64)の中でキャラの顔は左寄り〜中央にある（2026-09-21 実測 6試合: パタパタ x28〜77・
      // キャサリン 0〜55・クリボー 15〜100・マリオ 20〜90・ノコノコ 10〜95。右端 ~20px はラケットや羽だけ）。
      // 旧実装は「右寄り」と決め打ちして右端の正方形(x50〜118)を切っていたため、パタパタの顔が半分・キャサリンは顔が消えていた
      // （ユーザー指摘 2026-09-21）。左端 ~12px はランク表示(S+/S-)が食い込むので外し、x12〜112 の 100x64 を使う
      const face = r => ({ x: r.x + 12, y: r.y, w: 100, h: r.h });
      w.my.icons = [hlCropCanvas(face(R.dIconL1), 120).toDataURL('image/png'), hlCropCanvas(face(R.dIconL2), 120).toDataURL('image/png')];
      w.my.sigs = [V.nameSig(V.cropRegion(hv, R.dNameL1)), V.nameSig(V.cropRegion(hv, R.dNameL2))]; // 選び直したとき学習に使う
      const mr = (typeof myRowFromSigs === 'function') ? myRowFromSigs(w.my.sigs[0], w.my.sigs[1]) : null;
      w.my.row = mr ? mr.row : 1; w.my.sure = !!mr;
      w.my.icon = w.my.icons[w.my.row - 1];
    }
    // 対戦相手（同じ VS 画面から）。一覧の試合ヘッダとファイル名で「この試合は誰とだったか」が分かるように（ユーザー要望 2026-09-21）
    try { readWho(w); } catch (e) { hlLog(t('[警告] 対戦相手を読めませんでした: {0}', e && e.message || e)); }
  }
  // VS カード（名前＋アイコン）の画像と、読めた名前・キャラ。動画には名前を入れない（バッジは自分のキャラだけ）ので、
  // ここで読んだ名前は一覧の表示とファイル名にだけ使う。
  // 名前の読み取りは戦績CSV解析と同じ2段（確定済みの名前画像との照合 nameFromSig → 文字辞書 ocrName・index.html）。
  // どちらも「読めなければ空」で、誤った名前を出すより空を選ぶ。キャラは辞書照合（0.8未満は不採用）
  function readWho(w) {
    const R = V.REGIONS, dbl = w.my.isDoubles;
    // VS画面のカード全体（シングルス: 名前 y895〜980・アイコン y898〜986 / ダブルス: 2行 y852〜990）を1枚で
    w.vsCard = hlCropCanvas({ x: 268, y: 845, w: 1384, h: 152 }, 720).toDataURL('image/jpeg', 0.85);
    const name = reg => {
      const band = V.nameBand(V.cropRegion(hv, reg)), sig = V.sigFromBand(band);
      const hit = (typeof nameFromSig === 'function' && nameFromSig(sig)) || (typeof ocrName === 'function' && ocrName(band));
      return hit && hit.name ? String(hit.name) : '';
    };
    const canon = n => (window.Characters && Characters.canon) ? Characters.canon(n) : n;
    const charS = reg => { const m = V.matchIconCard(V.iconVec(V.cropRegion(hv, reg), 16, 16), TPL.vsIcons || [], { w: 16, rows: 11 }); return m.name && m.score >= 0.8 ? canon(m.name) : ''; };
    const charD = reg => { const m = V.matchIconCardAround(hv, reg, 16, 12, TPL.dblIcons || [], { w: 16, rows: 12 }); return m && m.name && m.score >= 0.8 ? canon(m.name) : ''; };
    w.who = dbl
      ? { left: [{ name: name(R.dNameL1), char: charD(R.dIconL1) }, { name: name(R.dNameL2), char: charD(R.dIconL2) }],
          opp: [{ name: name(R.dNameR1), char: charD(R.dIconR1) }, { name: name(R.dNameR2), char: charD(R.dIconR2) }] }
      : { left: [], opp: [{ name: name(R.oppname), char: charS(R.oppicon) }] };
  }
  // 試合窓の相手/味方（表示・ファイル名用）。同じ録画の戦績CSV解析が済んでいれば、そこで確定した名前（手修正込み）を優先する。
  // 戻り値: { opp: [{name,char}], partner: {name,char}|null, label: 'ずしちゃん・あおもりだいちAED' }
  // label は読めた名前だけ（キャラ名で代用しない: 「vsクリボー」が人の名前に見える）。1人でも読めれば読めたぶんだけ入れる
  function whoOf(w) {
    if (!w || !w.who) return { opp: [], partner: null, label: '' };
    const opp = w.who.opp.map(o => ({ ...o }));
    const partner = w.who.left.length ? { ...w.who.left[2 - (w.my.row || 1)] } : null;
    const csv = (typeof matches !== 'undefined' && HL.file && w.vs) ? matches.find(m => m.video === HL.file.name && m._vsT0 != null && Math.abs(m._vsT0 - w.vs.t0) < 3) : null;
    if (csv) {
      const put = (o, nm, ch) => { if (nm) o.name = String(nm); if (ch && !o.char) o.char = String(ch); };
      if (opp[0]) put(opp[0], csv.oppName, csv.oppChar);
      if (opp[1]) put(opp[1], csv.opp2Name, csv.opp2Char);
      if (partner) put(partner, csv.partnerName, csv.partnerChar);
    }
    const label = opp.map(o => o.name).filter(Boolean).join('・');
    return { opp, partner, label };
  }
  // ファイル名に入れる相手（safeName 済み・空なら入れない）。「_vs相手1・相手2」
  function vsTag(w) {
    if (!$('hlOppName').checked) return '';
    const s = safeName(whoOf(w).label).slice(0, 40);
    return s ? `_vs${s}` : '';
  }
  const loadImg = src => new Promise(res => { const im = new Image(); im.onload = () => res(im); im.onerror = () => res(null); im.src = src; });
  // バッジ（透過PNG）: 「自分：」＋キャラ画像。outH（出力の高さ）に合わせた大きさで描く
  async function makeBadge(my, outH) {
    if (!my || !my.icon) return null;
    const im = await loadImg(my.icon); if (!im) return null;
    const k = outH / 1080, h = Math.round(84 * k), pad = Math.round(16 * k), iconH = Math.round(66 * k);
    const iconW = Math.round(iconH * im.width / im.height);
    const c = document.createElement('canvas'); let ctx = c.getContext('2d');
    const font = `bold ${Math.round(34 * k)}px "Yu Gothic UI","Meiryo","Segoe UI",sans-serif`;
    ctx.font = font;
    const label = t('自分：');
    const tw = ctx.measureText(label).width;
    c.width = Math.round(pad * 2 + tw + iconW); c.height = h;
    ctx = c.getContext('2d'); ctx.font = font; ctx.textBaseline = 'middle';
    const rr = (x, y, w, hh, r) => { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + hh, r); ctx.arcTo(x + w, y + hh, x, y + hh, r); ctx.arcTo(x, y + hh, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); };
    rr(1, 1, c.width - 2, h - 2, Math.round(h / 2)); ctx.fillStyle = 'rgba(0,0,0,.62)'; ctx.fill();
    ctx.lineWidth = Math.max(1, 2 * k); ctx.strokeStyle = 'rgba(255,255,255,.4)'; ctx.stroke();
    ctx.lineWidth = Math.max(2, 5 * k); ctx.strokeStyle = 'rgba(0,0,0,.85)'; ctx.lineJoin = 'round';
    ctx.strokeText(label, pad, h / 2 + 1); ctx.fillStyle = '#fff'; ctx.fillText(label, pad, h / 2 + 1);
    const x = pad + tw;
    ctx.save(); rr(x, (h - iconH) / 2, iconW, iconH, Math.round(10 * k)); ctx.clip(); ctx.drawImage(im, x, (h - iconH) / 2, iconW, iconH); ctx.restore();
    ctx.lineWidth = Math.max(1, 2 * k); ctx.strokeStyle = 'rgba(255,255,255,.7)'; rr(x, (h - iconH) / 2, iconW, iconH, Math.round(10 * k)); ctx.stroke();
    return c.toDataURL('image/png');
  }

  // ---- 読み込み → 試合窓 → ポイント検出 ----
  async function hlLoad(file) {
    if (HL.busy) return;
    if (typeof processing !== 'undefined' && processing) { hlProg(t('戦績CSVの解析が終わってからハイライトを作ってください'), null); return; }
    HL.busy = true; HL.cancel = false; setBusy(true);
    $('hlCancel').style.display = 'inline-block';
    const t0 = performance.now();
    try {
      HL.file = file; HL.key = sceneKey(file); // index.html と同じキー生成
      HL.path = window.api.pathForFile ? window.api.pathForFile(file) : null;
      if (HL.url) { try { URL.revokeObjectURL(HL.url); } catch {} }
      HL.url = URL.createObjectURL(file);
      hv.muted = true; hv.src = HL.url;
      await new Promise((res, rej) => {
        hv.addEventListener('loadedmetadata', res, { once: true });
        hv.addEventListener('error', () => rej(new Error(t('動画を読み込めませんでした'))), { once: true });
      });
      $('hlBody').style.display = 'block';
      $('hlPanel').open = true; // 畳んだ見出しへのドロップで読み込んだときも中身が見えるように
      $('hlFileName').textContent = file.name;
      $('hlList').innerHTML = ''; $('hlSummary').textContent = ''; $('hlExportBox').style.display = 'none'; $('hlFilterRow').style.display = 'none';
      $('hlLog').textContent = ''; $('hlLog').style.display = 'none';
      HL.points = []; HL.windows = [];
      if (!TPL) await loadTemplates();
      await userDataReady;
      if (!HL.path) hlLog(t('[警告] 動画のファイルパスを取得できないため、書き出しはできません（区間の確認のみ）'));

      let events = SCENE_CACHE.get(HL.key);
      if (!events) {
        events = await V.scan(hv, { albumTpl: TPL.albumBar || [], onProgress: (tt, dur) => hlProg(t('試合の位置を探しています… {0}/{1}秒', tt.toFixed(0), dur.toFixed(0)), tt / dur * 0.3) });
        await gateRatings(hv, events, () => {});
        SCENE_CACHE.set(HL.key, events);
      } else hlLog(t('試合の位置は戦績CSVの解析結果を再利用しました'));
      if (HL.cancel) return;
      const wins = await splitAtLaterVs(H.matchWindows(events, hv.duration));
      HL.windows = wins;
      if (wins[0].fallback) hlLog(t('VS画面を検出できなかったため、動画全体から得点シーンを探します（時間がかかります。配信レイアウトの録画は「ゲーム画面の位置」を先に指定してください）'));
      const totalSpan = wins.reduce((a, w) => a + Math.max(0, w.t1 - w.t0), 0) || 1;
      let done = 0;
      for (let wi = 0; wi < wins.length; wi++) {
        const w = wins[wi];
        const { points } = await H.scanWindow(hv, w, { onProgress: tt =>
          hlProg(t('得点シーンを探しています… 試合 {0}/{1}（{2}）', wi + 1, wins.length, fmtT(tt)), 0.3 + 0.6 * (done + (tt - w.t0)) / totalSpan) });
        done += Math.max(0, w.t1 - w.t0);
        for (const p of points) { p.win = wi; HL.points.push(p); }
        if (HL.cancel) break;
      }
      // 試合番号（窓 × 得点リセットで分かれたゲーム）と、試合内の通し番号・サムネ
      let mno = 0, lastKey = null, k = 0;
      HL.points.forEach((p, idx) => {
        const key = p.win + ':' + p.game;
        if (key !== lastKey) { mno++; lastKey = key; k = 0; }
        p.match = mno; p.k = ++k; p.idx = idx; p.edit = null;
      });
      const seek = V.makeSeeker(hv);
      for (let i = 0; i < HL.points.length; i++) {
        const p = HL.points[i];
        hlProg(t('サムネイルを作成中… {0}/{1}', i + 1, HL.points.length), 0.9 + 0.1 * (i + 1) / HL.points.length);
        await seek(Math.max(p.hudOn, p.hudOff - 0.7));
        p.thumb = hlJpeg(320);
      }
      hlProg(t('自分のキャラを確認中…'), 0.99);
      for (const w of wins) { try { await detectMyChar(w); } catch (e) { w.my = { icon: null }; } }
      applyIncludeFilter();
      hlRender();
      hlProg('', null);
      const me = HL.points.filter(p => p.winner === 'me').length;
      hlLog(t('{0}試合・{1}ポイントを検出（自分の得点 {2}・相手の得点 {3}）… {4}秒', mno, HL.points.length, me, HL.points.length - me, ((performance.now() - t0) / 1000).toFixed(0)));
      if (!HL.points.length) hlLog(t('[警告] 得点シーンが見つかりませんでした。ゲーム画面が画面いっぱいに映っているか（配信レイアウトなら「ゲーム画面の位置」）を確認してください'));
      $('hlFilterRow').style.display = HL.points.length ? 'flex' : 'none';
      $('hlExportBox').style.display = HL.points.length ? 'block' : 'none';
    } catch (e) {
      hlProg('', null);
      hlLog('ERROR: ' + (e && e.stack || e));
    } finally {
      HL.busy = false; setBusy(false); $('hlCancel').style.display = 'none';
    }
  }

  function applyIncludeFilter() {
    const onlyMe = $('hlOnlyMe').checked;
    for (const p of HL.points) p.include = onlyMe ? p.winner === 'me' : true;
  }

  // 得点の表示: 「得点後のスコア」だけを出し、動いた側の数字を太く色付き（自分=緑/相手=橙）。
  // 旧スコア→新スコアの併記はぱっと見で混乱する（ユーザー指摘 2026-09-02）ので title 属性に退避
  function scoreHtml(p) {
    const cls = p.winner === 'me' ? 'hlme' : 'hlopp';
    const m = /^(\d+) - (\d+)$/.exec(p.scoreAfter || '');
    let body;
    if (m) body = p.winner === 'me' ? `<b class="${cls} hlbig">${m[1]}</b> - ${m[2]}` : `${m[1]} - <b class="${cls} hlbig">${m[2]}</b>`;
    else if (p.final) body = `<b class="${cls} hlbig">${t(p.winner === 'me' ? '勝ち' : '負け')}</b>${t('（マッチ決定）')}`;
    else body = `<b class="${cls} hlbig">${esc(p.scoreAfter)}</b>`;
    return `<span class="hlscore" title="${esc(t(p.scoreBefore))} → ${esc(t(p.scoreAfter))}">${body}</span>`;
  }
  const winnerHtml = p => `<span class="${p.winner === 'me' ? 'hlme' : 'hlopp'}">${t(p.winner === 'me' ? '自分の得点' : '相手の得点')}</span>`;

  // ---- 一覧 ----
  const TYPE_LABEL = { short: '得点前', full: 'ラリー全体', match: '試合ごと' }; // 表示時に t() を通す
  function hlRender() {
    const type = hlType();
    const groups = new Map();
    for (const p of HL.points) { if (!groups.has(p.match)) groups.set(p.match, []); groups.get(p.match).push(p); }
    const sel = HL.points.filter(p => p.include).length;
    $('hlSummary').textContent = HL.points.length ? t('{0}試合・{1}ポイント（選択中 {2}）', groups.size, HL.points.length, sel) : '';
    $('hlList').innerHTML = [...groups].map(([m, arr]) => {
      const n = arr.filter(p => p.include).length;
      const secs = arr.filter(p => p.include).reduce((a, p) => { const r = ranges(p)[rangeKey()]; return a + (r.e - r.s); }, 0);
      return `
      <div class="hlm">
        <div class="hlmh"><b>${t('試合 {0}', m)}</b><span class="sub">${t('{0} 〜 {1} ・ {2}ポイント', fmtT(arr[0].hudOn), fmtT(arr[arr.length - 1].hudOff), arr.length)}${type === 'match' ? t('（この試合のクリップ: {0}ラリー・約{1}秒）', n, secs.toFixed(0)) : ''}</span>
          ${myCharHtml(arr[0])}
          <button data-act="mall" data-m="${m}">${t('この試合を全部選ぶ')}</button><button data-act="mnone" data-m="${m}">${t('選択解除')}</button></div>
        ${whoHtml(arr[0])}
        <div class="hlrows">${arr.map(row).join('')}</div>
      </div>`; }).join('');
    // 保存形式の文言（区間の種類で変わる）
    if (type === 'match') {
      $('hlExportEach').textContent = t('試合ごとに保存（1試合1本）');
      $('hlExportJoined').textContent = t('全試合を1本に繋げて保存');
      $('hlPerMatchWrap').style.display = 'none';
      $('hlNameHint').textContent = t('チェックしたラリーをつなぎ、ポイント間のスコアバナーは抜きます。ファイル名: 録画名_試合n_vs相手名.mp4 ／ 録画名_全試合.mp4（相手名は読めたときだけ・ファイル名にだけ入り、動画には入りません）');
    } else {
      $('hlExportEach').textContent = t('区間ごとに保存（1本ずつ）');
      $('hlExportJoined').textContent = t('1本に繋げて保存');
      $('hlPerMatchWrap').style.display = '';
      $('hlNameHint').textContent = t('ファイル名: 録画名_試合n_vs相手名_Pk_スコア_自分/相手.mp4 ／ 繋げたもの: 録画名_試合n_vs相手名_ダイジェスト.mp4（試合ごと）または 録画名_ダイジェスト.mp4（相手名は読めたときだけ・ファイル名にだけ入り、動画には入りません）。つなぎ目あり＝重ねるぶん各区間が少し短くなり、再エンコードで時間がかかります');
    }
  }
  function myCharHtml(p) {
    const w = HL.windows[p.win]; const my = w && w.my;
    if (!my || !(my.icon || my.icons)) return `<span class="hlmy">${t('自分のキャラ: ')}<span class="hlwarn">${t('VS画面が見つからず未取得')}</span></span>`;
    let body;
    if (my.isDoubles && my.icons) {
      body = my.icons.map((ic, i) => `<label title="${t('自分はこちら')}"><input type="radio" name="hlrow${p.win}" data-act="myrow" data-w="${p.win}" value="${i + 1}"${my.row === i + 1 ? ' checked' : ''}><img src="${ic}"></label>`).join('')
           + (my.sure ? '' : `<span class="hlwarn">${t('ダブルス: 自分の行を判定できず。自分のキャラを選んでください')}</span>`);
    } else body = `<img src="${my.icon}">`;
    return `<span class="hlmy">${t('自分のキャラ: ')}${body}<label><input type="checkbox" data-act="myshow" data-w="${p.win}"${my.show !== false ? ' checked' : ''}>${t('表示')}</label></span>`;
  }
  // 対戦相手の行: VS画面のカード画像（名前＋アイコン・読み取りに依存しない）＋読めた名前。
  // 「この試合は誰とだったか」を一覧でぱっと見分かるように（ユーザー要望 2026-09-21）。動画には入れない
  function whoHtml(p) {
    const w = HL.windows[p.win]; if (!w || !w.vsCard) return '';
    const who = whoOf(w);
    // 名前が読めた人は太字、読めなかった人はキャラ名（読めなければ「?」）。名前とキャラ名を混同しないよう見た目を分ける
    const one = o => o.name ? `<b>${esc(o.name)}</b>` : `<span title="${t('名前は未読み取り（戦績CSVで確定した名前は次回から読めます）')}">${esc(o.char ? I18N.disp('char', String(o.char).split(':')[0]) : '?')}<small>${t('(キャラ)')}</small></span>`;
    const opp = who.opp.length ? `${t('相手: ')}${who.opp.map(one).join(' ・ ')}` : '';
    const pt = who.partner ? `${t('　味方: ')}${one(who.partner)}` : '';
    return `<div class="hlwho"><img src="${w.vsCard}" title="${t('VS画面（この試合の対戦相手）')}"><span class="sub">${opp}${pt}</span></div>`;
  }
  function row(p) {
    const type = hlType();
    const r = ranges(p)[rangeKey()];
    const edited = (p.edit && p.edit[rangeKey()]) ? ` <span class="hledited">${t('手修正')}</span>` : '';
    return `<div class="hlp${p.include ? ' on' : ''}" data-i="${p.idx}">
      <label class="hlchk"><input type="checkbox" data-act="inc" ${p.include ? 'checked' : ''}></label>
      <img src="${p.thumb || ''}" data-act="edit" title="${t('クリックで区間を調整')}">
      <div class="hlpinfo">
        <div><b>P${p.k}</b> ${winnerHtml(p)} <span class="sub">→</span> ${scoreHtml(p)}</div>
        <div class="sub">${t('ラリー {0}秒（{1} 〜 {2}）', (p.hudOff - p.hudOn).toFixed(1), fmtT(p.hudOn), fmtT(p.hudOff))}</div>
        <div class="sub">${t('{0}: {1} 〜 {2}（{3}秒）{4}', t(type === 'match' ? 'このラリー' : TYPE_LABEL[type]), fmtT(r.s), fmtT(r.e), (r.e - r.s).toFixed(1), edited)}</div>
      </div>
      <button data-act="edit">${t('区間を調整')}</button>
    </div>`;
  }
  $('hlList').addEventListener('change', e => {
    const el = e.target.closest('[data-act=myrow],[data-act=myshow]'); if (!el) return;
    const w = HL.windows[+el.dataset.w]; if (!w || !w.my) return;
    if (el.dataset.act === 'myrow') {
      w.my.row = +el.value; w.my.sure = true; w.my.icon = w.my.icons ? w.my.icons[w.my.row - 1] : w.my.icon;
      if (w.my.sigs && typeof learnMySig === 'function') learnMySig(w.my.sigs[w.my.row - 1]); // 選んだ行の名前を自分として学習（戦績解析と共有）
    }
    else w.my.show = el.checked;
    hlRender();
  });
  $('hlList').addEventListener('click', e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const act = b.dataset.act;
    if (act === 'myrow' || act === 'myshow') return;
    if (act === 'mall' || act === 'mnone') {
      for (const p of HL.points) if (p.match === +b.dataset.m) p.include = act === 'mall';
      hlRender(); return;
    }
    const rowEl = e.target.closest('.hlp'); if (!rowEl) return;
    const p = HL.points[+rowEl.dataset.i];
    if (act === 'inc') { p.include = b.checked; rowEl.classList.toggle('on', p.include); const sel = HL.points.filter(q => q.include).length; $('hlSummary').textContent = $('hlSummary').textContent.replace(new RegExp(t('選択中 {0}', '\\d+')), t('選択中 {0}', sel)); return; }
    if (act === 'edit') hlOpenEditor(p, rangeKey());
  });
  $('hlOnlyMe').addEventListener('change', () => { applyIncludeFilter(); hlRender(); });
  $('hlSec').addEventListener('change', () => hlRender());
  for (const r of document.querySelectorAll('input[name=hlType]')) {
    r.addEventListener('change', () => {
      // 試合ごと＝両者のラリーをつなぐので、切り替え時は全ポイント選択に寄せる
      if (hlType() === 'match' && $('hlOnlyMe').checked) { $('hlOnlyMe').checked = false; applyIncludeFilter(); }
      hlRender();
    });
  }

  // ---- 区間の調整（モーダル）----
  const tl = $('hlTl');
  const E = () => HL.edit;
  const xOf = t => ((t - E().T0) / (E().T1 - E().T0) * 100).toFixed(2) + '%';
  const tOfX = x => E().T0 + Math.max(0, Math.min(1, x / tl.clientWidth)) * (E().T1 - E().T0);

  function hlLayoutCrop() {
    const stage = $('hlStage');
    const W = stage.clientWidth || 860;
    const gr = V.getSourceRect() || { rx: 0, ry: 0, rw: 1, rh: 1 };
    const vw = hv.videoWidth || 1920, vh = hv.videoHeight || 1080;
    const dw = W / gr.rw, dh = dw * vh / vw;
    stage.style.height = Math.round(dh * gr.rh) + 'px';
    hv.style.width = Math.round(dw) + 'px'; hv.style.height = Math.round(dh) + 'px';
    hv.style.left = (-gr.rx * dw).toFixed(0) + 'px'; hv.style.top = (-gr.ry * dh).toFixed(0) + 'px';
  }
  function hlOpenEditor(p, which) {
    const r = ranges(p);
    HL.edit = {
      p, which,
      full: { ...r.full }, short: { ...r.short },
      T0: Math.max(0, p.hudOn - 3), T1: Math.min(Number.isFinite(hv.duration) ? hv.duration : Infinity, (p.gapEnd ?? p.hudOff + 3) + 0.5),
    };
    const vsLabel = whoOf(HL.windows[p.win]).label;
    $('hlEdTitle').innerHTML = `<span class="hledt">${t('試合 {0}・P{1}', p.match, p.k)}</span> ${winnerHtml(p)} <span class="sub">→</span> ${scoreHtml(p)}${vsLabel ? ` <span class="sub gap">vs ${esc(vsLabel)}</span>` : ''} <span class="sub gap">${p.idx + 1} / ${HL.points.length}</span>`;
    $('hlEdPrev').disabled = p.idx <= 0; $('hlEdNext').disabled = p.idx >= HL.points.length - 1;
    $('hlEdInc').checked = !!p.include;
    $('hlmodal').style.display = 'flex';
    hv.muted = false; hv.volume = 0.6;
    $('hlWhichShort').checked = which === 'short'; $('hlWhichFull').checked = which === 'full';
    hlLayoutCrop();
    tlStatic();
    tlUpdate();
    hlSeek(E()[which].s);
  }
  function hlCloseEditor(save) {
    hv.pause(); hv.muted = true;
    if (save && E()) {
      const p = E().p, auto = H.clipRanges(p, { shortSec: shortSec() });
      p.edit = p.edit || {};
      for (const w of ['short', 'full']) {
        const v = E()[w];
        const same = Math.abs(v.s - auto[w].s) < 0.02 && Math.abs(v.e - auto[w].e) < 0.02;
        if (same) delete p.edit[w]; else p.edit[w] = { s: +v.s.toFixed(3), e: +v.e.toFixed(3) };
      }
      if (!Object.keys(p.edit).length) p.edit = null;
    }
    hlRender();   // 「この区間を保存する」の変更も一覧へ反映
    HL.edit = null;
    $('hlmodal').style.display = 'none';
  }
  function tlStatic() {
    const p = E().p;
    $('hlTlOn').style.left = xOf(p.hudOn); $('hlTlOn').style.width = ((p.hudOff - p.hudOn) / (E().T1 - E().T0) * 100).toFixed(2) + '%';
    const lim = H.nameLimit(p);
    $('hlTlDanger').style.left = xOf(lim); $('hlTlDanger').style.width = (Math.max(0, E().T1 - lim) / (E().T1 - E().T0) * 100).toFixed(2) + '%';
    // イントロ直後はVS画面の残像（名前入り）が復帰後も残るので、そこも赤にする
    const intro = $('hlTlIntro');
    if (p.fresh) { intro.style.display = 'block'; intro.style.left = xOf(p.hudOn); intro.style.width = (Math.min(H.INTRO_LEAD, p.hudOff - p.hudOn) / (E().T1 - E().T0) * 100).toFixed(2) + '%'; }
    else intro.style.display = 'none';
    $('hlTlT0').textContent = fmtT(E().T0); $('hlTlT1').textContent = fmtT(E().T1);
  }
  function cur() { return E()[E().which]; }
  function tlUpdate() {
    const c = cur();
    $('hlTlSel').style.left = xOf(c.s); $('hlTlSel').style.width = ((c.e - c.s) / (E().T1 - E().T0) * 100).toFixed(2) + '%';
    $('hlHS').style.left = xOf(c.s); $('hlHE').style.left = xOf(c.e);
    $('hlS').value = c.s.toFixed(2); $('hlE').value = c.e.toFixed(2);
    $('hlLen').textContent = t('{0}秒', (c.e - c.s).toFixed(1));
    const p = E().p;
    const late = c.e > H.nameLimit(p);
    const early = p.fresh && c.s < p.hudOn + H.INTRO_LEAD - 0.05;
    $('hlEdWarn').style.display = (late || early) ? 'block' : 'none';
    $('hlEdWarn').textContent = late
      ? t('[警告] 終了が赤い区間に入っています。{0}にプレイヤー名が映ります。「名前が映る区間を自動で除外」がONなら書き出し時に手前へ詰めます', t(p.final ? '勝敗画面' : 'ポイント間のスコアバナー'))
      : (early ? t('[警告] 開始が試合開始直後の赤い区間に入っています。VS画面の残像にプレイヤー名がうっすら映ることがあります') : '');
  }
  function setRange(s, e) {
    const c = cur();
    s = Math.max(E().T0, Math.min(E().T1, s)); e = Math.max(E().T0, Math.min(E().T1, e));
    if (e - s < 0.3) { if (c.s !== s) e = s + 0.3; else s = e - 0.3; }
    c.s = +s.toFixed(3); c.e = +e.toFixed(3);
    tlUpdate();
  }
  function hlSeek(t) {
    hv.pause();
    hv.currentTime = Math.max(0, Math.min((Number.isFinite(hv.duration) ? hv.duration : 1e9) - 0.05, t));
  }
  function updatePlayhead() {
    if (!E()) return;
    $('hlPlayhead').style.left = xOf(hv.currentTime);
    $('hlCur').textContent = fmtT(hv.currentTime);
    if (HL.rangePlay && hv.currentTime >= cur().e - 0.02) { hv.pause(); HL.rangePlay = false; }
    if (!hv.paused) requestAnimationFrame(updatePlayhead);
  }
  hv.addEventListener('timeupdate', updatePlayhead);
  hv.addEventListener('seeked', updatePlayhead);
  hv.addEventListener('play', () => requestAnimationFrame(updatePlayhead));

  let drag = null;
  tl.addEventListener('pointerdown', e => {
    const h = e.target.closest('.hlh');
    const rect = tl.getBoundingClientRect();
    if (h) { drag = h.id === 'hlHS' ? 's' : 'e'; tl.setPointerCapture(e.pointerId); }
    else hlSeek(tOfX(e.clientX - rect.left));
    e.preventDefault();
  });
  tl.addEventListener('pointermove', e => {
    if (!drag) return;
    const rect = tl.getBoundingClientRect();
    const t = tOfX(e.clientX - rect.left);
    if (drag === 's') setRange(t, cur().e); else setRange(cur().s, t);
    hlSeek(t);
  });
  const endDrag = () => { drag = null; };
  tl.addEventListener('pointerup', endDrag); tl.addEventListener('pointercancel', endDrag);

  $('hlWhichShort').addEventListener('change', () => { E().which = 'short'; tlUpdate(); hlSeek(cur().s); });
  $('hlWhichFull').addEventListener('change', () => { E().which = 'full'; tlUpdate(); hlSeek(cur().s); });
  $('hlS').addEventListener('change', () => setRange(+$('hlS').value, cur().e));
  $('hlE').addEventListener('change', () => setRange(cur().s, +$('hlE').value));
  for (const [id, d] of [['hlM1', -1], ['hlM01', -0.1], ['hlP01', 0.1], ['hlP1', 1]]) {
    $(id).addEventListener('click', () => hlSeek(hv.currentTime + d));
  }
  $('hlPlayRange').addEventListener('click', () => {
    if (!hv.paused) { hv.pause(); HL.rangePlay = false; return; }
    HL.rangePlay = true; hv.currentTime = cur().s; hv.play();
  });
  $('hlSetS').addEventListener('click', () => setRange(hv.currentTime, cur().e));
  $('hlSetE').addEventListener('click', () => setRange(cur().s, hv.currentTime));
  $('hlAuto').addEventListener('click', () => {
    const auto = H.clipRanges(E().p, { shortSec: shortSec() });
    E().short = { ...auto.short }; E().full = { ...auto.full }; tlUpdate(); hlSeek(cur().s);
  });
  $('hlEdOk').addEventListener('click', () => hlCloseEditor(true));
  // 前後のポイントへ（いまの区間は決定扱いで保存してから移る）
  function hlEdStep(d) {
    if (!E()) return;
    const next = HL.points[E().p.idx + d];
    if (!next) return;
    const which = E().which;
    hlCloseEditor(true);
    hlOpenEditor(next, which);
  }
  $('hlEdPrev').addEventListener('click', () => hlEdStep(-1));
  $('hlEdNext').addEventListener('click', () => hlEdStep(1));
  $('hlEdInc').addEventListener('change', () => { if (E()) { E().p.include = $('hlEdInc').checked; } });
  $('hlEdCancel').addEventListener('click', () => hlCloseEditor(false));
  document.addEventListener('keydown', e => {
    if (!E() || $('hlmodal').style.display === 'none') return;
    if (e.target.tagName === 'INPUT') return;
    if (e.key === 'Escape') hlCloseEditor(false);
    else if (e.key === 'PageUp') { e.preventDefault(); hlEdStep(-1); }
    else if (e.key === 'PageDown') { e.preventDefault(); hlEdStep(1); }
    else if (e.key === ' ') { e.preventDefault(); $('hlPlayRange').click(); }
    else if (e.key === 'ArrowLeft') hlSeek(hv.currentTime - (e.shiftKey ? 1 : 0.1));
    else if (e.key === 'ArrowRight') hlSeek(hv.currentTime + (e.shiftKey ? 1 : 0.1));
  });
  window.addEventListener('resize', () => { if (E()) hlLayoutCrop(); });

  // ---- 書き出し ----
  function cropParam() {
    if (!V.getSourceRect()) return null;
    const s = V.srcRect(hv);
    return { x: s.x & ~1, y: s.y & ~1, w: Math.max(2, s.w & ~1), h: Math.max(2, s.h & ~1) };
  }
  async function ensureOutDir() {
    if (HL.outDir) return HL.outDir;
    const d = await window.api.hlPickDir(SETTINGS.hlOutDir || null);
    if (!d) return null;
    HL.outDir = d; SETTINGS.hlOutDir = d; window.api.saveUserData('settings', SETTINGS);
    $('hlOutDir').textContent = d;
    return d;
  }
  $('hlOutPick').addEventListener('click', async () => {
    const d = await window.api.hlPickDir(HL.outDir || SETTINGS.hlOutDir || null);
    if (d) { HL.outDir = d; SETTINGS.hlOutDir = d; window.api.saveUserData('settings', SETTINGS); $('hlOutDir').textContent = d; }
  });
  $('hlOpenDir').addEventListener('click', () => { if (HL.outDir) window.api.hlOpenPath(HL.outDir); });
  $('hlCancel').addEventListener('click', () => { HL.cancel = true; if (HL.curJob) window.api.hlCancel(HL.curJob); hlProg(t('中止しています…'), null); });
  if (window.api.onHlProgress) {
    window.api.onHlProgress(info => {
      if (!HL.busy || info.jobId !== HL.curJob || !HL.jobTotal) return;
      const r = Math.min(1, info.t / (info.duration || 1));
      const label = HL.joining ? t('繋げています… {0}{1}', HL.joining, info.note ? t('（{0}本）', info.note) : t('（{0}%）', (r * 100).toFixed(0))) : t('書き出し中… {0}/{1}（{2}%）', HL.jobDone + 1, HL.jobTotal, (r * 100).toFixed(0));
      hlProg(label, (HL.jobDone + r) / HL.jobTotal);
    });
  }
  // つなぎ目の設定（記憶する）
  function transitionOpt() {
    const type = $('hlTrans').value, duration = Math.max(0.2, Math.min(2, +$('hlTransSec').value || 0.3));
    return type === 'none' ? null : { type, duration };
  }
  for (const id of ['hlTrans', 'hlTransSec', 'hlBadge', 'hlBadgeMode', 'hlOppName']) $(id).addEventListener('change', () => {
    SETTINGS.hlTrans = { type: $('hlTrans').value, duration: +$('hlTransSec').value || 0.3 };
    SETTINGS.hlBadge = { on: $('hlBadge').checked, mode: $('hlBadgeMode').value };
    SETTINGS.hlOppName = $('hlOppName').checked;
    window.api.saveUserData('settings', SETTINGS);
  });

  // fmt: 'each'（区間ごとに1本ずつ）/ 'joined'（1本に繋げる）。区間の種類が 'match' のときは「区間＝試合」
  async function hlExport(fmt) {
    if (HL.busy) return;
    if (!HL.path) { hlLog(t('[警告] 動画のファイルパスが取得できないため書き出せません')); return; }
    if (!(await window.api.hlFfmpegAvailable())) { hlLog(t('[警告] 同梱の ffmpeg が見つかりません。アプリを再インストールしてください')); return; }
    const sel = HL.points.filter(p => p.include);
    if (!sel.length) { hlLog(t('区間が1つも選ばれていません')); return; }
    if (!(await ensureOutDir())) return;
    HL.busy = true; HL.cancel = false; HL.jobDone = 0; HL.jobTotal = 0; setBusy(true);
    $('hlCancel').style.display = 'inline-block';
    hlProg(t('区間を確認中… {0}/{1}', 0, sel.length), 0);
    const type = hlType(), key = rangeKey();
    const guard = $('hlGuard').checked, maxH = $('hlScale').checked ? 1080 : null;
    const perMatch = type === 'match' ? (fmt === 'each') : $('hlPerMatch').checked;
    const crop = cropParam();
    const base = HL.file.name.replace(/\.[^.]+$/, '');
    // 自分のキャラのバッジ（試合窓ごとに1枚・出力の高さに合わせて描く）
    const badgeOn = $('hlBadge').checked, badgeMode = $('hlBadgeMode').value;
    const badgeSec = badgeMode === 'always' ? null : (+badgeMode || 3);
    const outH = Math.min(crop ? crop.h : hv.videoHeight, maxH || 1e9);
    const badges = new Map();
    if (badgeOn && window.api.hlSavePng) {
      for (let wi = 0; wi < HL.windows.length; wi++) {
        const my = HL.windows[wi].my;
        if (!my || !my.icon || my.show === false) continue;
        try {
          const png = await makeBadge(my, outH);
          const p = png ? await window.api.hlSavePng(`badge-${Date.now()}-${wi}`, png) : null;
          if (p) badges.set(wi, { path: p, seconds: badgeSec });
        } catch (e) { hlLog(t('[警告] キャラ表示の画像を作れませんでした: {0}', e && e.message || e)); }
      }
    }
    // 区間ごとにそのままファイルにするか（each かつ match 以外）、一時フォルダに切ってから繋げるか
    const direct = fmt === 'each' && type !== 'match';
    const tmp = direct ? null : await window.api.hlTempDir();
    const outputs = [];
    try {
      // 1) 区間確定（名前が映るフレームの除外）
      const cuts = [];
      for (let i = 0; i < sel.length; i++) {
        const p = sel[i];
        let { s, e } = ranges(p)[key];
        hlProg(t('区間を確認中… {0}/{1}', i + 1, sel.length), null);
        if (guard) {
          const g = await H.guardRange(hv, s, e, { interior: !!(p.edit && p.edit[key]) });
          if (g.changed) { hlLog(t('試合{0} P{1}: 名前が映るフレームを避けて {2}〜{3} → {4}〜{5} に詰めました', p.match, p.k, fmtT(s), fmtT(e), fmtT(g.s), fmtT(g.e))); s = g.s; e = g.e; }
        }
        if (e - s < 0.5) { hlLog(t('試合{0} P{1}: 区間が短すぎるため飛ばしました', p.match, p.k)); continue; }
        const name = `${base}${t('_試合{0}', p.match)}${vsTag(HL.windows[p.win])}_P${String(p.k).padStart(2, '0')}_${safeName(t(p.scoreAfter))}${t(p.winner === 'me' ? '_自分' : '_相手')}${type === 'full' ? t('_ラリー全体') : ''}.mp4`;
        cuts.push({ p, s, e, out: (tmp || HL.outDir) + '\\' + name });
        if (HL.cancel) break;
      }
      // 2) まとめ方
      const groups = [];   // {out, cuts}
      if (!direct) {
        if (perMatch) {
          const by = new Map();
          for (const c of cuts) { if (!by.has(c.p.match)) by.set(c.p.match, []); by.get(c.p.match).push(c); }
          for (const [m, arr] of by) groups.push({ out: `${HL.outDir}\\${base}${t('_試合{0}', m)}${vsTag(HL.windows[arr[0].p.win])}${type === 'match' ? '' : t('_ダイジェスト')}.mp4`, cuts: arr });
        } else {
          groups.push({ out: `${HL.outDir}\\${base}${t(type === 'match' ? '_全試合' : '_ダイジェスト')}.mp4`, cuts });
        }
      }
      // 3) 切り抜き（再エンコード・フレーム単位で正確）
      HL.jobTotal = cuts.length + groups.length;
      for (const c of cuts) {
        if (HL.cancel) break;
        HL.curJob = newJobId();
        hlProg(t('書き出し中… {0}/{1}', HL.jobDone + 1, HL.jobTotal), HL.jobDone / HL.jobTotal);
        const r = await window.api.hlCut({ jobId: HL.curJob, input: HL.path, start: c.s, duration: +(c.e - c.s).toFixed(3), out: c.out, crop, maxH, badge: badges.get(c.p.win) || null });
        HL.jobDone++;
        if (r.ok) { c.ok = true; if (direct) outputs.push(c.out); }
        else hlLog(t('[警告] 書き出しに失敗: {0}\n  {1}', c.out, r.error));
      }
      // 4) 連結（再エンコードなし）
      for (const g of groups) {
        if (HL.cancel) break;
        const files = g.cuts.filter(c => c.ok).map(c => c.out);
        if (!files.length) continue;
        HL.curJob = newJobId();
        HL.joining = g.out.split('\\').pop();
        hlProg(t('繋げています… {0}', HL.joining), HL.jobDone / HL.jobTotal);
        const r = await window.api.hlConcat({ jobId: HL.curJob, files, out: g.out, transition: transitionOpt() });
        HL.joining = null;
        HL.jobDone++;
        if (r.ok) outputs.push(g.out); else hlLog(t('[警告] 連結に失敗: {0}\n  {1}', g.out, r.error));
      }
      if (tmp) await window.api.hlRemove(cuts.filter(c => c.ok).map(c => c.out));
      hlProg('', null);
      if (HL.cancel) hlLog(t('書き出しを中止しました'));
      hlLog(outputs.length ? t('保存しました（{0}本）:\n  ', outputs.length) + outputs.join('\n  ') : t('保存されたファイルはありません'));
      if (outputs.length) $('hlOpenDir').style.display = 'inline-block';
    } catch (e) {
      hlProg('', null);
      hlLog('ERROR: ' + (e && e.stack || e));
    } finally {
      HL.busy = false; HL.curJob = null; setBusy(false); $('hlCancel').style.display = 'none';
    }
  }
  $('hlExportEach').addEventListener('click', () => hlExport('each'));
  $('hlExportJoined').addEventListener('click', () => hlExport('joined'));

  // ---- ファイル選択（ボタン / ドロップ / 直近の解析ファイル）----
  $('hlPick').addEventListener('click', () => $('hlFile').click());
  $('hlFile').addEventListener('change', e => { if (e.target.files[0]) hlLoad(e.target.files[0]); e.target.value = ''; });
  $('hlUseLast').addEventListener('click', () => { if (LAST_FILE) hlLoad(LAST_FILE); });
  const panel = $('hlPanel');
  panel.addEventListener('dragover', e => { e.preventDefault(); panel.classList.add('over'); });
  panel.addEventListener('dragleave', () => panel.classList.remove('over'));
  panel.addEventListener('drop', e => {
    e.preventDefault(); e.stopPropagation(); panel.classList.remove('over');
    const f = [...e.dataTransfer.files].find(x => /\.(mp4|mov|mkv|webm)$/i.test(x.name));
    if (f) hlLoad(f);
  });
  document.addEventListener('sc-lastfile', refreshUseLast);
  // 言語切替: ボタンのヒントと一覧を描き直す（進捗・ログの既出分はそのまま）
  I18N.onChange(() => { refreshUseLast(); if (HL.points.length) hlRender(); });
  panel.addEventListener('toggle', refreshUseLast);
  refreshUseLast();
  userDataReady.then(() => {
    if (SETTINGS.hlOutDir) { HL.outDir = SETTINGS.hlOutDir; $('hlOutDir').textContent = SETTINGS.hlOutDir; }
    if (SETTINGS.hlTrans) { $('hlTrans').value = SETTINGS.hlTrans.type || 'fade'; $('hlTransSec').value = SETTINGS.hlTrans.duration || 0.3; }
    if (SETTINGS.hlBadge) { $('hlBadge').checked = SETTINGS.hlBadge.on !== false; $('hlBadgeMode').value = SETTINGS.hlBadge.mode || '3'; }
    $('hlOppName').checked = SETTINGS.hlOppName !== false;
  });

  window.HL = HL;
  HL._render = hlRender; HL._open = hlOpenEditor; HL._badge = makeBadge; HL._who = whoOf; HL._vsTag = vsTag; // 表示確認用（ヘッドレスChromeでのスクショ）
})();
