// 並びで打を直す（試作・2026-11-17。2026-11-30 から決まり 2 だけ rally-node / rally-refuse の既定で入・SEQ2=0 で切。決まり 1 は既定で切）
//   設計: ヴォールト「ラリー解析 コート差と選手の扱いの設計」の「採用する決まり」の 1 と 2
//   トレイルの打の側は進む向き（上へ = 自分、下へ = 相手）で決まっている。外れるのは「誰の、いつの打か」。
//   決まり 1: 打は 1 回の飛行に 1 つ。直前の打と同じ側（同じ向き）のトレイルの打が G1 秒以内に続いたら、後ろを新しい打にしない（捨てる）
//   決まり 2: 直前の打と逆の側のトレイルの打が、打つ側（ベースライン Z = ±ZH）から D2 m 以上離れた所で始まっていたら、
//             出だしを逃して途中から拾ったとみて、時刻を「距離 / V」秒だけ戻す（CAP 秒まで・直前の打の MINGAP 秒後より前には戻さない）
//   apply(rally, opts) → { drop: [...], shift: [...] }。rally を書き換える。
//   注意: from.Z（トレイルの尾を地面に投影した位置）は球が浮いていると奥へずれる。自分の側はずれが大きいので、既定では決まり 2 を相手の打だけに掛ける（SIDES）
const P = { G1: 0.9, NQ: 0, ZH: 11.9, D2: 5, V: 30, CAP: 0.6, MINGAP: 0.25, SIDES: 'opp' };
function apply(rally, opts = {}) {
  const o = Object.assign({}, P, opts);
  const drop = [], shift = [];
  if (!rally || rally.length < 2) return { drop, shift };
  const isTrail = h => h.src === 'trail' && !h.serve && !h.launch;
  if (o.rule1 !== false) {
    for (let i = 1; i < rally.length; i++) {
      const h = rally[i];
      if (!isTrail(h)) continue;
      // 直前の同じ側の打を探す（NQ: 間に挟まる逆側の打をいくつまで許すか。既定 0 = すぐ前の打だけ）
      let j = i - 1, nq = 0;
      while (j >= 0 && rally[j].side !== h.side && nq < o.NQ) { j--; nq++; }
      const p = rally[j];
      if (!p || p.side !== h.side || h.t - p.t > o.G1) continue;
      rally.splice(i, 1);
      drop.push({ t: h.t, side: h.side, cls: h.cls, src: h.src, by: 'seq1', vs: +p.t.toFixed(3), nq });
      i--;
    }
  }
  if (o.rule2 !== false) {
    const sides = new Set(String(o.SIDES).split(','));
    for (let i = 1; i < rally.length; i++) {
      const h = rally[i], p = rally[i - 1];
      if (!isTrail(h) || !sides.has(h.side) || p.side === h.side) continue;
      const Z = h.from && h.from.Z;
      if (Z == null) continue;
      const dist = h.side === 'opp' ? o.ZH - Z : Z + o.ZH;
      if (!(dist >= o.D2)) continue;
      const back = Math.min(dist / o.V, o.CAP);
      const t = Math.max(h.t - back, p.t + o.MINGAP);
      if (!(t < h.t - 0.01)) continue;
      shift.push({ t: +t.toFixed(3), tDet: h.t, side: h.side, cls: h.cls, dist: +dist.toFixed(1) });
      h.tSeq = h.t; h.t = +t.toFixed(3);
    }
  }
  return { drop, shift };
}
// 環境変数から有効かどうかと値を読む（SEQFIX=1 で両方。SEQ1=1 / SEQ2=1 で片方。SEQ_G1 などで値を上書き）
function fromEnv(env = process.env) {
  const all = env.SEQFIX === '1';
  const rule1 = all || env.SEQ1 === '1', rule2 = all || env.SEQ2 === '1';
  if (!rule1 && !rule2) return null;
  const opts = { rule1, rule2 };
  for (const k of Object.keys(P)) if (env['SEQ_' + k] != null) opts[k] = k === 'SIDES' ? env['SEQ_' + k] : +env['SEQ_' + k];
  return opts;
}
// 2026-11-30: rally-node / rally-refuse が既定で掛ける決まり 2 だけの設定（0830 の手直し済み 65 点で、ピンクの前半・後半・紫のどれでも当たりが増えた幅）
const SEQ2_DEFAULT = { rule1: false, rule2: true, D2: 3, CAP: 0.4 };
module.exports = { apply, fromEnv, P, SEQ2_DEFAULT };
