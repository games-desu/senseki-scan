// SENSEKI SCAN — ラリー解析の保存形式（録画1本 = 1ファイル）と CSV 書き出し
// ブラウザ（手直し画面）と Node（tools/rally-to-store.js・rally-store-gt.js）の両方から使う。
//
// 保存形式 v1:
// { v:1, kind:'senseki-rally',
//   video:{ name, path, size, fps, w, h, duration, start },        // start = 録画の開始日時（ファイル名から。不明なら null）
//   engine:{ variant, at },  createdAt, updatedAt,
//   matches:[{ no, playedAt,                                        // playedAt = 'YYYY-MM-DD HH:MM:00'（SENSEKI FEVER の played_at と同じ形）
//     points:[{ idx, t0, t1, before, after, winner:'me'|'opp'|null, final, done,
//       det:[ 打 ],                                                 // 解析が出したままの打（「検出結果に戻す」とGT作りに使う。触らない）
//       shots:[ 打 ] }] }] }                                        // 手直し後の打（未確認なら det の写し）
// 打 = { t, side:'me'|'opp', cls, serve?, land?:[X,Z,inCourt], src?, p?, e?:1 }   t は録画の先頭からの秒。e = 手で直した印
//      p = 球種の判定の確からしさ（0〜1。tools/rally-model.js の仕上げが付ける。仕上げを通っていない打と、これより前の保存ファイルには無い）
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RallyStore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  // 球種。並びは手直し画面のボタンと数字キー（1〜9・0）の順。4つ目の true = レポートで0件でも出す球種
  // 5つ目 = 数字キーの代わりに使うキー（11個目以降は数字が足りないので、必ず末尾に足してキーを書く）
  // slide・dive・feverback はトレイルに色が付かない打球（判別は調整用GTのため）
  // late = 画面に LATE と出る打球（振り遅れ。ユーザー直伝 2026-11-11）。解析は出さない・手直しでだけ付く
  const CLS = [
    ['topspin', 'トップスピン', '#ef5b6e', true], ['slice', 'スライス', '#4ea3f5', true], ['flat', 'フラット', '#b088f5', true],
    ['lob', 'ロブ', '#f2c230', true], ['drop', 'ドロップ', '#e8ecea', true],
    ['fever', 'フィーバー', '#ff8f40', true], ['feverback', 'フィーバー返し', '#f0a0d0'],
    ['slide', 'スライドフットワーク', '#7fc8b4'], ['dive', 'とびつき', '#c9a27a'], ['unknown', '不明', '#56665e', true],
    ['late', 'LATE', '#8a94e8', false, 'L'],
  ];

  const r3 = x => Math.round(x * 1000) / 1000;
  const r1 = x => Math.round(x * 10) / 10;

  // 解析結果（rally-node の rally[] の1打）→ 保存形式の打
  function shotFromAnalysis(s) {
    const o = { t: r3(s.t), side: s.side, cls: s.cls || 'unknown' };
    if (s.serve) o.serve = true;
    if (s.land) o.land = [r1(s.land.X), r1(s.land.Z), s.land.inCourt ? 1 : 0];
    if (s.src) o.src = s.src;
    if (s.p != null) o.p = s.p;
    return o;
  }

  const pad = n => String(n).padStart(2, '0');
  const fmtDT = d => (!d || isNaN(d.getTime())) ? '' : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
  // OBS 形式のファイル名（2026-09-08 23-03-03.mp4）から録画の開始日時。index.html の parseStartTime の先頭と同じ規則
  function startFromName(name) {
    const m = /(?<!\d)(\d{4})-(\d{2})-(\d{2})[ _T](\d{2})[-:](\d{2})(?:[-:](\d{2}))?(?!\d)/.exec(name || '');
    if (!m) return null;
    const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
    return isNaN(d.getTime()) ? null : d;
  }

  // pts.json（rally.js のポイント境界）＋ ポイントごとの解析結果 → 保存形式
  //   ptsJson: { info:{w,h,duration}, points:[{game, winner, final, scoreBefore, scoreAfter, hudOn, hudOff}] }
  //   details: idx → { t0, t1, fps, variant, rally:[...] }（無いポイントは打0で載せる）
  function fromAnalysis(ptsJson, details, video) {
    const start = video.start ? new Date(video.start) : startFromName(video.name);
    const byGame = new Map();
    ptsJson.points.forEach((p, idx) => {
      const d = details[idx];
      const det = d ? (d.rally || []).map(shotFromAnalysis) : [];
      const pt = {
        idx, t0: r3(d ? d.t0 : p.hudOn), t1: r3(d ? d.t1 : p.hudOff + 0.3),
        before: p.scoreBefore || '', after: p.scoreAfter || '', winner: p.winner || null, final: !!p.final,
        done: false, det, shots: det.map(s => ({ ...s })),
      };
      if (!d) pt.missing = true;
      if (!byGame.has(p.game)) byGame.set(p.game, []);
      byGame.get(p.game).push(pt);
    });
    const anyD = Object.values(details)[0] || {};
    const now = new Date().toISOString();
    return {
      v: 1, kind: 'senseki-rally',
      video: {
        name: video.name, path: video.path || null, size: video.size || null, fps: anyD.fps || video.fps || 60,
        w: ptsJson.info?.w || null, h: ptsJson.info?.h || null, duration: ptsJson.info?.duration || null,
        start: start ? start.toISOString() : null,
      },
      engine: { variant: anyD.variant || null, at: now },
      createdAt: now, updatedAt: now,
      matches: [...byGame.entries()].map(([no, points]) => ({
        no, playedAt: start ? fmtDT(new Date(start.getTime() + points[0].t0 * 1000)) : '', points,
      })),
    };
  }

  // 確からしさがこれより低い打は、球種が付いていても要確認にする（ユーザー了承 2026-12-27）。
  // 録画を1本ずつ抜いて学習した結果での実測: シングルス 1612 打・間違い 282 のうち、印 44 打で 44 → 印 327 打で 179 を拾える
  const LOW_P = 0.7;
  // 要確認の印。返り値は打ごとの理由（無ければ null）
  // done: 確認済みのポイントか。「自信が低い」は、手で直した打と、人が見終えた確認済みのポイントでは出さない
  function flags(shots, done) {
    return shots.map((s, i) => {
      const why = [];
      if (s.cls === 'unknown') why.push('種別不明');
      else if (s.p != null && s.p < LOW_P && !s.e && !done) why.push('自信が低い');
      if (i > 0 && shots[i - 1].side === s.side) why.push('同じ側が連続');
      return why.length ? why.join('・') : null;
    });
  }

  // 打 h に対応する元の検出（同じ側・±0.6秒以内で最も近いもの）
  function nearestDet(det, h) {
    let best = null;
    for (const d of det) if (d.side === h.side && (best == null || Math.abs(d.t - h.t) < Math.abs(best.t - h.t))) best = d;
    return best && Math.abs(best.t - h.t) <= 0.6 ? best : null;
  }

  // ---- SENSEKI FEVER 向け CSV（1打1行）----
  // played_at で SENSEKI FEVER の対戦に結び付ける（SCAN の戦績CSVと同じ played_at になる。分の境目で1分ずれることがあるので、取り込み側は±数分で照合）
  const CSV_HEADERS = ['played_at', 'match_no', 'point_no', 'score_before', 'score_after', 'point_winner',
    'shot_no', 'time_sec', 'video_sec', 'side', 'shot_type', 'serve', 'land_x', 'land_z', 'land_in', 'checked', 'edited'];
  const cell = v => {
    const s = v == null ? '' : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  // opt.onlyDone: 確認済みのポイントだけ書く
  function toCsv(store, opt = {}) {
    const rows = [CSV_HEADERS.join(',')];
    for (const m of store.matches) {
      m.points.forEach((p, pi) => {
        if (opt.onlyDone && !p.done) return;
        p.shots.forEach((s, si) => {
          rows.push([
            m.playedAt, m.no, pi + 1, p.before, p.after, p.winner || '',
            si + 1, (s.t - p.t0).toFixed(3), s.t.toFixed(3), s.side, s.cls, s.serve ? 1 : 0,
            s.land ? s.land[0] : '', s.land ? s.land[1] : '', s.land ? s.land[2] : '',
            p.done ? 1 : 0, s.e ? 1 : 0,
          ].map(cell).join(','));
        });
      });
    }
    return rows.join('\r\n') + '\r\n';
  }

  // ---- SENSEKI FEVER 向けの送信用 JSON（試合 > ポイント > 打）----
  // CSV（1打1行）と違い、打が 0 本のポイントも載る（得点率の集計はポイントが土台なので欠かせない）。
  // 録画のパスとファイル名は入れない（パスには Windows のユーザー名が入りうる）。代わりに video.key（名前|サイズ|長さ のハッシュ）で
  // 同じ録画の出し直しを見分ける。着弾（land）は精度が低いので入れない。det は入れず、検出時の打数 nDet だけ。
  //   { v:1, kind:'senseki-rally-upload', engine:{variant,at}, video:{key,fps,w,h,duration}, exportedAt,
  //     matches:[{ no, playedAt, points:[{ idx, t0, t1, before, after, winner, final, done, nDet,
  //       shots:[[dt, side, cls, flags]], det?:[[dt, side, cls, flags]] }] }] }      det は確認済み(done)のポイントだけ      dt = t0 からの秒（小数2桁）・side = 'm'|'o'・flags = bit0 serve / bit1 手直し済み
  const UPLOAD_KIND = 'senseki-rally-upload';
  // FNV-1a（32bit）を種を変えて 2 本 → 16 進 16 桁。識別用で、暗号の強さは要らない（ブラウザと Node で同じ値になる同期の実装）
  function hash16(str) {
    let a = 0x811c9dc5, b = 0x01000193 ^ 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      a = Math.imul(a ^ c, 0x01000193) >>> 0;
      b = Math.imul(b ^ c ^ (i & 0xff), 0x85ebca6b) >>> 0;
    }
    return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
  }
  const r2 = x => Math.round(x * 100) / 100;
  function videoKey(video) { return hash16([video.name || '', video.size || 0, video.duration != null ? r1(video.duration) : ''].join('|')); }
  function toUpload(store) {
    const v = store.video || {};
    return {
      v: 1, kind: UPLOAD_KIND,
      engine: { variant: store.engine?.variant || null, at: store.engine?.at || null },
      video: { key: videoKey(v), fps: v.fps || null, w: v.w || null, h: v.h || null, duration: v.duration != null ? r1(v.duration) : null },
      exportedAt: new Date().toISOString(),
      matches: store.matches.map(m => ({
        no: m.no, playedAt: m.playedAt || '',
        points: m.points.map(p => {
          const row = s => [r2(s.t - p.t0), s.side === 'me' ? 'm' : 'o', s.cls || 'unknown', (s.serve ? 1 : 0) | (s.e ? 2 : 0)];
          const o = {
            idx: p.idx, t0: r2(p.t0), t1: r2(p.t1), before: p.before || '', after: p.after || '',
            winner: p.winner || null, final: p.final ? 1 : 0, done: p.done ? 1 : 0, nDet: (p.det || []).length,
            shots: p.shots.map(row),
          };
          // 確認済みのポイントだけ、解析が出したままの打（det）も付ける。取り込み側が手直し後の shots と突き合わせて
          // 検出の当たり・余分・球種一致を数えるため（数えたら det は捨てる想定。未確認のポイントは shots が det の写しなので付けない）
          if (p.done && p.det) o.det = p.det.map(row);
          return o;
        }),
      })),
    };
  }

  // ---- 調整用GT（tools/rally-bench2.js が読む gt-edit 形式）----
  // 確認済みのポイントだけ。idx は pts.json の並び（= 解析結果 p<idx>.json の番号）
  function toGt(store) {
    const points = [];
    for (const m of store.matches) for (const p of m.points) {
      if (!p.done) continue;
      points.push({
        idx: p.idx, t0: p.t0, t1: p.t1, edited: store.updatedAt,
        hits: p.shots.map(s => ({ t: s.t, side: s.side, cls: s.cls, ...(s.serve ? { serve: true } : {}) })),
      });
    }
    return { video: store.video.name, note: 'SENSEKI SCAN の手直し画面から', points };
  }

  function counts(store) {
    let pts = 0, done = 0, shots = 0, flagged = 0;
    for (const m of store.matches) for (const p of m.points) {
      pts++; if (p.done) done++;
      shots += p.shots.length; flagged += flags(p.shots, p.done).filter(Boolean).length;
    }
    return { pts, done, shots, flagged };
  }

  return { CLS, fromAnalysis, shotFromAnalysis, startFromName, fmtDT, flags, nearestDet, CSV_HEADERS, toCsv, UPLOAD_KIND, videoKey, toUpload, toGt, counts };
});
