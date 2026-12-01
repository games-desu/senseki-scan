// 並びで打を直す試作（seqfix.js）を、samples/rally/exp-cam0 の保存済み結果に掛けて <out> に書き、採点する（2026-11-17）
//   node tools/seqfix-run.js <out>   （環境変数 SEQFIX/SEQ1/SEQ2/SEQ_* で中身を決める）
const fs=require('fs'),path=require('path'),{execFileSync}=require('child_process');
const REPO=path.resolve(__dirname,'..'), SR=REPO+'/samples/rally', BASE=SR+'/exp-cam0';
const SeqFix=require(REPO+'/tools/seqfix.js');
const out=path.resolve(process.argv[2]); const opts=SeqFix.fromEnv();
const dirs=['d0908','d0908b','d0908p5','d0911','d151815','x0908','x0908b','x0911','x151815','n0908','n0908b','n0911','n151815','new0830','y0908','y0908b','y0911','y151815'];
let nd=0,ns=0;const log=[];
for(const d of dirs){fs.mkdirSync(path.join(out,d),{recursive:true});
 for(const f of fs.readdirSync(path.join(BASE,d)).filter(f=>/^p\d+\.json$/.test(f))){const r=JSON.parse(fs.readFileSync(path.join(BASE,d,f),'utf8'));
  if(opts){const x=SeqFix.apply(r.rally,opts);r.seqFix=x;nd+=x.drop.length;ns+=x.shift.length;x.drop.forEach(z=>log.push(`${d}/${f} drop ${z.t}${z.side[0]} ${z.cls}`));x.shift.forEach(z=>log.push(`${d}/${f} shift ${z.tDet}→${z.t}${z.side[0]} ${z.cls} dist${z.dist}`));}
  fs.writeFileSync(path.join(out,d,f),JSON.stringify(r));}}
fs.writeFileSync(path.join(out,'seq.log'),log.join('\n'));
const exp=execFileSync('node',[REPO+'/tools/rally-exp.js','score',out,'--holdout'],{encoding:'utf8'});
const bench=(gt,d)=>{const s=execFileSync('node',[REPO+'/tools/rally-bench2.js',SR+'/'+gt,'--dir',path.join(out,d)],{encoding:'utf8',maxBuffer:1e8});const j=JSON.parse(s.trim().split('\n').pop());return `${j.found}/${j.extra}/${j.clsOk} R${j.recall} P${j.precision} C${j.clsAcc}`;};
console.log('opts',JSON.stringify(opts),'drop',nd,'shift',ns);
console.log('0830   ',bench('gt-edit-app-0830.json','new0830'));
for(const n of ['n0908','n0908b','n0911','n151815'])console.log(n.padEnd(8),bench('gt-edit-'+n+'.json',n));
console.log(exp.split('\n').filter(l=>l.startsWith('SUMMARY')).join('\n'));
