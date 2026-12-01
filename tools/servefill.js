// 最初のサーブの補完（2026-12-01・設計: ヴォールト「ラリー解析 コート差と選手の扱いの設計」の「2026-12-01 設計セッションの答え」の提案 S）
//   ラリー用のカメラが 1 秒に 3 標本以上そろい始める時刻を tc とする。
//   - tc − t0 ≥ ME_DELAY 秒 → 自分のサーブ（サーブ用の画が先に出る）。tc − LEAD 秒の前後 NEAR 秒に自分の打が無ければ、そこに自分のサーブを足す
//   - tc − t0 ≤ OPP_DELAY 秒 → 相手のサーブ。最初の打が自分で、t0 から OPP_GAP 秒以上空いていれば、その OPP_BACK 秒前に相手のサーブを足す
//   - どちらでもない（tc が取れない・中間）→ 足さない。カメラが取れないコートは自動で対象外
//   球種は unknown（サーブに球種の根拠は無い）。印は src: 'serve-fill'。足した打を serve にし、ほかの打の serve は外す
//   apply(rally, { cams, t0 }) → 足した打（無ければ null）。rally を書き換える。cams は [{ t }]（rally-node の出力の cams と同じ形で可）
const P = { ME_DELAY: 1.0, OPP_DELAY: 0.3, LEAD: 0.2, NEAR: 0.5, OPP_GAP: 1.9, OPP_BACK: 0.6, WIN: 1.0, NCAM: 3 };
function camStart(cams, o = P) {
  const c = (cams || []).map(c => c.t).filter(t => t != null).sort((a, b) => a - b);
  for (let i = 0; i + o.NCAM - 1 < c.length; i++) if (c[i + o.NCAM - 1] - c[i] <= o.WIN) return c[i];
  return null;
}
function apply(rally, { cams, t0 } = {}, opts = {}) {
  const o = Object.assign({}, P, opts);
  if (!rally || t0 == null) return null;
  const tc = camStart(cams, o);
  if (tc == null) return null;
  const delay = tc - t0;
  let add = null;
  if (delay >= o.ME_DELAY) {
    const ts = tc - o.LEAD;
    if (!rally.some(h => h.side === 'me' && Math.abs(h.t - ts) <= o.NEAR)) add = { t: +ts.toFixed(3), side: 'me' };
  } else if (delay <= o.OPP_DELAY && rally.length && rally[0].side === 'me' && rally[0].t - t0 >= o.OPP_GAP) {
    add = { t: +(rally[0].t - o.OPP_BACK).toFixed(3), side: 'opp' };
  }
  if (!add) return null;
  const h = { t: add.t, side: add.side, cls: 'unknown', src: 'serve-fill', serve: true, land: null, tc: +tc.toFixed(3), delay: +delay.toFixed(3) };
  for (const x of rally) if (x.serve) x.serve = false;
  rally.push(h);
  rally.sort((a, b) => a.t - b.t);
  return h;
}
module.exports = { apply, camStart, P };
