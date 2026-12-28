// 打点と球種の学習モデル（2026-12-25・ident）。Node・ヘッドレス。
//
// rally-node.js の結果（p*.json の中身）と、録画の音声、動いた画素の色の票を合わせて、
//   1) 打点の候補ごとに「打か」「どちらの側か」を決定木の束で点数にする
//   2) 点数の合計がいちばん大きくなる並びを、「側は交互」「間隔は短すぎず長すぎず」の決まりのもとで選ぶ（動的計画法）
//   3) 選ばれた打ごとに球種を決める
// 着弾（land）は新しい並びで計算し直す（取れなければ、今までの解析で近くにあった同じ側の打から引き継ぐ）。
//
// 係数は rally-model.json（tools/train/ で作る）。音が使えない録画（音声なし・打球音が見つからない）には、音を使わない係数を使う。
// 設計と数字は docs/rally-analysis.md の「学習モデル」の節。
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// ───────────────────────── 音: 32kHz → 対数メル 48 帯（10ms ごと） ─────────────────────────
const SR = 32000, HOP = 320, N = 1024, NB = 48;
const ctr = t => Math.round((t * SR - N / 2) / HOP);      // 秒 → コマ
const tof = k => (k * HOP + N / 2) / SR;                  // コマ → 秒

const MEL = (() => {                                       // 三角の帯。帯ごとに [始まりの番号, 重み…]
  const m = f => 2595 * Math.log10(1 + f / 700), im = x => 700 * (10 ** (x / 2595) - 1);
  const a = m(60), b = m(15000), e = Array.from({ length: NB + 2 }, (_, i) => im(a + (b - a) * i / (NB + 1)));
  return Array.from({ length: NB }, (_, i) => {
    let s = -1; const w = [];
    for (let k = 0; k <= N / 2; k++) {
      const f = k * SR / N, v = Math.min((f - e[i]) / (e[i + 1] - e[i]), (e[i + 2] - f) / (e[i + 2] - e[i + 1]));
      if (v > 0) { if (s < 0) s = k; w.push(v); } else if (s >= 0) break;
    }
    return { s: Math.max(0, s), w: Float64Array.from(w) };
  });
})();
const HANN = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)));
const FFT = (() => {
  const rev = new Uint16Array(N), c = new Float64Array(N / 2), s = new Float64Array(N / 2), L = Math.log2(N);
  for (let i = 0; i < N; i++) { let r = 0; for (let b = 0; b < L; b++) if (i & (1 << b)) r |= 1 << (L - 1 - b); rev[i] = r; }
  for (let i = 0; i < N / 2; i++) { c[i] = Math.cos(2 * Math.PI * i / N); s[i] = -Math.sin(2 * Math.PI * i / N); }
  return (re, im) => {
    for (let i = 0; i < N; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let h = 1, st = N / 2; h < N; h <<= 1, st >>= 1) for (let i = 0; i < N; i += h << 1) for (let k = 0; k < h; k++) {
      const wr = c[k * st], wi = s[k * st], p = i + k, q = p + h, xr = re[q] * wr - im[q] * wi, xi = re[q] * wi + im[q] * wr;
      re[q] = re[p] - xr; im[q] = im[p] - xi; re[p] += xr; im[p] += xi;
    }
  };
})();
class MelStream {                                         // s16 ステレオのかたまりを順に受け取り、対数メルを貯める
  constructor() { this.x = new Float64Array(1 << 16); this.n = 0; this.rest = null; this.cap = 1 << 15; this.M = new Float32Array(this.cap * NB); this.k = 0; this.re = new Float64Array(N); this.im = new Float64Array(N); }
  push(buf) {
    if (this.rest && this.rest.length) buf = Buffer.concat([this.rest, buf]);
    const m = buf.length >> 2; this.rest = buf.subarray(m * 4);
    if (this.n + m > this.x.length) { const y = new Float64Array(Math.max(this.x.length * 2, this.n + m)); y.set(this.x.subarray(0, this.n)); this.x = y; }
    for (let i = 0; i < m; i++) this.x[this.n + i] = (buf.readInt16LE(i * 4) + buf.readInt16LE(i * 4 + 2)) / 65536;
    this.n += m; this.flush(false);
  }
  row(P) {
    if (this.k >= this.cap) { this.cap *= 2; const y = new Float32Array(this.cap * NB); y.set(this.M); this.M = y; }
    const o = this.k++ * NB; for (let b = 0; b < NB; b++) { const { s, w } = MEL[b]; let v = 0; for (let i = 0; i < w.length; i++) v += P[s + i] * w[i]; this.M[o + b] = Math.log10(v + 1e-6); }
  }
  flush(end) {
    const { x, re, im } = this; let p = 0; const P1 = new Float64Array(N / 2 + 1), P2 = new Float64Array(N / 2 + 1);
    while (p + N + HOP <= this.n) {                       // 2 コマずつ（実部と虚部）まとめて変換する
      for (let i = 0; i < N; i++) { re[i] = x[p + i] * HANN[i]; im[i] = x[p + HOP + i] * HANN[i]; }
      FFT(re, im);
      for (let k = 0; k <= N / 2; k++) {
        const j = (N - k) % N, ar = (re[k] + re[j]) / 2, ai = (im[k] - im[j]) / 2, br = (im[k] + im[j]) / 2, bi = (re[j] - re[k]) / 2;
        P1[k] = ar * ar + ai * ai; P2[k] = br * br + bi * bi;
      }
      this.row(P1); this.row(P2); p += 2 * HOP;
    }
    if (end && p + N <= this.n) { for (let i = 0; i < N; i++) { re[i] = x[p + i] * HANN[i]; im[i] = 0; } FFT(re, im); for (let k = 0; k <= N / 2; k++) P1[k] = re[k] * re[k] + im[k] * im[k]; this.row(P1); p += HOP; }
    if (p) { x.copyWithin(0, p, this.n); this.n -= p; }
  }
  done() { this.flush(true); return { M: this.M.subarray(0, this.k * NB), n: this.k }; }
}
// 帯ごとに前後 2 秒の平均を引く（音量・BGM・マイクの違いを消す）
function normMel({ M, n }) {
  const F = new Float32Array(n * NB), w = 200;
  for (let b = 0; b < NB; b++) {
    let s = 0, lo = 0, hi = 0;
    for (let k = 0; k < n; k++) {
      const a = Math.max(0, k - w), z = Math.min(n, k + w + 1);
      while (hi < z) s += M[hi++ * NB + b]; while (lo < a) s -= M[lo++ * NB + b];
      F[k * NB + b] = (M[k * NB + b] - s / (hi - lo)) / 0.5;
    }
  }
  return F;
}
function decodeAudio(video, ff) {
  return new Promise((res, rej) => {
    const p = spawn(ff, ['-hide_banner', '-loglevel', 'error', '-i', video, '-map', '0:a:0', '-ac', '2', '-ar', String(SR), '-f', 's16le', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const S = new MelStream(); let err = '', bad = null;
    p.stdout.on('data', d => { try { S.push(d); } catch (e) { bad = e; p.kill(); } }); p.stderr.on('data', d => { err += d; }); p.on('error', rej);
    p.on('close', c => { if (bad) return rej(bad); const r = S.done(); if (!r.n) return rej(new Error('音声がありません: ' + err.trim().slice(0, 200))); res({ n: r.n, F: normMel(r) }); });
  });
}

// ───────────────────────── 学習した係数 ─────────────────────────
const f32 = s => { const b = Buffer.from(s, 'base64'); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };
const i16 = s => { const b = Buffer.from(s, 'base64'); return new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };
function unpack(j) {
  const net = L => L.map(m => ({ d: m.d, h: m.h, k: m.k, W1: f32(m.W1), b1: f32(m.b1), W2: f32(m.W2), b2: f32(m.b2) }));
  const gb = g => ({ K: g.K, b: g.b, nt: g.nt, roots: i16(g.sizes), F: i16(g.f), V: f32(g.v), L: i16(g.l) });
  const set = s => s && { hit: gb(s.hit), side: gb(s.side), cls: gb(s.cls), dp: s.dp };
  return { classes: j.classes, audio: { hit: net(j.audio.hit), cls: net(j.audio.cls) }, a: set(j.a), v: set(j.v), meta: j.meta };
}
let cached;                                                // 同梱の係数は 1 回だけ読む。無ければ null（仕上げを掛けない）
function loadModel(file) {                                          // RALLYMODEL=<係数.json> で差し替え（録画を抜いて学習した係数で採点するため）
  const get = f => unpack(JSON.parse(fs.readFileSync(f, 'utf8'))); if (file) return get(file);
  if (cached === undefined) { const e = process.env.RALLYMODEL || '', f = /\.json$/i.test(e) ? e : path.join(__dirname, 'rally-model.json'); cached = fs.existsSync(f) ? get(f) : null; }
  return cached;
}
// 時刻の窓を 2 コマおき・帯を 2 本ずつ平均して並べたものを入力にする小さなネットワーク
function netOut(m, F, n, k, lo, hi, h, out) {
  const { d, h: nh, W1, b1, W2, b2 } = m; h.set(b1); let c = 0;
  for (let j = lo; j < hi; j += 2) {
    const o = Math.min(n - 1, Math.max(0, k + j)) * NB;
    for (let b = 0; b < NB; b += 2, c++) { const v = (F[o + b] + F[o + b + 1]) / 2; if (v) { const w = c * nh; for (let i = 0; i < nh; i++) h[i] += v * W1[w + i]; } }
  }
  if (c !== d) throw new Error('rally-model: 入力の数が合わない');
  for (let q = 0; q < m.k; q++) out[q] = b2[q];
  for (let i = 0; i < nh; i++) if (h[i] > 0) for (let q = 0; q < m.k; q++) out[q] += h[i] * W2[i * m.k + q];
}
function hitZ(model, A, k0, k1, step = 1, nets = model.audio.hit) {
  const n = Math.max(0, Math.ceil((k1 - k0) / step)), z = new Float32Array(n), h = new Float64Array(nets[0].h), o = [0];
  for (let i = 0; i < n; i++) { let s = 0; for (const m of nets) { netOut(m, A.F, A.n, k0 + i * step, -16, 32, h, o); s += o[0]; } z[i] = s / nets.length; }
  return z;
}
function clsP(model, A, t) {                               // その時刻の音の球種の確率
  const nets = model.audio.cls, h = new Float64Array(nets[0].h), K = nets[0].k, o = new Array(K), P = new Array(K).fill(0), k = ctr(t);
  for (const m of nets) { netOut(m, A.F, A.n, k, -10, 50, h, o); const mx = Math.max(...o); let s = 0; const e = o.map(v => Math.exp(v - mx)); for (const v of e) s += v; for (let q = 0; q < K; q++) P[q] += e[q] / s / nets.length; }
  return P;
}
function gbRaw(g, x) {
  const o = g.b.map(v => v * 1), K = g.K; let base = 0;
  for (let t = 0; t < g.nt; t++) { let i = base; while (g.F[i] >= 0) i = base + g.L[i] + (x[g.F[i]] <= g.V[i] ? 0 : 1); o[t % K] += g.V[i]; base += g.roots[t]; }
  return o;
}

// ───────────────────────── 音ずれ ─────────────────────────
// 映像から取った打点（今までの解析の rally）と、音の打点らしさを重ね、どれだけずらすと最も合うかを ±30 秒で調べる。
// 録画によっては音声が 10 秒ほど遅れて入っている（2026-09-06 の 2 本）。0 秒を優先し、はっきり勝つときだけずらす。
// どこにも合わなければ（打球音が入っていない録画）音は使わない
const LST = 2;
function lagCurve(model, A) {                              // 録画全体の「打点の音らしさ」（2 コマおき・少しならす）
  const st = LST, z = hitZ(model, A, 0, A.n, st, model.audio.hit.slice(0, 1)), n = z.length, g = new Float64Array(n), W = 3;
  const w = []; for (let i = -W; i <= W; i++) w.push(0.5 + 0.5 * Math.cos(Math.PI * i / (W + 1)));
  const sw = w.reduce((a, b) => a + b); for (let i = 0; i < n; i++) z[i] = 1 / (1 + Math.exp(-z[i]));
  for (let i = 0; i < n; i++) { let s = 0; for (let j = -W; j <= W; j++) s += z[Math.min(n - 1, Math.max(0, i + j))] * w[j + W]; g[i] = s / sw; }
  return g;
}
function audioLag(model, A, hits, g = lagCurve(model, A)) {
  const st = LST, n = g.length, K = hits.map(t => Math.round(ctr(t) / st)), R = 1500, S = new Float64Array(2 * R + 1);
  for (let l = -R; l <= R; l++) { let s = 0; for (const k of K) s += g[Math.min(n - 1, Math.max(0, k + l))]; S[l + R] = s / Math.max(1, K.length); }
  let mean = 0; for (const v of S) mean += v; mean /= S.length; let sd = 0; for (const v of S) sd += (v - mean) ** 2; sd = Math.sqrt(sd / S.length) + 1e-9;
  let j = 0; for (let i = 0; i < S.length; i++) if (S[i] > S[j]) j = i;
  let zero = 0; for (let l = -5; l <= 5; l++) zero = Math.max(zero, S[l + R]);
  let next = 0; for (let i = 0; i < S.length; i++) if (Math.abs(i - j) > 20) next = Math.max(next, S[i]);
  const o = { hits: K.length, best: S[j], at: (j - R) * st * HOP / SR, next, zero, mean, sd, zZero: (zero - mean) / sd, zBest: (S[j] - mean) / sd };
  if (o.zZero >= 3 && zero >= 0.75 * o.best) o.lag = 0;
  else if (o.zBest >= 4.5 && o.best >= 1.2 * next && zero < 0.65 * o.best && K.length >= 15) o.lag = (j - R) * st;   // コマ
  else if (o.zZero >= 3) o.lag = 0;
  else o.lag = null;
  return o;
}
function shifted(A, lag) { return lag ? { n: A.n - Math.max(0, lag), F: lag > 0 ? A.F.subarray(lag * NB) : (() => { const F = new Float32Array((A.n - lag) * NB); F.set(A.F, -lag * NB); return F; })() } : A; }

// ───────────────────────── 動いた画素の色の票 ─────────────────────────
// 960x540 の解析とは別に、384x216・12fps で読み直す。カメラの動きを床の面で打ち消し、前後のコマの同じ場所を背景として、
// 画素の変化を「背景に筋の色が α だけ混ざった」とみなして色を逆算する。床の色に引きずられずに筋の色が読める
const VW = 384, VH = 216, VFPS = 12, XV = 960, YV = -651, KK = 2.796e-4, QS = 1920 / VW;
const PAL = [[242, 120, 28], [246, 168, 56], [234, 75, 60], [118, 194, 250], [55, 148, 238], [75, 95, 235], [213, 80, 245], [244, 133, 243], [130, 65, 235], [216, 196, 68], [231, 223, 122], [201, 205, 200], [228, 229, 230], [0, 8, 2]];
const NP = PAL.length, NK = NP + 3, NT = 13, NC = 144;     // 票 = 筋の色 14（最後の 1 つは黒）＋床の明るさの変化・別の床の色への入れ替わり・どれでもない
function camsAt(r, T) {
  const c = (r.cams || []).filter(x => x.ok !== false).sort((a, b) => a.t - b.t); if (!c.length) return null;
  let j = 0;
  return T.map(t => {
    while (j < c.length && c[j].t < t) j++; const b = c[Math.min(j, c.length - 1)], a = c[Math.max(0, j - 1)], w = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
    return { c0: a.c0 + (b.c0 - a.c0) * w, c1: a.c1 + (b.c1 - a.c1) * w, Xc: a.Xc + (b.Xc - a.Xc) * w, near: Math.min(Math.abs(a.t - t), Math.abs(b.t - t)) };
  });
}
function warp(a, b, out) {                                 // a の画面の各画素が、b の画面のどの画素か（床の面で）。外なら -1
  for (let i = 0; i < VH; i++) {
    const u = (i + 0.5) * QS - YV, Z = (1 / u - a.c0) / a.c1; let d = b.c0 + b.c1 * Z; if (Math.abs(d) < 1e-6) d = 1e-6;
    const u2 = 1 / d, y = Math.round((u2 + YV) / QS - 0.5), o = i * VW; if (!(y >= 0 && y < VH)) { out.fill(-1, o, o + VW); continue; }
    const s = (KK / a.c1) / u * u2 * b.c1 / KK, x0 = (XV + (a.Xc - b.Xc) * u2 * b.c1 / KK - XV * s) / QS - 0.5;
    for (let j = 0; j < VW; j++) { const x = Math.round(x0 + (j + 0.5) * s); out[o + j] = x >= 0 && x < VW ? y * VW + x : -1; }
  }
}
function grab(video, t0, t1, ff) {
  return new Promise((res, rej) => {
    const p = spawn(ff, ['-hide_banner', '-loglevel', 'error', '-ss', String(Math.max(0, t0)), '-t', String(t1 - t0), '-i', video, '-an', '-vf', `fps=${VFPS},scale=${VW}:${VH}:flags=area`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const L = []; let err = ''; p.stdout.on('data', d => L.push(d)); p.stderr.on('data', d => { err += d; }); p.on('error', rej);
    p.on('close', c => { if (c) return rej(new Error('ffmpeg: ' + err.trim().slice(0, 200))); res(Buffer.concat(L)); });
  });
}
function bgColors(P, n) {                                  // 背景の代表色（k-means・初めの中心は明るさの順に等間隔 = 毎回同じ結果）
  const st = Math.max(1, Math.floor(n / 6000)), X = []; for (let i = 0; i < n && X.length < 6000; i += st) X.push([P[i * 6 + 3], P[i * 6 + 4], P[i * 6 + 5]]);
  const s = X.map((_, i) => i).sort((a, b) => (X[a][0] + X[a][1] + X[a][2]) - (X[b][0] + X[b][1] + X[b][2]) || a - b), K = 6;
  const C = Array.from({ length: K }, (_, k) => X[s[Math.floor((k + 0.5) / K * s.length)]].slice()); let c;
  for (let it = 0; it < 10; it++) {
    const S = C.map(() => [0, 0, 0]); c = new Array(K).fill(0);
    for (const x of X) { let b = 0, bd = 1e9; for (let k = 0; k < K; k++) { const d = (x[0] - C[k][0]) ** 2 + (x[1] - C[k][1]) ** 2 + (x[2] - C[k][2]) ** 2; if (d < bd) { bd = d; b = k; } } c[b]++; for (let q = 0; q < 3; q++) S[b][q] += x[q]; }
    for (let k = 0; k < K; k++) if (c[k] > 5) for (let q = 0; q < 3; q++) C[k][q] = S[k][q] / c[k];
  }
  return C.filter((_, k) => c[k] / X.length > 0.04);
}
function band(L, t, mask) {                                // 球の通り道（直前 0.32 秒）のまわり 15px の帯
  mask.fill(0); let any = false; const R = 7.5;
  const seg = (ax, ay, bx, by) => {
    any = true; const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
    for (let y = Math.max(0, Math.floor(Math.min(ay, by) - R)); y <= Math.min(VH - 1, Math.ceil(Math.max(ay, by) + R)); y++)
      for (let x = Math.max(0, Math.floor(Math.min(ax, bx) - R)); x <= Math.min(VW - 1, Math.ceil(Math.max(ax, bx) + R)); x++) {
        const k = l ? Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / l)) : 0; if ((x - ax - k * dx) ** 2 + (y - ay - k * dy) ** 2 <= R * R) mask[y * VW + x] = 1;
      }
  };
  for (const s of L) { const q = s.filter(p => p[0] >= t - 0.32 && p[0] <= t + 0.03); if (q.length === 1) seg(q[0][1], q[0][2], q[0][1], q[0][2]); for (let i = 1; i < q.length; i++) seg(q[i - 1][1], q[i - 1][2], q[i][1], q[i][2]); }
  return any;
}
function votesFrom(buf, r, t0) {
  const n = Math.floor(buf.length / (VW * VH * 3)), T = Array.from({ length: n }, (_, i) => t0 + i / VFPS), V = new Float32Array(n * NC * NK), Q = new Float32Array(n * 3 * NK);
  const C = camsAt(r, T); if (!C) return { T, V, Q };
  const np = VW * VH, ix = [0, 1, 2, 3].map(() => new Int32Array(np)), good = i => i >= 0 && i < n && C[i].near < 0.6;
  // 1) 動いた画素を集める（差 3・背景 3 の 6 つ組）
  let cap = 1 << 18, P = new Int16Array(cap * 6), I = new Int32Array(cap), S = new Int32Array(cap), m = 0;
  for (let i = 0; i < n; i++) {
    const J = [-7, -4, 4, 7].map(o => good(i + o) ? i + o : -1); if (C[i].near > 0.6 || J.filter(j => j >= 0).length < 3) continue;
    const q = J.indexOf(-1); if (q >= 0) { const alt = (q < 2 ? [-5, -3] : [3, 5]).map(o => i + o).filter(j => good(j) && !J.includes(j)); J[q] = alt.length ? alt[0] : J[q ^ 1]; }
    for (let k = 0; k < 4; k++) warp(C[i], C[J[k]], ix[k]);
    const o0 = i * np * 3, oj = J.map(j => j * np * 3);
    if (m + np > cap) { cap = Math.max(cap * 2, m + np); const a = new Int16Array(cap * 6); a.set(P.subarray(0, m * 6)); P = a; const b = new Int32Array(cap); b.set(I.subarray(0, m)); I = b; const c = new Int32Array(cap); c.set(S.subarray(0, m)); S = c; }
    for (let p = 0; p < np; p++) {
      const a = ix[0][p], b = ix[1][p], c = ix[2][p], d = ix[3][p]; if (a < 0 || b < 0 || c < 0 || d < 0) continue;
      let sp = 0, mx = 0; const w = m * 6;
      for (let ch = 0; ch < 3; ch++) {
        const v0 = buf[oj[0] + a * 3 + ch], v1 = buf[oj[1] + b * 3 + ch], v2 = buf[oj[2] + c * 3 + ch], v3 = buf[oj[3] + d * 3 + ch];
        const lo = Math.min(v0, v1, v2, v3), hi = Math.max(v0, v1, v2, v3), bg = (v0 + v1 + v2 + v3 - lo - hi) >> 1, D = buf[o0 + p * 3 + ch] - bg;
        sp = Math.max(sp, Math.min(bg - lo, hi - bg)); mx = Math.max(mx, Math.abs(D)); P[w + ch] = D; P[w + 3 + ch] = bg;
      }
      if (mx > 14 && mx > 1.6 * sp) { I[m] = i; S[m++] = p; }
    }
  }
  if (m < 200) return { T, V, Q };
  // 2) 1 画素ずつ、どの色が混ざったかの重みを配る
  const BG = bgColors(P, m), ny = r.net ? (r.net.y0 + r.net.y1) / 2 * VH / 540 : 85, E = new Float64Array(NK), mask = new Uint8Array(np);
  const L = (r.segPts || []).map(s => s.pts.map(a => [a.t, a.x * VW / 960, a.y * VH / 540])); if (r.farBall) for (const tr of r.farBall.tracks || []) L.push(tr.pts.map(a => [a[0], a[1] * VW / 1920, a[2] * VH / 1080]));
  let cur = -1, has = false;
  for (let e = 0; e < m; e++) {
    const i = I[e], p = S[e], w = e * 6, d0 = P[w], d1 = P[w + 1], d2 = P[w + 2], b0 = P[w + 3], b1 = P[w + 4], b2 = P[w + 5];
    if (i !== cur) { cur = i; has = band(L, T[i], mask); }
    let lo = 484;
    for (let k = 0; k < NP; k++) {
      const v0 = PAL[k][0] - b0, v1 = PAL[k][1] - b1, v2 = PAL[k][2] - b2, al = Math.min(1, Math.max(0, (d0 * v0 + d1 * v1 + d2 * v2) / (v0 * v0 + v1 * v1 + v2 * v2 + 1)));
      const x = (d0 - al * v0) ** 2 + (d1 - al * v1) ** 2 + (d2 - al * v2) ** 2; E[k] = x; if (x < lo) lo = x;
    }
    const al = Math.min(1.2, Math.max(-0.7, (d0 * b0 + d1 * b1 + d2 * b2) / (b0 * b0 + b1 * b1 + b2 * b2 + 1))); E[NP] = (d0 - al * b0) ** 2 + (d1 - al * b1) ** 2 + (d2 - al * b2) ** 2;
    let q = 1e9; for (const c of BG) q = Math.min(q, (b0 + d0 - c[0]) ** 2 + (b1 + d1 - c[1]) ** 2 + (b2 + d2 - c[2]) ** 2);
    E[NP + 1] = q; E[NP + 2] = 484; lo = Math.min(lo, E[NP], q);
    const mm = Math.max(Math.abs(d0), Math.abs(d1), Math.abs(d2)), s2 = 2 * (144 + (0.12 * mm) ** 2); let sum = 0;
    for (let k = 0; k < NK; k++) { const x = (E[k] - lo) / s2; sum += E[k] = x > 30 ? 0 : Math.exp(-x); }
    const g = Math.min(mm, 80) / 80 / sum, y = (p / VW) | 0, x = p - y * VW, vo = (i * NC + ((y / 24) | 0) * 16 + ((x / 24) | 0)) * NK;
    for (let k = 0; k < NK; k++) V[vo + k] += E[k] * g;
    if (has && mask[p]) { const qo = (i * 3 + (y < ny - 6 ? 0 : y < ny + 14 ? 1 : 2)) * NK; for (let k = 0; k < NK; k++) Q[qo + k] += E[k] * g; }
  }
  return { T, V, Q };
}
async function votes(video, r, ff) { const t0 = Math.max(0, r.t0 - 0.7); return votesFrom(await grab(video, t0, r.t1 + 1.5, ff), r, t0); }
// 票をファイルに置く・読む（コマ数 int32 → 時刻・V・Q を float32 で並べる）
function saveVotes(file, v) { const n = Buffer.alloc(4); n.writeInt32LE(v.T.length); fs.writeFileSync(file, Buffer.concat([n, ...[Float32Array.from(v.T), v.V, v.Q].map(x => Buffer.from(x.buffer, x.byteOffset, x.byteLength))])); }
function loadVotes(file) {
  const b = fs.readFileSync(file), n = b.readInt32LE(0), x = new Float32Array(b.buffer.slice(b.byteOffset + 4, b.byteOffset + b.length)), k = n + n * NC * NK;
  return { T: Array.from(x.subarray(0, n)), V: x.subarray(n, k), Q: x.subarray(k) };
}

// ───────────────────────── 手がかり（候補ごと） ─────────────────────────
const lex = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
const near = (ts, t) => { let j = -1, d = Infinity; for (let i = 0; i < ts.length; i++) { const e = Math.abs(ts[i] - t); if (e < d) { d = e; j = i; } } return j >= 0 && d <= 9 ? [ts[j] - t, j] : [9, -1]; };
const mean = a => { let s = 0; for (const v of a) s += v; return s / a.length; };
function prep(r) {
  const q = {}, ra = r.rally || [];
  for (const s of ['me', 'opp']) {
    const o = q[s] = { ra: ra.filter(h => h.side === s), sh: (r.shots || []).filter(h => h.side === s), ev: (r.events || []).filter(e => e.kind === 'hit' && e.side === s), bo: (r.events || []).filter(e => e.kind === 'bounce' && e.side === s), fl: (r.flash || []).filter(e => e.side === s) };
    o.Tra = o.ra.map(h => h.t); o.Tsh = o.sh.map(h => h.t0); o.Tev = o.ev.map(h => h.t); o.Tbo = o.bo.map(h => h.t); o.Tfl = o.fl.map(h => h.t);
  }
  q.run = r.trailRuns || [];
  q.B = (r.segPts || []).flatMap(s => s.pts.map(a => [a.t, a.y, a.x])).sort(lex);
  q.bl = (r.trailLog || []).flatMap(f => f.blobs.map(b => ({ t: f.t, side: b.side })));
  q.FR = q.run.flatMap(u => u.frames.map(f => [f.t, f.cy, f.ty, f.n, (u.dy || 0) > 0 ? 1 : -1])).sort(lex);
  q.FA = r.farBall ? (r.farBall.tracks || []).flatMap(tr => tr.pts.map(a => [a[0], a[2] * 0.5])).sort(lex) : [];
  q.mk = (r.markers || []).map(m => [m.t0, m.y]);
  q.ny = r.net ? (r.net.y0 + r.net.y1) / 2 : 240; q.ra = ra;
  return q;
}
const cut = (A, a, b) => { let i = 0; while (i < A.length && A[i][0] < a) i++; let j = i; while (j < A.length && A[j][0] <= b) j++; return A.slice(i, j); };   // 時刻順の並びから窓を切る
function slope(A, a, b) {                                  // [傾き, 平均の高さ, 点の数]。4 点未満は [0, -1, 0]
  const m = cut(A, a, b); if (m.length < 4) return [0, -1, 0];
  const mt = mean(m.map(p => p[0])), my = mean(m.map(p => p[1])); let xy = 0, xx = 0; for (const p of m) { xy += (p[0] - mt) * (p[1] - my); xx += (p[0] - mt) ** 2; }
  return [xy / Math.max(xx, 1e-6), my, m.length];
}
// 候補の時刻: 音の山（弱いものまで）＋今までの解析の打
function candsAudio(r, Z) {
  const c = [], lo = r.t0 - 0.05, hi = r.t1 + 0.05, o = Z.z.map((_, i) => i); o.sort((a, b) => Z.z[b] - Z.z[a]);
  for (const i of o) { if (Z.z[i] < -4.5) break; const t = Z.t[i]; if (t >= lo && t <= hi && c.every(u => Math.abs(t - u) >= 0.1)) c.push(t); }
  for (const h of r.rally || []) if (c.every(u => Math.abs(h.t - u) > 0.12)) c.push(h.t);
  return c.sort((a, b) => a - b);
}
// 音なし: 今までの解析の打・閃光・軌跡の折れ・スイング・筋の始まり・バウンド
function candsVisual(r) {
  const c = [], ev = r.events || [], L = [(r.rally || []).map(h => h.t), (r.flash || []).map(e => e.t), ev.filter(e => e.kind === 'hit').map(e => e.t), (r.shots || []).map(h => h.t0), (r.trailRuns || []).filter(u => u.n >= 4).map(u => u.t0), ev.filter(e => e.kind !== 'hit').map(e => e.t)];
  for (const l of L) for (const t of l) if (t >= r.t0 - 0.05 && t <= r.t1 + 0.05 && c.every(u => Math.abs(t - u) > 0.12)) c.push(t);
  return c.sort((a, b) => a - b);
}
// 打か・どちらの側か の手がかり（114 個）。Z = {t[], z[]}（音の打点らしさ）・音なしは null
function hitFeats(r, T, Z, q = prep(r)) {
  const zt = Z ? Z.t : [], zz = Z ? Z.z : [], ny = q.ny, zmax = (a, b) => { let m = -8, any = false; for (let i = 0; i < zt.length; i++) if (zt[i] >= a && zt[i] <= b && (!any || zz[i] > m)) { m = zz[i]; any = true; } return m; };
  const side = [], zc = [];
  for (const t of T) {
    const za = [zmax(t - 0.03, t + 0.03), zmax(t - 0.1, t + 0.1), zmax(t - 0.45, t - 0.12), zmax(t + 0.12, t + 0.45)]; zc.push(za[1]);
    const run = [];
    for (const [a, b] of [[0.02, 0.45], [-0.45, -0.02]]) {
      let best = [0, 0, 0];
      for (const u of q.run) { const fr = u.frames.filter(f => f.t >= t + a && f.t <= t + b); if (fr.length >= 3 && fr.length > best[0]) { const e = fr[fr.length - 1]; best = [fr.length, (e.cy - fr[0].cy) / Math.max(0.03, e.t - fr[0].t), mean(fr.map(f => f.n))]; } }
      run.push(...best);
    }
    const s1 = slope(q.B, t + 0.03, t + 0.35), s0 = slope(q.B, t - 0.35, t - 0.03), row = {};
    for (const s of ['me', 'opp']) {
      const g = s === 'opp' ? 1 : -1, o = s === 'opp' ? 'me' : 'opp', f = za.slice();
      for (const S of [s, o]) {
        const Q = q[S]; let [d, i] = near(Q.Tra, t); f.push(d, i < 0 ? -1 : Q.ra[i].src === 'trail' ? 1 : Q.ra[i].src === 'track' ? 2 : 3);
        [d, i] = near(Q.Tsh, t); f.push(d, i >= 0 ? Q.sh[i].n : 0, i >= 0 ? Q.sh[i].disp : 0);
        [d, i] = near(Q.Tev, t); f.push(d, i >= 0 ? Q.ev[i].qc || 0 : -1, near(Q.Tfl, t)[0]);
        let a = 9, b = 9; for (const u of Q.Tbo) { if (u < t) a = Math.min(a, t - u); if (u > t) b = Math.min(b, u - t); } f.push(a, b);
      }
      f.push(run[0], run[1] * g, run[2], run[3], run[4] * g, run[5], s1[0] * g, s1[1], s1[2], s0[0] * g, s0[1], s0[2]);
      let a = 0, b = 0, c = 0, e = 0; for (const x of q.bl) { if (x.t >= t && x.t <= t + 0.3) { if (x.side === s) a++; if (x.side === o) b++; } if (x.t >= t - 0.3 && x.t < t) { if (x.side === s) c++; if (x.side === o) e++; } }
      f.push(a, b, c, e, g, t - r.t0, r.t1 - t); row[s] = f;
    }
    side.push(row);
  }
  const st = T.filter((_, i) => zc[i] > 0.5);              // 強い音の山。前後の山までの間で球の向きを見る
  return T.map((t, i) => {
    let tp = -Infinity, tn = Infinity; for (const u of st) { if (u < t - 0.12) tp = Math.max(tp, u); if (u > t + 0.12) tn = Math.min(tn, u); }
    tp = Math.max(tp > -Infinity ? tp : t - 1.2, t - 1.4); tn = Math.min(tn < Infinity ? tn : t + 1.2, t + 1.4); const f = [t - tp, tn - t];
    for (const [lo, hi] of [[t + 0.02, tn - 0.02], [tp + 0.02, t - 0.02]]) {
      let s = slope(q.B, lo, hi); f.push(s[0], s[2] ? s[1] - ny : 0, s[2]);
      const y = cut(q.B, lo, hi).map(p => p[1]); f.push(y.length ? mean(y.slice(0, 3)) - ny : 0, y.length ? mean(y.slice(-3)) - ny : 0);
      const g = cut(q.FR, lo, hi); f.push(g.length); if (g.length) f.push(mean(g.map(x => x[4])), mean(g.slice(0, 3).map(x => x[1])) - ny, mean(g.slice(-3).map(x => x[1])) - ny, Math.max(...g.map(x => x[3]))); else f.push(0, 0, 0, 0);
      s = slope(q.FA, lo, hi); f.push(s[0], s[2] ? s[1] - ny : 0, s[2]);
      const m = q.mk.find(k => k[0] >= lo && k[0] <= hi); f.push(m ? m[1] - ny : 0);
    }
    const y = cut(q.B, t - 0.07, t + 0.07), z = cut(q.FR, t - 0.07, t + 0.07); f.push(y.length ? mean(y.map(p => p[1])) - ny : 0, z.length ? mean(z.map(p => p[2])) - ny : 0);
    return Float32Array.from([...side[i].me, ...side[i].opp.slice(4), ...f]);
  });
}
// 球種の手がかり。seq = [{t, side}]。P = 音の球種の確率（無ければ null = その 9 個を外す）
function clsFeats(r, seq, V, P, q = prep(r)) {
  const D = V && voteCtx(V, q, r);
  return seq.map(({ t, side: sd }, i) => {
    const g = sd === 'opp' ? 1 : -1, tp = i ? seq[i - 1].t : t - 2, tn = i + 1 < seq.length ? seq[i + 1].t : t + 2, ny = q.ny;
    const f = [g, Math.min(t - tp, 3), Math.min(tn - t, 3), +(i === 0), +(i === 1), +(i + 1 === seq.length)];
    for (const same of [true, false]) {
      let h = null; for (const x of q.ra) if (Math.abs(x.t - t) <= 0.4 && (x.side === sd) === same && (!h || Math.abs(x.t - t) < Math.abs(h.t - t))) h = x;
      if (h) f.push(h.t - t, { trail: 1, track: 2, flash: 3, banner: 4 }[h.src] || 5, h.n || 0, h.nMax || 0, h.disp || 0, h.S || 0, h.apex || 0, h.apexTrail || 0, h.suspect ? 1 : 0); else f.push(9, 0, 0, 0, 0, 0, 0, 0, 0);
    }
    let y = cut(q.B, t, Math.min(tn, t + 2.5)).map(p => p[1]); f.push(y.length ? Math.min(...y) - ny : 0, y.length ? Math.max(...y) - ny : 0, y.length);
    const s = slope(q.B, t + 0.02, Math.min(tn, t + 0.3)); f.push(s[0] * g, s[2]);
    y = cut(q.B, tp, t).map(p => p[1]); f.push(y.length ? Math.min(...y) - ny : 0, y.length);
    f.push(Math.abs(near(q[sd].Tfl, t)[0]));
    let b = q.mk.filter(u => u[0] > t + 0.1 && u[0] < tn); f.push(b.length, b.length ? b[0][1] - ny : 0);
    b = q.mk.filter(u => u[0] > tp + 0.1 && u[0] < t); f.push(b.length, b.length ? t - b[b.length - 1][0] : 9);
    f.push(near(q[sd].Tev, t)[0]); const w = q[sd].Tbo.filter(u => u > tp && u < t); f.push(w.length ? t - w[w.length - 1] : 9);
    const c = voteFeats(D, t, sd, tp, tn), a = P ? P[i].map(v => Math.log(v + 1e-4)) : [];
    return Float32Array.from([...f, ...c, ...a]);           // 音の列は最後に置く = 音なし版は後ろを切るだけ
  });
}
const WIN = [[0.02, 0.18], [0.1, 0.35], [0.3, 0.7]];
function voteCtx({ T, V, Q }, q, r) {
  const P = q.B.map(p => [p[0], p[2], p[1]]); if (r.farBall) for (const tr of r.farBall.tracks || []) for (const a of tr.pts) P.push([a[0], a[1] * 0.5, a[2] * 0.5]); P.sort(lex);
  const M = new Uint8Array(T.length * NC), ny = r.net ? q.ny / 60 : 3, cl = (v, m) => Math.min(m, Math.max(0, Math.floor(v / 60)));
  T.forEach((t, i) => { for (const [, x, y] of cut(P, t - 0.15, t + 0.02)) for (const dx of [-18, 18]) for (const dy of [-18, 18]) M[i * NC + cl(y + dy, 8) * 16 + cl(x + dx, 15)] = 1; });
  return { T, V, Q, M, far: Array.from({ length: NC }, (_, c) => Math.floor(c / 16) <= ny), mid: Array.from({ length: NC }, (_, c) => Math.abs(Math.floor(c / 16) + 0.5 - ny) <= 1.5) };
}
function share(H, out) { let m = 0, n = 0; for (let k = 0; k < NK; k++) { n += H[k]; if (k < NT) m += H[k]; } for (let k = 0; k < NK; k++) out.push(k < NT ? H[k] / (m + 2) : H[k] / (n + 3)); out.push(Math.log(m + 0.3)); }
function voteFeats(D, t, sd, tp, tn) {
  const NW = NK + 1, out = []; if (!D) return new Array((WIN.length * 7 + 2) * NW).fill(0);
  const { T, V, Q, M, far, mid } = D, idx = (a, b) => { const o = []; for (let i = 0; i < T.length; i++) if (T[i] >= a - 0.01 && T[i] <= b) o.push(i); return o; };
  const avg = (A, nc, I, mask) => { const S = new Float64Array(nc * NK); for (const i of I) for (let c = 0; c < nc; c++) if (!mask || mask[i * nc + c]) for (let k = 0; k < NK; k++) S[c * NK + k] += A[(i * nc + c) * NK + k]; if (I.length) for (let j = 0; j < S.length; j++) S[j] /= I.length; return S; };
  const tot = (S, nc, ok) => { const H = new Float64Array(NK); for (let c = 0; c < nc; c++) if (!ok || ok(c)) for (let k = 0; k < NK; k++) H[k] += S[c * NK + k]; return H; };
  const i0 = idx(Math.max(tp + 0.05, t - 0.4), t - 0.06), pre = avg(V, NC, i0), q0 = avg(Q, 3, i0), back = c => (sd === 'me') === far[c];
  for (const [a, b] of WIN) {
    const I = idx(t + a, Math.min(tn - 0.03, t + b)); if (!I.length) { for (let j = 0; j < 7 * NW; j++) out.push(0); continue; }
    const S = avg(V, NC, I), U = S.map((v, j) => Math.max(0, v - pre[j])), q = avg(Q, 3, I), any = c => I.some(i => M[i * NC + c]);
    share(tot(S, NC), out); share(tot(S, NC, back), out); share(tot(S, NC, c => mid[c]), out); share(tot(U, NC), out); share(tot(U, NC, any), out); share(tot(q, 3), out); share(tot(q, 3, sd === 'me' ? c => c < 2 : c => c > 0), out);
  }
  share(tot(pre, NC), out); share(tot(q0, 3), out); return out;
}

// ───────────────────────── 並びを選ぶ（動的計画法） ─────────────────────────
const lsig = x => x > 0 ? -Math.log1p(Math.exp(-x)) : x - Math.log1p(Math.exp(x));
function chooseSeq(T, hit, side, o, first = null) {   // first: 最初の打（サーブ）の側が分かっているとき。違う側から始まる並びを避ける
  const K = []; T.forEach((t, i) => { const s = side[i] * o.ss; K.push({ t, side: 'me', v: hit[i] + lsig(-s) + o.bias }, { t, side: 'opp', v: hit[i] + lsig(s) + o.bias }); });
  const n = K.length, f = K.map(k => first && k.side !== first ? k.v - SERVE_COST : k.v), b = new Array(n).fill(-1);
  for (let j = 0; j < n; j++) for (let i = j - 1; i >= 0; i--) {
    const g = K[j].t - K[i].t; if (g > 6) break; if (g < 0.17) continue;
    let c = g < 0.3 ? 1.5 : 0;
    if (K[i].side === K[j].side) c += g < 1.2 ? o.same : g < 2.2 ? o.same * 0.75 : o.same * 0.5; else if (g > 1.9) c += o.skip * (g - 1.9);
    if (f[i] + K[j].v - c > f[j]) { f[j] = f[i] + K[j].v - c; b[j] = i; }
  }
  let j = -1; for (let i = 0; i < n; i++) if (f[i] > 0 && (j < 0 || f[i] > f[j])) j = i;
  const out = []; for (; j >= 0; j = b[j]) out.push({ t: K[j].t, side: K[j].side }); return out.reverse();
}

// ───────────────────────── サーブの順番 ─────────────────────────
// この得点の付け方（7 点先取・デュースあり）では、サーブは最初の 1 点だけ片方、そのあとは 2 点ずつ交代する。だから、どちらの側のサーブかは得点の合計で決まる。
// serveTurns(points) → ポイントごとの { m: 何試合目か, turn: 0 = その試合の最初のサーブと同じ側 / 1 = 反対側 / null = 分からない }
const SERVE_COST = 8, SERVE_LEAD = 3, SERVE_RATE = 2 / 3;
function serveTurns(points) {
  let m = -1, k = null; return points.map(p => {
    const s = String(p.scoreBefore || ''), n = /^(\d+) - (\d+)$/.exec(s), was = k;
    if (n) k = +n[1] + +n[2];
    else { const adv = /Adv/.test(s), deuce = /デュース/.test(s); k = !adv && !deuce ? null : was == null ? null : Math.max(12, was + 1); if (k != null && k % 2 !== (adv ? 1 : 0)) k++; }   // デュースは合計が偶数、アドバンテージは奇数
    if (m < 0 || (n && (was == null || k <= was))) m++;                             // 得点の合計が戻ったら次の試合
    return { m, turn: k == null ? null : ((k + 1) >> 1) % 2 };
  });
}
// firsts[i] = そのポイントの最初の打の側（無ければ null）。試合ごとの多数決で最初のサーブの側を決め、順番と合わないポイントだけ { i: 正しい側 } で返す
function serveFix(points, firsts) {
  const T = serveTurns(points), V = new Map(), out = {}, other = { me: 'opp', opp: 'me' };
  T.forEach(({ m, turn }, i) => { if (turn == null || !firsts[i]) return; const v = V.get(m) || V.set(m, { me: 0, opp: 0 }).get(m); v[turn ? other[firsts[i]] : firsts[i]]++; });
  T.forEach(({ m, turn }, i) => {
    const v = V.get(m); if (turn == null || !firsts[i] || !v) return; const a = v.me > v.opp ? 'me' : 'opp', n = v.me + v.opp;
    if (2 * v[a] - n < SERVE_LEAD || v[a] < n * SERVE_RATE) return;                             // 票が少ない・割れている試合では使わない
    const side = turn ? other[a] : a; if (side !== firsts[i]) out[i] = side;
  });
  return out;
}

// ───────────────────────── まとめ ─────────────────────────
function pointAudio(model, A, r) { const k0 = Math.max(0, ctr(r.t0 - 1)), k1 = Math.max(k0, ctr(r.t1 + 1)), z = Array.from(hitZ(model, A, k0, k1)); return { z, t: z.map((_, i) => tof(k0 + i)) }; }
function sequence(model, r, A, q = prep(r), first = null) {
  const Z = A && pointAudio(model, A, r), S = A ? model.a : model.v, T = A ? candsAudio(r, Z) : candsVisual(r); if (!T.length) return [];
  const X = hitFeats(r, T, Z, q); return chooseSeq(T, X.map(x => gbRaw(S.hit, x)[0]), X.map(x => gbRaw(S.side, x)[0]), S.dp, first);
}
// 1 ポイントの新しい rally を作る。A = 音（ずれを直したもの）か null。V = votes() の結果。noFever = フィーバーはバナーで決めるので選ばない
// 着弾は fuse と同じ見積もりを、新しい並びの「次の打」までの区間で取り直す（mods = rally-node の loadModules()）
function landings(r, { Court, RallyFuse }) {
  const cams = r.cams || [], track = []; (r.segPts || []).forEach(s => s.pts.forEach(p => track.push(p))); track.sort((a, b) => a.t - b.t);
  const camAt = t => { if (!cams.length) return null; let b = cams[0]; for (const c of cams) if (Math.abs(c.t - t) < Math.abs(b.t - t)) b = c; return { ok: true, t: b.t, c0: b.c0, c1: b.c1, Xc: b.Xc, Yc: b.Yc }; };
  return (t, tn, side) => {
    const l = RallyFuse.landingFromStar(r.markers || [], t, tn, camAt, side) || RallyFuse.landingFromTrack(track, t, tn, camAt, side);
    if (l && l.Z != null) l.wrongSide = side === 'me' ? l.Z < -0.5 : l.Z > 0.5;
    return l;
  };
}
const SLIDE_MIN = 0.5;
// 次の打があるのにコートの外（ダブルスライン・ベースラインから LAND_OUT m より外）へ落ちた着弾は、読み違い。最後の打だけは本当のアウトなので残す
const LAND_OUT = 1, farOut = (l, C) => l.X != null && (Math.abs(l.X) > C.X_DBL + LAND_OUT || Math.abs(l.Z) > C.Z_BASE + LAND_OUT);
function apply(model, r, { A = null, V = null, noFever = true, mods = null, first = null } = {}) {
  const old = r.rally || [], q = prep(r), seq = sequence(model, r, A, q, first); if (!seq.length) return null;
  const S = A ? model.a : model.v, P = A ? seq.map(h => clsP(model, A, h.t)) : null, X = clsFeats(r, seq, V, P, q);
  // 着弾などを引き継ぐ相手: 同じ側で 0.45 秒以内の近い打。1 つの打は 1 回だけ
  const pair = new Map(), used = new Set(), c = [];
  seq.forEach((h, i) => old.forEach((o, j) => { if (o.side === h.side && Math.abs(o.t - h.t) <= 0.45) c.push([Math.abs(o.t - h.t), i, j]); }));
  for (const [, i, j] of c.sort((a, b) => a[0] - b[0])) if (!pair.has(i) && !used.has(j)) { pair.set(i, old[j]); used.add(j); }
  const land = mods ? landings(r, mods) : null;
  return seq.map((h, i) => {
    const s = gbRaw(S.cls, X[i]), e = s.map(v => Math.exp(v - Math.max(...s))), z = e.reduce((a, b) => a + b), o = pair.get(i);
    let k = -1; for (let j = 0; j < s.length; j++) if (!(noFever && model.classes[j] === 'fever') && (k < 0 || s[j] > s[k])) k = j;
    const n = o ? { ...o } : { src: 'model', land: null }, t = +h.t.toFixed(3), p = e[k] / z;
    // スライドは、確率が半分に届かなければ種類を決めない（誤ってスライドと見せるより「不明」を採る。半分未満のスライドは 4〜5 割しか当たっていない）
    const cls = model.classes[k] === 'slide' && p < SLIDE_MIN ? 'unknown' : model.classes[k]; if (cls !== model.classes[k]) n.guess = model.classes[k];
    if (o && o.t !== t) n.tOld = o.t; if (o && o.cls !== cls) n.clsOld = o.cls;
    if (n.land && (n.land.t <= t + 0.05 || (i + 1 < seq.length && n.land.t > seq[i + 1].t + 0.1))) { n.landDropped = n.land; n.land = null; }   // 次の打より後の着弾は、もう別の球のもの
    if (land) n.land = land(t, i + 1 < seq.length ? seq[i + 1].t : r.t1, h.side) || n.land;
    if (mods && n.land && i + 1 < seq.length && farOut(n.land, mods.Court)) { n.landDropped = n.land; n.land = null; }
    return Object.assign(n, { t, side: h.side, cls, p: +p.toFixed(2), serve: i === 0 });
  });
}

module.exports = { SR, HOP, NB, ctr, tof, MelStream, normMel, decodeAudio, unpack, loadModel, hitZ, clsP, gbRaw, audioLag, lagCurve, shifted, votes, votesFrom, saveVotes, loadVotes, grab, prep, candsAudio, candsVisual, hitFeats, clsFeats, chooseSeq, serveTurns, serveFix, pointAudio, sequence, apply };
