// 学習に使う数値の書き出し（開発用・配布しない）。計算はすべて配布する tools/rally-model.js で行い、学習と本番のずれを作らない。
//   node tools/train/export.js mel   <work>            録画ごとの対数メル <work>/mel/<rec>.f32（48 帯・float32）
//   node tools/train/export.js votes <work>            ポイントごとの色の票 <work>/votes/<dir>-<idx>.bin
//   node tools/train/export.js hit   <work> <a|v>      打点の手がかり <work>/hit_<a|v>_<rec>.{f32,json}（a = <work>/fold/audio_<rec>.json の音を使う）
//   node tools/train/export.js cls   <work> <a|v> <gt|seq>  球種の手がかり（gt = 正解の並び／seq = <work>/fold/<rec>.json の係数で選んだ並び）
//   node tools/train/export.js run   <work> <a|v> <run>     <work>/fold/<rec>.json の係数で最後まで動かし samples/rally/ident/<run>/ へ
// --rec 0830,0908 で録画を絞る。録画ごとに子プロセスで並列に走る（-j 6）
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const M = require('../rally-model.js'), { findFfmpeg } = require('../shotcolor.js');
const ROOT = path.join(__dirname, '..', '..', 'samples'), J = JSON.parse(fs.readFileSync(path.join(__dirname, 'sets.json'), 'utf8'));
const a = process.argv.slice(2), get = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a.splice(i, 2)[1] : d; };
const recs = get('--rec', Object.keys(J.rec).join(',')).split(','), jobs = +get('-j', 6), child = !!get('--child', '');
const [mode, W, kind, arg] = a, mk = d => { fs.mkdirSync(d, { recursive: true }); return d; };
const f32 = f => { const b = fs.readFileSync(f); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); }, bytes = x => Buffer.from(x.buffer, x.byteOffset, x.byteLength);
function points(rec) {
  const o = [];
  for (const s of J.sets.filter(s => s.rec === rec)) for (const p of JSON.parse(fs.readFileSync(path.join(ROOT, 'rally', s.gt + '.json'), 'utf8')).points) {
    if (p.draft || !p.hits.length) continue;
    o.push({ key: `${s.dir}-${p.idx}`, dir: s.dir, idx: p.idx, kind: s.kind, hits: p.hits.slice().sort((x, y) => x.t - y.t), r: () => JSON.parse(fs.readFileSync(path.join(ROOT, 'rally/ident/base', s.dir, `p${p.idx}.json`), 'utf8')) });
  }
  return o;
}
function mel(rec) { const x = f32(path.join(W, 'mel', rec + '.f32')); return M.shifted({ n: x.length / M.NB, F: M.normMel({ M: x, n: x.length / M.NB }) }, J.rec[rec].lag); }
const votes = p => M.loadVotes(path.join(W, 'votes', p.key + '.bin'));
async function one(rec) {
  const video = path.join(ROOT, J.rec[rec].video), ff = findFfmpeg(), P = points(rec);
  if (mode === 'mel') {
    const S = new M.MelStream(); await new Promise((res, rej) => { const p = spawn(ff, ['-loglevel', 'error', '-i', video, '-map', '0:a:0', '-ac', '2', '-ar', String(M.SR), '-f', 's16le', '-']); p.stdout.on('data', d => S.push(d)); p.on('error', rej); p.on('close', res); });
    const r = S.done(); fs.writeFileSync(path.join(mk(path.join(W, 'mel')), rec + '.f32'), bytes(r.M)); return `${r.n} コマ`;
  }
  if (mode === 'votes') { mk(path.join(W, 'votes')); for (const p of P) M.saveVotes(path.join(W, 'votes', p.key + '.bin'), await M.votes(video, p.r(), ff)); return `${P.length} 点`; }
  const A = kind === 'a' ? mel(rec) : null, L = [], X = [];
  const fold = f => M.unpack({ classes: [], audio: { hit: [], cls: [] }, ...JSON.parse(fs.readFileSync(path.join(W, 'fold', f + '.json'), 'utf8')) });
  const gt = mode === 'cls' && arg === 'gt', mods = mode === 'run' ? require('../rally-node.js').loadModules() : null, model = (mode === 'hit' || gt) && !A ? null : fold(mode === 'hit' || gt ? 'audio_' + rec : rec);
  const fv = mode === 'run' && J.rec[rec].fever, banners = fv ? JSON.parse(fs.readFileSync(path.join(ROOT, 'rally', fv), 'utf8')) : null, { applyFever } = fv ? require('../rally-match.js') : {};   // アプリの仕上げと同じ順で反映する
  const al = gt && A && fs.existsSync(path.join(W, 'align.json')) ? JSON.parse(fs.readFileSync(path.join(W, 'align.json'), 'utf8')) : {};   // 正解の時刻を音の山に合わせたもの（train.py audio が作る）
  for (const p of P) {
    const r = p.r(), q = M.prep(r);
    if (mode === 'hit') { const Z = A && M.pointAudio(model, A, r), T = A ? M.candsAudio(r, Z) : M.candsVisual(r), x = M.hitFeats(r, T, Z, q); L.push({ key: p.key, kind: p.kind, hits: p.hits, T }); X.push(...x); }
    if (mode === 'cls') {
      let seq = p.hits.map((h, i) => ({ t: al[p.key] ? al[p.key][i] : h.t, side: h.side }));
      if (arg === 'gt') { const T = A ? M.candsAudio(r, M.pointAudio(model, A, r)) : M.candsVisual(r); for (const s of seq) { const c = T.filter(t => Math.abs(t - s.t) <= 0.17).sort((u, v) => Math.abs(u - s.t) - Math.abs(v - s.t))[0]; if (c != null) s.t = c; } }
      else seq = M.sequence(model, r, A, q);
      L.push({ key: p.key, kind: p.kind, hits: p.hits, seq }); X.push(...M.clsFeats(r, seq, votes(p), A ? seq.map(h => M.clsP(model, A, h.t)) : null, q));
    }
    if (mode === 'run') { const rally = M.apply(model, r, { A, V: votes(p), mods }) || r.rally; if (banners) applyFever(rally, banners, r.t0, r.t1); fs.writeFileSync(path.join(mk(path.join(ROOT, 'rally/ident', arg, p.dir)), `p${p.idx}.json`), JSON.stringify({ t0: r.t0, t1: r.t1, rally })); }
  }
  if (X.length) { const f = path.join(W, `${mode}${mode === 'cls' ? '_' + arg : ''}_${kind}_${rec}`), d = X[0].length, o = new Float32Array(X.length * d); X.forEach((x, i) => o.set(x, i * d)); fs.writeFileSync(f + '.f32', bytes(o)); fs.writeFileSync(f + '.json', JSON.stringify({ d, points: L })); return `${X.length}×${d}`; }
  return `${P.length} 点`;
}
if (child) one(recs[0]).then(m => console.log(recs[0], m)).catch(e => { console.error(recs[0], e); process.exit(1); });
else (async () => {
  const q = recs.slice(); let bad = 0; const t = Date.now();
  await Promise.all(Array.from({ length: jobs }, async () => { while (q.length) { const r = q.shift(); await new Promise(res => spawn(process.execPath, [__filename, ...a, '--rec', r, '--child', '1'], { stdio: 'inherit' }).on('close', c => { bad += c ? 1 : 0; res(); })); } }));
  console.log(`${mode} ${((Date.now() - t) / 1000).toFixed(0)} 秒${bad ? ` 失敗 ${bad}` : ''}`); process.exit(bad ? 1 : 0);
})();
