# 採点（開発用・配布しない）。samples/rally/ident/<run>/<dir>/p<idx>.json の rally を、sets.json の正解と比べる。
#   python tools/train/score.py <run…>          学習・調整に使う録画（シングルス・ダブルス）
#   python tools/train/score.py <run…> --eval   評価専用。設定を固めた後に 1 回だけ使う（ここを見て調整しない）
#   python tools/train/score.py <run…> --conf   球種の取り違えの多い順
# 当 = 同じ側で ±0.4 秒以内（サーブは ±0.6）に打がある割合。余 = 正解に無い打。種 = 当たった打のうち球種も合う割合。通し = 打点・側・球種が全部合う割合。
# 全正 = 見逃しも余分も無いポイントの数。球種は、正解が「不明」「late」の打を除いて数える。
import sys,os,json
from collections import defaultdict,Counter
HERE=os.path.dirname(os.path.abspath(__file__)); S=os.path.join(HERE,'..','..','samples','rally'); J=json.load(open(os.path.join(HERE,'sets.json'),encoding='utf8'))
rd=lambda f:json.load(open(f,encoding='utf8'))
def match(hits,det,tol,stol):                                              # 正解の順に、いちばん近い同じ側の打を 1 つずつ取る
    used=set(); M=[]
    for h in hits:
        c=[(abs(d['t']-h['t']),i) for i,d in enumerate(det) if i not in used and d['side']==h['side'] and abs(d['t']-h['t'])<=(stol if h.get('serve') else tol)]
        M.append(min(c)[1] if c else None)
        if c: used.add(M[-1])
    return M,len(det)-len(used)
def points(ev):
    for s in J['sets']:
        if (s['kind']=='eval')!=ev: continue
        for p in rd(f"{S}/{s['gt']}.json")['points']:
            if not p.get('draft') and p['hits']: yield s,p
def score(run,ev):
    R=defaultdict(Counter); C=defaultdict(Counter)
    for s,p in points(ev):
        f=f"{S}/ident/{run}/{s['dir']}/p{p['idx']}.json"
        if not os.path.exists(f): continue
        det=rd(f).get('rally') or []; hits=sorted(p['hits'],key=lambda h:h['t']); tot='複 計' if s['kind']=='dbl' else '単 計'
        M,x=match(hits,det,.4,.6); M2,x2=match(hits,det,.2,.2); known=[(h,m) for h,m in zip(hits,M) if h['cls'] not in ('unknown','late')]
        q=Counter(p=1,n=len(hits),a=sum(m is not None for m in M),x=x,a2=sum(m is not None for m in M2),x2=x2,k=len(known),ka=sum(m is not None for _,m in known),c=sum(m is not None and det[m]['cls']==h['cls'] for h,m in known),perf=int(None not in M and not x))
        for k in (s['rec'],tot): R[k].update(q)
        for h,m in known:
            if m is not None and det[m]['cls']!=h['cls']: C[tot][h['cls'],det[m]['cls']]+=1
    return R,C
if __name__=='__main__':
    ev='--eval' in sys.argv
    for run in [a for a in sys.argv[1:] if not a.startswith('--')]:
        R,C=score(run,ev); print('==',run)
        for k in sorted(R,key=lambda k:' ' in k):
            q=R[k]; pc=lambda a,b:f'{100*a/max(1,b):5.1f}%'
            print(f"{k:7s} 点{q['p']:4d} 打{q['n']:5d} | 当{pc(q['a'],q['n'])} 余{q['x']:4d} 種{pc(q['c'],q['ka'])} 通し{pc(q['c'],q['k'])} | ±0.2秒 当{pc(q['a2'],q['n'])} 余{q['x2']:4d} | 全正{q['perf']:4d}")
            if '--conf' in sys.argv and k in C: print('   ',' '.join(f'{a}>{b}:{n}' for (a,b),n in C[k].most_common(14)))
