// レート連鎖の回帰テスト。index.html から該当の処理を切り出して回す。
//   node tools/chain-test.js
// [1] 後段（「レート連鎖検証」ループ）だけ。
// 素材は 2026-09-09 ぴんやさんの実行ログ（senseki-scan-report_20260909.txt）の10試合。
// m4 は レートパネルの安定ランが1つしか取れず「変動後=3174（＝変動前の値）」になっていた回。
// 期待: m4 が 3174→3163 に直り、m5 の変動前(画面読み3163)が前試合のafterで上書きされないこと。
// [2] 1試合ごとの補完（前段）→ 後段の通し。素材は 2026-12-31 に実録画をつなぎ替えて再現したときの読み。
// 期待: 画面がはっきり読めていれば画面の値を残して要確認、読めない・弱い読みは従来どおり前試合の値で補う。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', 'index.html'), 'utf8');
const s = src.indexOf('  // レート連鎖検証:');
const e = src.indexOf('  for (const m of videoMatches) snapshotOrig(m);');
if (s < 0 || e < 0) { console.error('レート連鎖検証ループを抽出できませんでした（index.html の書き換えで目印が消えた？）'); process.exit(1); }
const body = src.slice(s, e);
const cut = (from, to) => {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  if (a < 0 || b < 0) { console.error(`index.html から切り出せませんでした（目印が消えた？）: ${from}`); process.exit(1); }
  return src.slice(a, b);
};
const solidDef = cut('const rateReadSolid =', '\n'); // 画面読みを優先する基準（前段と後段で共通）

// 実行ログの m1..m10（画面から読めた素の値。null = 読めなかった）
const raw = [
  { n: 1,  before: 3166, after: 3161, result: 'loss', lone: false },
  { n: 2,  before: 3161, after: 3190, result: 'win',  lone: false },
  { n: 3,  before: 3190, after: 3174, result: 'loss', lone: false },
  { n: 4,  before: null, after: 3174, result: 'loss', lone: true  }, // ← 不具合の試合
  { n: 5,  before: 3163, after: 3197, result: 'win',  lone: false },
  { n: 6,  before: 3197, after: 3202, result: 'win',  lone: false },
  { n: 7,  before: 3202, after: 3197, result: 'loss', lone: false },
  { n: 8,  before: 3197, after: 3202, result: 'win',  lone: false },
  { n: 9,  before: 3202, after: 3207, result: 'win',  lone: false },
  { n: 10, before: 3207, after: 3213, result: 'win',  lone: false },
];
// この録画（1080p配信レイアウト＝ゲーム画面1404x789）はレートが緩和読みになるので全件 weak＝要確認。
// そのため試合中の RATE_CHAIN は繋がらず、前向き補完はこの後段だけが効く（利用者のログと同じ状態）
const videoMatches = raw.map(r => ({
  n: r.n, mode: 'classic_singles', result: r.result,
  ratingBefore: r.before, ratingAfter: r.after,
  flags: { ratingBefore: true, ratingAfter: true },
  _ratingRead: { before: r.before, after: r.after, lone: r.lone },
  crops: { ratingBefore: `before-m${r.n}`, ratingAfter: `after-m${r.n}` },
}));

const logs = [];
// t() は index.html の i18n（日本語キー＋{0} 差し込み）。ここでは日本語のまま差し込むだけ
const t = (key, ...args) => key.replace(/\{(\d+)\}/g, (m, i) => args[i] === undefined ? m : String(args[i]));
vm.runInNewContext(solidDef + '\n' + body, { videoMatches, log: m => logs.push(m), t });
logs.forEach(l => console.log('  ' + l));
for (const m of videoMatches) console.log(`m${m.n}: ${m.ratingBefore}→${m.ratingAfter}${m.ratingBefore === m.ratingAfter ? '  ★前後同値（誤り）' : ''}`);

const m4 = videoMatches[3], m5 = videoMatches[4];
// 次試合から補完した「変動後」は、証拠画像も次試合の「変動前」に差し替わり、補完の印が付くこと（2026-12-02）
const evOk = m4.crops.ratingAfter === 'before-m5' && m4._afterFromNext === true &&
  videoMatches.filter(m => m._afterFromNext).length === 1 && videoMatches[2].crops.ratingAfter === 'after-m3';
console.log(evOk ? 'OK: m4の変動後の証拠画像=m5の変動前・印はm4だけ' : `NG: m4の変動後の証拠画像=${m4.crops.ratingAfter}（期待 before-m5）・印=${videoMatches.filter(m => m._afterFromNext).map(m => 'm' + m.n)}`);
const ok = m4.ratingBefore === 3174 && m4.ratingAfter === 3163 && m5.ratingBefore === 3163 && evOk;
console.log(ok ? 'OK: m4=3174→3163 / m5の変動前=3163' : 'NG: 期待は m4=3174→3163・m5の変動前=3163');

// ---- [2] 前段 → 後段の通し ----
const perMatch = cut('    // レート連鎖補完: 変動前 =', '    // それでも変動前が無い場合') +
                 cut('    RATE_CHAIN[chainKey] = ', '    // フィーバー: 発動バナー');
const step = vm.runInNewContext(solidDef + `
(function (m, after, RATE_CHAIN, videoMatches, log, t) {
${perMatch}
})`);
const checkAll = vm.runInNewContext(solidDef + '\n(function (videoMatches, log, t) {\n' + body + '\n})');
// 画面読み [値, 確信度, 弱い読みか]。値が null = 読めなかった。要確認の初期値は index.html の readRatingPair 直後と同じ条件
const flagOf = ([v, conf, weak]) => v == null || conf < 0.8 || !!weak;
function runVideos(videos) {
  const chain = {}, out = [], log = [];
  let n = 0;
  for (const video of videos) { // 連鎖(RATE_CHAIN)は動画をまたいで続き、後段は動画ごとに回る
    const vms = [];
    for (const { b, a, result } of video) {
      n++;
      const m = { n, mode: 'classic_singles', result, playedAt: new Date(Date.UTC(2026, 11, 31, 1, n * 3)).toISOString(),
                  ratingBefore: b[0], ratingAfter: a[0], flags: { ratingBefore: flagOf(b), ratingAfter: flagOf(a) }, crops: {},
                  _ratingRead: { before: b[0], after: a[0], lone: false, beforeConf: b[1] ?? 0, beforeStable: b[0] != null } };
      step(m, { lone: false }, chain, vms, x => log.push(x), t);
      vms.push(m);
    }
    checkAll(vms, x => log.push(x), t);
    out.push(...vms);
  }
  return { out, log };
}
const kept = l => l.filter(x => x.includes('画面の値を残しました')).length;
const show = m => `${m.ratingBefore}${m.flags.ratingBefore ? '[要]' : ''}→${m.ratingAfter}${m.flags.ratingAfter ? '[要]' : ''}`;
const win = (b, a) => ({ b, a, result: 'win' }), loss = (b, a) => ({ b, a, result: 'loss' });
const P = win([3394, 0.90], [3404, 0.90]); // 前の試合（はっきり読めている）
const cases = [
  ['つながらない試合・画面の確信度0.78は残す', [[P, win([3384, 0.78], [3394, 0.90])]], ['3394→3404[要]', '3384[要]→3394'], 1],
  ['つながらない試合・画面の確信度0.90は残す', [[win([3373, 0.90], [3384, 0.90]), win([3394, 0.90], [3404, 0.90])]], ['3373→3384[要]', '3394[要]→3404'], 1],
  ['連続した試合で画面と一致すれば印なし', [[P, loss([3404, 0.78], [3373, 0.90])]], ['3394→3404', '3404→3373'], 0],
  ['画面が読めなければ前試合の値で補い印なし', [[P, loss([null, 0], [3373, 0.90])]], ['3394→3404', '3404→3373'], 0],
  ['確信度0.75未満の読みは前試合の値で補う', [[P, loss([1398, 0.69, true], [3373, 0.90])]], ['3394→3404', '3404→3373'], 0],
  ['前の動画との食い違いも画面を残し、ログに出す', [[P], [win([3384, 0.78], [3394, 0.90])]], ['3394→3404', '3384[要]→3394'], 1],
  ['前の動画と続いていれば印なし', [[P], [loss([3404, 0.90], [3373, 0.90])]], ['3394→3404', '3404→3373'], 0],
];
let ok2 = true;
for (const [name, videos, want, wantLog] of cases) {
  const { out, log } = runVideos(videos);
  const got = out.map(show), pass = got.join() === want.join() && kept(log) === wantLog;
  if (!pass) ok2 = false;
  console.log(`${pass ? 'OK' : 'NG'}: ${name} … ${got.join(' / ')}${pass ? '' : `（期待 ${want.join(' / ')}・ログ${wantLog}件、実際はログ${kept(log)}件）`}`);
}
process.exit(ok && ok2 ? 0 : 1);
