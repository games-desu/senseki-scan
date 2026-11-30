// パッケージ前の確認: extraResources で同梱する tools のファイルが、互いに require('./x.js') している先を全部含んでいるか。
// 1 つでも抜けるとパッケージ版だけラリー解析が起動しない（2026-11-30: camrefine.js が抜けていた）。
const fs = require('fs');
const path = require('path');
const pkg = require('./package.json');
const res = pkg.build.extraResources.find(r => r.to === 'tools');
const tools = path.resolve(__dirname, res.from);
const list = new Set(res.filter);
const missing = [];
for (const f of list) {
  const src = fs.readFileSync(path.join(tools, f), 'utf8');
  for (const m of src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
    const rel = path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1]));
    if (!list.has(rel)) missing.push(`${f} → ${rel}`);
  }
}
if (missing.length) {
  console.error('package.json の build.extraResources（tools）に足りないファイルがあります:\n  ' + missing.join('\n  '));
  process.exit(1);
}
console.log(`tools の同梱 ${list.size} 本: require 先はすべて含まれています`);
