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
const os = require('os');
const WT = require('worker_threads');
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
// points = 録画全体のポイントの一覧（idxs の番号で引く）。渡すと、サーブの順番に合わないポイントを、正しい側のサーブから始まる並びで決め直す
async function polish({ video, outDir, idxs, votes, banners, onStep, points }) {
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
  const made = [];
  for (let k = 0; k < P.length; k++) { made.push(P[k].V && (A ? RallyModel.apply(model, P[k].base, { A, V: P[k].V, mods }) : seen[k])); step(k + 1); }
  // サーブの順番（2026-12-28）: 得点から決まるサーブの側と違う側から始まっているポイントは、最初の打が余分か、サーブを見逃しているか、側が逆。側を決めて並びを選び直す
  const served = [];
  if (points && process.env.SERVEORDER !== '0') {
    const firsts = points.map(() => null); P.forEach((p, k) => { if (made[k] && made[k][0]) firsts[p.i] = made[k][0].side; });
    const fix = RallyModel.serveFix(points, firsts);
    P.forEach((p, k) => { const first = fix[p.i], x = first && RallyModel.apply(model, p.base, { A, V: p.V, mods, first }); if (x && x[0].side === first) { made[k] = x; served.push(p.i); } });
  }
  for (let k = 0; k < P.length; k++) {
    const { i, r } = P[k], rally = made[k];
    if (rally) {
      if (banners) applyFever(rally, banners, r.t0, r.t1);
      r.rally = rally; r.model = { audio: !!A, lag: A ? lag.lag / 100 : null }; fs.writeFileSync(path.join(outDir, `p${i}.json`), JSON.stringify(r, null, 1));
    }
    out[i] = r;
  }
  return { audio: !!A, lag, served, points: out };
}

const rallyRow = rally => (rally || []).map(h => ({ t: h.t, side: h.side, cls: h.cls, src: h.src, serve: !!h.serve, suspect: h.suspect || null, from: h.from, land: h.land, racket: h.racket, clsColor: h.clsColor, apex: h.apex, apexTrail: h.apexTrail, p: h.p }));

// 1 ポイントを調べる（ほかのポイントの結果は使わない＝順番を変えても・同時に動かしても同じ）。フィーバーのバナーの採否と applyFever は、前のポイントの
// バナーを見るので、ここではせず commit（番号順）でする
async function measure({ i, video, t0, t1, fps, variant, scan, voteFile }) {
  const started = Date.now();
  const r = await analyze({ video, t0, t1, fps, variant, trail: true });
  const ev = scan ? await FB.scan({ video, t0, t1, fps: 5 }) : null;
  let voted = false;
  if (voteFile) {
    r.rally0 = (r.rally || []).map(h => ({ ...h }));
    try { RallyModel.saveVotes(voteFile, await RallyModel.votes(video, r, findFfmpeg())); voted = true; } catch (e) { console.warn(`[rally-model] p${i} の色の票が作れない: ${e && e.message || e}`); }
  }
  return { r, ev, voted, ms: Date.now() - started };
}

// 同時に調べるポイントの数。opts.jobs / RALLYJOBS（数字か auto）で決め、どちらも無ければ 1。auto はその PC の CPU と空きメモリから決める
// （2026-12-27 実測。docs/rally-analysis.md「ポイントを同時に解析する」）。余裕の無い PC では 1 ＝これまでと同じ動き方
const JOB_THREADS = 4, JOB_GB = 1, KEEP_GB = 2, MAX_JOBS = 3;
function pickJobs(want, threads = os.availableParallelism ? os.availableParallelism() : os.cpus().length, freeGB = os.freemem() / 2 ** 30) {
  const w = want || process.env.RALLYJOBS || 1;
  if (w !== 'auto') return Math.max(1, Math.floor(+w) || 1);
  return Math.max(1, Math.min(MAX_JOBS, Math.floor(threads / JOB_THREADS), Math.floor((freeGB - KEEP_GB) / JOB_GB)));
}

// 複数のポイントを同時に調べる（jobs が 2 以上のときだけ）。ポイントごとに作業スレッドで measure を回し、
// 結果は番号順に commit へ渡す。長いポイントから始める（最後に長い 1 本だけが残るのを避ける）。スレッドなので、解析の中止（子プロセスの kill）で一緒に止まる。
// 途中でスレッドが落ちたら（メモリ不足など）そこでやめて、まだ commit していないポイントと、もう出来ている結果を返す。残りは呼び出し側が 1 つずつ調べる
function measureAll(tasks, jobs, { onDone, commit }) {
  return new Promise((resolve, reject) => {
    const queue = [...tasks].sort((a, b) => (b.t1 - b.t0) - (a.t1 - a.t0) || a.i - b.i), ready = new Map(), workers = [];
    let next = 0, over = false;
    const end = fn => { if (over) return; over = true; Promise.all(workers.map(w => w.terminate())).then(fn, fn); };
    const giveUp = why => { if (!over) console.warn(`[rally-match] 同時の解析が途中で止まったので、残りは 1 つずつ調べる: ${why}`); end(() => resolve({ rest: tasks.slice(next), ready })); };
    const give = w => { const t = queue.shift(); if (t) w.postMessage({ ...t, scan: t.scan() }); };
    for (let k = 0; k < Math.min(jobs, tasks.length); k++) {
      const w = new WT.Worker(__filename, { workerData: { rallyPointWorker: true } }); workers.push(w);
      w.on('message', m => {
        if (over) return;
        if (m.error) return giveUp(`p${m.i} ${m.error}`);
        try {
          ready.set(m.i, m.res); onDone(m.i);
          while (next < tasks.length && ready.has(tasks[next].i)) { const t = tasks[next++], res = ready.get(t.i); ready.delete(t.i); commit(t, res); }
        } catch (e) { return end(() => reject(e)); }
        if (next === tasks.length) return end(() => resolve({ rest: [], ready }));
        give(w);
      });
      w.on('error', e => giveUp(e && e.message || e));
      w.on('exit', code => giveUp(`作業スレッドの終了 ${code}`));
      give(w);
    }
  });
}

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
  const jobs = pickJobs(opts.jobs);
  if (opts.fever === 'auto' && !banners) banners = [];
  const haveBanner = (t0, t1) => banners.some(b => b.t0 >= t0 - 1 && b.t0 <= t1 + 1) || (banners._scanned || []).some(w => w[0] === t0);
  const tasks = [];
  for (let i = 0; i < points.length; i++) {
    if (only && !only.has(i)) continue;
    const p = points[i], t0 = +(p.hudOn - (opts.pre || 0)).toFixed(2), t1 = +(p.hudOff + (opts.post == null ? 0.3 : opts.post)).toFixed(2);
    tasks.push({ i, video, t0, t1, fps, variant: opts.variant || 'merged2', voteFile: useModel ? voteFile(i) : null });
  }
  const total = only ? only.size : points.length;
  const commit = ({ i, t0, t1 }, { r, ev, voted, ms }) => {
    const p = points[i];
    if (ev && !haveBanner(t0, t1)) { banners.push(...ev); (banners._scanned = banners._scanned || []).push([t0, t1]); }
    if (voted) votesOk.add(i);
    if (banners && r.rally) applyFever(r.rally, banners, t0, t1);
    const file = path.join(outDir, `p${i}.json`);
    fs.writeFileSync(file, JSON.stringify(r, null, 1));
    const evs = r.events.map(e => ({ t: +e.t.toFixed(3), kind: e.kind, side: e.side, x: +e.x.toFixed(1), y: +e.y.toFixed(1),
                                     X: e.X, Z: e.Z, qc: e.qc, src: e.src, suspect: e.suspect || null }));
    const rally = rallyRow(r.rally);
    const row = { idx: i, game: p.game, winner: p.winner, score: `${p.scoreBefore} → ${p.scoreAfter}`, rally,
                  t0, t1, dur: +(t1 - t0).toFixed(2), ms,
                  nSeg: r.segments.length, nEv: evs.length, events: evs, file: path.basename(file) };
    summary.push(row);
    const line = evs.map(e => `${e.t.toFixed(2)}${e.kind === 'hit' ? 'H' : e.kind === 'bounce' ? 'B' : '?'}${e.side === 'me' ? 'm' : 'o'}${e.suspect ? '!' : ''}`).join(' ');
    console.log(`p${i} ${row.score.padEnd(12)} ${t0}-${t1} (${row.dur}s ${(row.ms / 1000).toFixed(1)}s) seg=${row.nSeg} ev=${row.nEv}`);
    for (const h of rally) console.log(`    ${h.t.toFixed(2)} ${h.side.padEnd(3)} ${h.cls.padEnd(7)} ${h.src}${h.racket ? ' [' + h.racket + ']' : ''}${h.serve ? ' SERVE' : ''}${h.suspect ? ' !' + h.suspect : ''}  land ${h.land ? `${h.land.t.toFixed(2)} X${h.land.X} Z${h.land.Z}${h.land.inCourt ? '' : ' OUT'}${h.land.bridged ? ' ~' : ''}` : '-'}`);
    save();
  };
  // アプリの進捗表示（app/rally-runner.js）。同時に調べるときは長いポイントから終わるので、割合は数ではなく終わった映像の長さで出す
  const secOf = t => t.t1 - t.t0, secAll = tasks.reduce((a, t) => a + secOf(t), 0), doneIdx = new Set();
  const onDone = i => {
    doneIdx.add(i);
    if (opts.onPoint) opts.onPoint({ done: doneIdx.size, total, jobs, ratio: secAll ? tasks.reduce((a, t) => a + (doneIdx.has(t.i) ? secOf(t) : 0), 0) / secAll : 1 });
  };
  if (opts.onPoint) opts.onPoint({ done: 0, total, jobs, ratio: 0 });   // 最初の 1 つが終わるまで数分かかるので、始まったことを先に知らせる
  const scanOf = t => opts.fever === 'auto' && !haveBanner(t.t0, t.t1);
  let left = { rest: tasks, ready: new Map() };
  if (jobs > 1 && tasks.length > 1) left = await measureAll(tasks.map(t => ({ ...t, scan: () => scanOf(t) })), jobs, { onDone, commit });
  for (const t of left.rest) { commit(t, left.ready.get(t.i) || await measure({ ...t, scan: scanOf(t) })); onDone(t.i); }
  if (useModel && summary.length) try {
    const res = await polish({ video, outDir, idxs: summary.map(q => q.idx), banners, points, onStep: opts.onPolish,
      votes: i => { const f = voteFile(i); if (!votesOk.has(i)) return null; const v = RallyModel.loadVotes(f); fs.rmSync(f, { force: true }); return v; } });
    for (const row of summary) if (res.points && res.points[row.idx]) row.rally = rallyRow(res.points[row.idx].rally);
    if (!res.skipped) console.log(`仕上げ: 音${res.audio ? `あり（ずれ ${(res.lag.lag / 100).toFixed(2)} 秒）` : 'なし'}`);
    save();
  } catch (e) { console.warn(`[rally-model] 仕上げに失敗したので、今までの結果のまま残す: ${e && e.stack || e}`); }
  return { outDir, summary };
}

// 作業スレッドとして起動されたとき（measureAll）: 頼まれたポイントを 1 つずつ調べて返す
if (!WT.isMainThread && WT.workerData && WT.workerData.rallyPointWorker) {
  WT.parentPort.on('message', t => measure(t).then(res => WT.parentPort.postMessage({ i: t.i, res }), e => WT.parentPort.postMessage({ i: t.i, error: String(e && e.stack || e) })));
}

if (require.main === module && WT.isMainThread) {
  const a = process.argv.slice(2);
  const get = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d; };
  const video = a[0];
  if (!video) { console.error('usage: node tools/rally-match.js <video> [--points pts.json] [--only 3,4] [--variant merged2] [--out dir]'); process.exit(2); }
  run({ video, points: get('--points'), only: get('--only') ? get('--only').split(',').map(Number) : null,
        variant: get('--variant'), out: get('--out'), pre: +get('--pre', 0), post: +get('--post', 0.3), fever: get('--fever') })
    .then(r => console.log(`done → ${r.outDir}`)).catch(e => { console.error(e); process.exit(1); });
}

module.exports = { pickJobs, run, polish, applyFever, FEVER_LAG };
