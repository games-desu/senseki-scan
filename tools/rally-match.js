// 試合まるごとのラリー解析（Node・ヘッドレス）。
// Phase A（得点HUD → ポイント境界）で「ラリーが映っている区間」だけを切り出し（＝ラリーゲート）、
// その区間だけにボール追跡（Phase C・tools/variants/merged2）を走らせる。
//
//   node tools/rally-match.js <video> [--points pts.json] [--only 3,4,5] [--variant merged2] [--fever auto|banners.json]
//                             [--pre 0] [--post 0.3] [--out samples/rally/<name>/]
//
// --points を省略すると highlight-node.run() で Phase A を走らせる（2fps・12分動画で約2.5分）。
// 出力: <out>/points.json（ポイント一覧＋各ポイントのイベント）・<out>/p<idx>.json（rally-node の生結果）
const fs = require('fs');
const path = require('path');
const { analyze, loadModules } = require('./rally-node.js');
const HL = require('./highlight-node.js');
const FB = require('./fever-banners-node.js');
const RallyModel = require('./rally-model.js');
const { findFfmpeg, videoSize, notFhd60 } = require('./shotcolor.js');

async function loadPoints(video, pointsFile, onProgress) {
  if (pointsFile && fs.existsSync(pointsFile)) {
    const r = JSON.parse(fs.readFileSync(pointsFile, 'utf8'));
    return { info: r.info, points: r.points };
  }
  const r = await HL.run({ video, fps: 2, onProgress });
  if (pointsFile) fs.writeFileSync(pointsFile, JSON.stringify(r, null, 1));
  return { info: r.info, points: r.points };
}

// フィーバーショットの打点（2026-11-17 ユーザー指定）: 時刻は**ラベル（ラケット名バナー）が出た瞬間ではなく、そのあと飛び上がって打った瞬間**。
// 手直し済みの 12 打（0908b の 6・0830 の 6）で、打った瞬間はバナーの t0 から 0.83〜0.98 秒後（平均 0.90）。バナーは 5fps で読むので ±0.1 秒の粗さがある。
//   1) 打った瞬間の見込み（t0 + 0.90）の ±0.45 秒に、その側の打があればそれを fever にする（時刻は検出のまま）
//   2) 無く、バナーの手前 0.5 秒〜見込みの 0.45 秒前に打があれば、それを fever にして時刻を見込みへ動かす（元の時刻は tDet）
//   3) どちらも無ければ、見込みの時刻に打を足す（src: 'banner'）
//   4) 1) で決まったとき、その 1 秒前までにある同じ側の打は消す（飛び上がりの瞬間を拾ったもの。同じ側が 1 秒以内に 2 回は打たない。消した時刻は dropped）
// 1 コマだけで名前も照合できなかったバナーは捨てる（0830 では 2 件とも読み違い: SMASH の表示など。本物は 5 コマ以上続く）
const FEVER_LAG = 0.90;
function applyFever(rally, banners, t0, t1) {
  for (const b of banners) {
    if (b.t0 < t0 - 1 || b.t0 > t1 + 1) continue;
    if (b.n != null && b.n < 3 && !b.name) continue;
    const ts = +(b.t0 + FEVER_LAG).toFixed(3);
    // 側が分かるバナー（FV ゲージのエッジ）はその側の打点だけ、分からなければ最も近い打点
    const near = (lo, hi) => rally.filter(h => h.t >= lo && h.t <= hi && (!b.side || h.side === b.side)).sort((x, y) => Math.abs(x.t - ts) - Math.abs(y.t - ts))[0];
    let cand = near(ts - 0.45, ts + 0.45);
    if (cand) {
      const pre = rally.filter(h => h !== cand && h.side === cand.side && h.t < cand.t && h.t > cand.t - 1.0 && h.t >= b.t0 - 0.2 && !h.serve);
      if (pre.length) { cand.dropped = pre.map(h => h.t); for (const h of pre) rally.splice(rally.indexOf(h), 1); }
    }
    if (!cand) { cand = near(b.t0 - 0.5, ts - 0.45); if (cand) { cand.tDet = cand.t; cand.t = ts; } }
    if (cand) { cand.clsColor = cand.clsColor || cand.cls; cand.cls = 'fever'; cand.racket = b.name || null; cand.bannerT = b.t0; }
    else {
      const prev = [...rally].reverse().find(h => h.t < ts && h.t >= ts - 2.0);
      const side = b.side || (prev ? (prev.side === 'me' ? 'opp' : 'me') : 'me');
      rally.push({ t: ts, side, cls: 'fever', src: 'banner', racket: b.name || null, bannerT: b.t0, serve: false, land: null });
    }
    rally.sort((x, y) => x.t - y.t);
  }
}

// 仕上げ（2026-12-25 ident）: 全部のポイントを解析し終えてから、録画の音と色の票を合わせて打点・側・球種を決め直す（tools/rally-model.js）。
// 音のずれ（録画によって音声が 10 秒遅れていることがある）は試合全体の打点を使って推定するので、ポイントごとではなく最後にまとめて掛ける。
// 決め直す前の並びは p<idx>.json の rally0 に残す（掛け直しと比較のため）。RALLYMODEL=0 で外せる。
// 学習に使った録画がすべて FHD 60fps なので、それ以外の録画には掛けない（今までの結果のまま）。
async function polish({ video, outDir, idxs, votes, banners, onStep }) {
  const model = RallyModel.loadModel(); if (!model) return { skipped: 'no-model' };
  const ff = findFfmpeg(), mods = loadModules(), P = [], out = {}, step = done => onStep && onStep({ done, total: idxs.length });
  step(0);
  for (const i of idxs) {
    const r = JSON.parse(fs.readFileSync(path.join(outDir, `p${i}.json`), 'utf8')), V = votes ? await votes(i, r) : await RallyModel.votes(video, r, ff);
    P.push({ i, r, V, base: { ...r, rally: r.rally0 || r.rally || [] } });     // 票が作れなかったポイント（V 無し）は今までの結果のまま
  }
  // 音のずれは、映像だけで決め直した打点と照合して推定する（今までの検出のままより打点が正確で、短い録画でも決まる）
  const seen = P.map(p => p.V && RallyModel.apply(model, p.base, { A: null, V: p.V, mods }));
  let A = null, lag = null;
  try {
    const raw = await RallyModel.decodeAudio(video, ff);
    lag = RallyModel.audioLag(model, raw, P.flatMap((p, k) => (seen[k] || p.base.rally).map(h => h.t))); if (lag.lag != null) A = RallyModel.shifted(raw, lag.lag);
  } catch (e) { lag = { error: String(e && e.message || e) }; }                 // 音声の無い録画など。映像だけの結果を使う
  for (let k = 0; k < P.length; k++) {
    const { i, r, V, base } = P[k], rally = V && (A ? RallyModel.apply(model, base, { A, V, mods }) : seen[k]);
    if (rally) {
      if (banners) applyFever(rally, banners, r.t0, r.t1);
      r.rally = rally; r.model = { audio: !!A, lag: A ? lag.lag / 100 : null }; fs.writeFileSync(path.join(outDir, `p${i}.json`), JSON.stringify(r, null, 1));
    }
    out[i] = r; step(k + 1);
  }
  return { audio: !!A, lag, points: out };
}

const rallyRow = rally => (rally || []).map(h => ({ t: h.t, side: h.side, cls: h.cls, src: h.src, serve: !!h.serve, suspect: h.suspect || null, from: h.from, land: h.land, racket: h.racket, clsColor: h.clsColor, apex: h.apex, apexTrail: h.apexTrail, p: h.p }));

async function run(opts) {
  const { video } = opts;
  const name = path.basename(video).replace(/\.[^.]+$/, '').replace(/[^0-9A-Za-z_-]+/g, '_');
  const outDir = opts.out || path.join(__dirname, '..', 'samples', 'rally', name);
  fs.mkdirSync(outDir, { recursive: true });
  const { info, points } = await loadPoints(video, opts.points || path.join(outDir, 'phaseA.json'), opts.onPhaseA);
  const fps = info && info.fps ? info.fps : 60;
  const only = opts.only ? new Set(opts.only) : null;
  // フィーバーショット: ラケット名バナー（tools/fever-banners-node.js）から、打った瞬間の打点を 'fever' にする（applyFever）。
  // 無ければバナー時刻に打点を補う（側は直前の打点の反対・無ければ マイラケット=自分）。'auto' はポイント区間ごとに 5fps で走査
  let banners = null;
  if (opts.fever && opts.fever !== 'auto' && fs.existsSync(opts.fever)) banners = JSON.parse(fs.readFileSync(opts.fever, 'utf8'));
  const feverFile = path.join(outDir, 'fever-banners.json');
  if (opts.fever === 'auto' && fs.existsSync(feverFile)) banners = JSON.parse(fs.readFileSync(feverFile, 'utf8'));
  // 既存の points.json があれば --only で解析しなかったポイントを残す（以前は --only のたびに上書きされて消えていた）
  const pointsFile = path.join(outDir, 'points.json');
  const prevPoints = fs.existsSync(pointsFile) ? (JSON.parse(fs.readFileSync(pointsFile, 'utf8')).points || []) : [];
  const summary = [];
  const save = () => {
    const merged = prevPoints.filter(p => !summary.some(q => q.idx === p.idx)).concat(summary).sort((a, b) => a.idx - b.idx);
    // 試合（game）ごとのラケット: 本体アプリと同じ規則「同じ側から 3 種以上のバナー = ハテナラケット（ランダム発動）」。
    // 各 fever 打点の racket は実際に出たショット名のまま（ハテナでも キラー/サンダー…）
    const rackets = {};
    for (const p of merged) for (const h of p.rally) if (h.cls === 'fever' && h.racket) {
      const g = rackets[p.game] = rackets[p.game] || { me: {}, opp: {} };
      g[h.side][h.racket] = (g[h.side][h.racket] || 0) + 1;
    }
    for (const g of Object.values(rackets)) for (const side of ['me', 'opp']) {
      const names = Object.keys(g[side]);
      g[side + 'Racket'] = names.length >= 3 ? 'ハテナラケット' : names.length ? names.sort((a, b) => g[side][b] - g[side][a])[0] : null;
    }
    fs.writeFileSync(pointsFile, JSON.stringify({ video, info, variant: opts.variant || 'merged2', rackets, points: merged }, null, 1));
    if (banners && opts.fever === 'auto') fs.writeFileSync(feverFile, JSON.stringify(banners.filter(b => b.t0 != null), null, 1));
  };
  // 仕上げを掛けるか。色の票はポイントの解析の直後に作って作業フォルダへ置き、仕上げで読んで消す（まとめて持つとメモリを食うため）
  const useModel = opts.model !== false && process.env.RALLYMODEL !== '0' && !!RallyModel.loadModel() && !notFhd60(await videoSize(video, findFfmpeg()));
  const voteFile = i => path.join(outDir, `p${i}.votes`), votesOk = new Set();
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (only && !only.has(i)) continue;
    const t0 = +(p.hudOn - (opts.pre || 0)).toFixed(2), t1 = +(p.hudOff + (opts.post == null ? 0.3 : opts.post)).toFixed(2);
    const started = Date.now();
    const r = await analyze({ video, t0, t1, fps, variant: opts.variant || 'merged2', trail: true });
    if (opts.fever === 'auto' && !banners) { banners = []; }
    if (opts.fever === 'auto') {
      const have = banners.some(b => b.t0 >= t0 - 1 && b.t0 <= t1 + 1) || (banners._scanned || []).some(w => w[0] === t0);
      if (!have) { const ev = await FB.scan({ video, t0, t1, fps: 5 }); banners.push(...ev); (banners._scanned = banners._scanned || []).push([t0, t1]); }
    }
    if (useModel) {
      r.rally0 = (r.rally || []).map(h => ({ ...h }));
      try { RallyModel.saveVotes(voteFile(i), await RallyModel.votes(video, r, findFfmpeg())); votesOk.add(i); } catch (e) { console.warn(`[rally-model] p${i} の色の票が作れない: ${e && e.message || e}`); }
    }
    if (banners && r.rally) applyFever(r.rally, banners, t0, t1);
    const file = path.join(outDir, `p${i}.json`);
    fs.writeFileSync(file, JSON.stringify(r, null, 1));
    const evs = r.events.map(e => ({ t: +e.t.toFixed(3), kind: e.kind, side: e.side, x: +e.x.toFixed(1), y: +e.y.toFixed(1),
                                     X: e.X, Z: e.Z, qc: e.qc, src: e.src, suspect: e.suspect || null }));
    const rally = rallyRow(r.rally);
    const row = { idx: i, game: p.game, winner: p.winner, score: `${p.scoreBefore} → ${p.scoreAfter}`, rally,
                  t0, t1, dur: +(t1 - t0).toFixed(2), ms: Date.now() - started,
                  nSeg: r.segments.length, nEv: evs.length, events: evs, file: path.basename(file) };
    summary.push(row);
    if (opts.onPoint) opts.onPoint({ idx: i, done: summary.length, total: only ? only.size : points.length, row });   // アプリの進捗表示（app/rally-runner.js）
    const line = evs.map(e => `${e.t.toFixed(2)}${e.kind === 'hit' ? 'H' : e.kind === 'bounce' ? 'B' : '?'}${e.side === 'me' ? 'm' : 'o'}${e.suspect ? '!' : ''}`).join(' ');
    console.log(`p${i} ${row.score.padEnd(12)} ${t0}-${t1} (${row.dur}s ${(row.ms / 1000).toFixed(1)}s) seg=${row.nSeg} ev=${row.nEv}`);
    for (const h of rally) console.log(`    ${h.t.toFixed(2)} ${h.side.padEnd(3)} ${h.cls.padEnd(7)} ${h.src}${h.racket ? ' [' + h.racket + ']' : ''}${h.serve ? ' SERVE' : ''}${h.suspect ? ' !' + h.suspect : ''}  land ${h.land ? `${h.land.t.toFixed(2)} X${h.land.X} Z${h.land.Z}${h.land.inCourt ? '' : ' OUT'}${h.land.bridged ? ' ~' : ''}` : '-'}`);
    save();
  }
  if (useModel && summary.length) try {
    const res = await polish({ video, outDir, idxs: summary.map(q => q.idx), banners, onStep: opts.onPolish,
      votes: i => { const f = voteFile(i); if (!votesOk.has(i)) return null; const v = RallyModel.loadVotes(f); fs.rmSync(f, { force: true }); return v; } });
    for (const row of summary) if (res.points && res.points[row.idx]) row.rally = rallyRow(res.points[row.idx].rally);
    if (!res.skipped) console.log(`仕上げ: 音${res.audio ? `あり（ずれ ${(res.lag.lag / 100).toFixed(2)} 秒）` : 'なし'}`);
    save();
  } catch (e) { console.warn(`[rally-model] 仕上げに失敗したので、今までの結果のまま残す: ${e && e.stack || e}`); }
  return { outDir, summary };
}

if (require.main === module) {
  const a = process.argv.slice(2);
  const get = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d; };
  const video = a[0];
  if (!video) { console.error('usage: node tools/rally-match.js <video> [--points pts.json] [--only 3,4] [--variant merged2] [--out dir]'); process.exit(2); }
  run({ video, points: get('--points'), only: get('--only') ? get('--only').split(',').map(Number) : null,
        variant: get('--variant'), out: get('--out'), pre: +get('--pre', 0), post: +get('--post', 0.3), fever: get('--fever') })
    .then(r => console.log(`done → ${r.outDir}`)).catch(e => { console.error(e); process.exit(1); });
}

module.exports = { run, polish, applyFever, FEVER_LAG };
