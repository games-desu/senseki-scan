# 学習（開発用・配布しない）。numpy だけで動く。手順は tools/train/README.md。
#   python tools/train/train.py audio <work> [--dbl 0|1]   録画を1本ずつ抜いた音のモデル（--dbl 0 = ダブルスの録画の音を学習に使わない） → <work>/fold/audio_<rec>.json
#   python tools/train/train.py hit   <work> a|v           打点・側（録画を1本ずつ抜く） → <work>/fold/<rec>.json
#   python tools/train/train.py cls   <work> a|v           球種（同上）
#   python tools/train/train.py final <work>               全部の録画で学習 → tools/rally-model.json
import os,sys,json,base64,time
for k in ('OPENBLAS_NUM_THREADS','OMP_NUM_THREADS'): os.environ.setdefault(k,'2')
import numpy as np
from multiprocessing import Pool
HERE=os.path.dirname(os.path.abspath(__file__)); ROOT=os.path.join(HERE,'..','..'); J=json.load(open(os.path.join(HERE,'sets.json'),encoding='utf8')); RECS=list(J['rec'])
CL=['topspin','slice','flat','lob','drop','slide','dive','fever','feverback']; SR,HOP,N,NB=32000,320,1024,48
ctr=lambda t:int(np.floor((t*SR-N/2)/HOP+.5)); tof=lambda k:(k*HOP+N/2)/SR; isd=lambda v:v.startswith('dbl')
opt=lambda k,d:sys.argv[sys.argv.index(k)+1] if k in sys.argv else d
KIND={s['dir']:s['kind'] for s in J['sets']}; W=sys.argv[2] if len(sys.argv)>2 else None; JOBS=int(opt('-j',12)); ONLY=opt('--rec','').split(',') if '--rec' in sys.argv else RECS
TRAIN=[r for r in RECS if r not in opt('--skip','').split(',')]; WT=json.loads(opt('--w','{}'))                 # --skip: 学習に使わない録画／--w: 録画の重み {"rec":[打点・側,球種]}
vid=lambda r:J['rec'][r]['video'] if r else None; others=lambda rec:[r for r in TRAIN if vid(r)!=vid(rec)]       # 同じ録画を分けた組（1228s と dbl1228）は、まとめて抜く
def wt(r,i): return float((WT.get(r) or J['rec'][r].get('w') or ([3,2] if isd(r) else [1,1]))[i])
def points(rec):
    o=[]
    for s in J['sets']:
        if s['rec']!=rec or s['kind']=='eval': continue                      # 評価専用の録画部分は学習に使わない
        for p in json.load(open(f"{ROOT}/samples/rally/{s['gt']}.json",encoding='utf8'))['points']:
            if not p.get('draft') and p['hits']: o.append(dict(key=f"{s['dir']}-{p['idx']}",t0=p['t0'],t1=p['t1'],hits=sorted(p['hits'],key=lambda h:h['t'])))
    return o
def mel(rec):
    M=np.fromfile(f'{W}/mel/{rec}.f32',np.float32).reshape(-1,NB); c=np.cumsum(np.vstack([np.zeros((1,NB)),M]),0); n=len(M); a=np.clip(np.arange(n)-200,0,n); b=np.clip(np.arange(n)+201,0,n)
    return ((M-(c[b]-c[a])/(b-a)[:,None])/.5).astype(np.float32)[J['rec'][rec]['lag']:]
def patches(F,ks,lo,hi): i=np.clip(np.asarray(ks)[:,None]+np.arange(lo,hi,2)[None],0,len(F)-1); return F[i].reshape(len(ks),i.shape[1],-1,2).mean(-1).reshape(len(ks),-1).astype(np.float32)
# ───── 音: 小さなネットワーク（隠れ 1 層）。K=1 は打点か、K=9 は球種 ─────
class Net:
    def __init__(s,d,h,K,seed): r=s.r=np.random.default_rng(seed); s.K=K; s.P=[r.normal(0,1/np.sqrt(d),(d,h)).astype(np.float32),np.zeros(h,np.float32),r.normal(0,1/np.sqrt(h),(h,K)).astype(np.float32),np.zeros(K,np.float32)]
    def fwd(s,X): s.h=np.maximum(0,X@s.P[0]+s.P[1]); return s.h@s.P[2]+s.P[3]
    def fit(s,X,y,w,ep,bs,lr,drop,l2):
        P=s.P; m=[0*p for p in P]; v=[0*p for p in P]; t=0
        for e in range(ep):
            o=s.r.permutation(len(X)); L=lr*.5*(1+np.cos(np.pi*e/ep))
            for i in range(0,len(o),bs):
                j=o[i:i+bs]; x=X[j]; x=x*((s.r.random(x.shape,dtype=np.float32)>drop)/np.float32(1-drop)); z=s.fwd(x)
                if s.K==1: g=1/(1+np.exp(-np.clip(z,-30,30))); g[:,0]-=y[j]
                else: g=np.exp(z-z.max(1,keepdims=True)); g/=g.sum(1,keepdims=True); g[np.arange(len(j)),y[j]]-=1
                g=(g*(w[j]/len(j))[:,None]).astype(np.float32); dh=(g@P[2].T)*(s.h>0); G=[x.T@dh+l2*P[0],dh.sum(0),s.h.T@g+l2*P[2],g.sum(0)]; t+=1
                for k in range(4): m[k]=.9*m[k]+.1*G[k]; v[k]=.999*v[k]+.001*G[k]**2; P[k]-=(L*(m[k]/(1-.9**t))/(np.sqrt(v[k]/(1-.999**t))+1e-8)).astype(np.float32)
        return s
    def pack(s): d,h=s.P[0].shape; return dict(d=d,h=h,k=s.K,**{n:b64(a,np.float32) for n,a in zip(('W1','b1','W2','b2'),s.P)})
b64=lambda a,t:base64.b64encode(np.ascontiguousarray(a,dtype=t).tobytes()).decode()
def fit_hit(recs,al,seeds=2):
    y=[];w=[]; PT={r:points(r) for r in recs}; X=np.empty((sum(ctr(p['t1'])-max(0,ctr(p['t0'])) for r in recs for p in PT[r]),24*24),np.float32); n=0   # 先に場所を取る（つなぎ直すとメモリが倍いる）
    for r in recs:
        F=mel(r)
        for p in PT[r]:
            ks=np.arange(max(0,ctr(p['t0'])),ctr(p['t1'])); h=np.array(al.get(p['key']) or [x['t'] for x in p['hits']]); d=np.abs(tof(ks)[:,None]-h[None]).min(1); lo=.035 if al else .05
            X[n:n+len(ks)]=patches(F,ks,-16,32); n+=len(ks); y.append((d<lo)*1.); w.append(np.where(d<lo,4.,np.where(d<.12,0.,1.)))
    y=np.hstack(y).astype(np.float32); w=np.hstack(w).astype(np.float32); return [Net(X.shape[1],64,1,s).fit(X,y,w,8,512,1.5e-3,.3,1e-3) for s in range(seeds)]
def score_hit(ms,rec):
    F=mel(rec); o={}
    for p in points(rec): ks=np.arange(max(0,ctr(p['t0']-1)),ctr(p['t1']+1)); o[p['key']]=(ks,np.mean([m.fwd(patches(F,ks,-16,32))[:,0] for m in ms],0))
    return o
def fit_cls(recs,al,seeds=3):
    X=[];y=[]
    for r in recs:
        F=mel(r)
        for p in points(r):
            for h,t in zip(p['hits'],al[p['key']]):
                if h['cls'] in CL: X.append(patches(F,[ctr(t)+j for j in (-2,-1,0,1,2)],-10,50)); y+=[CL.index(h['cls'])]*5
    X=np.vstack(X); y=np.array(y); c=np.bincount(y,minlength=9); w=((len(y)/9/np.maximum(c,1))**.5)[y]; return [Net(X.shape[1],48,9,s).fit(X,y,w,30,128,1.5e-3,.4,2e-3) for s in range(seeds)]
def align(Z,rec):                                                          # 正解の時刻（手で付けたもの・±0.15 秒ほどずれる）を、音の山に合わせる
    o={}
    for p in points(rec):
        ks,z=Z[p['key']]; t=tof(ks); H=[h['t'] for h in p['hits']]; o[p['key']]=[]
        for i,h in enumerate(H):
            lo=max(-.15,(H[i-1]-h)/2 if i else -9); hi=min(.2 if isd(rec) else .15,(H[i+1]-h)/2 if i+1<len(H) else 9); m=(t>=h+lo)&(t<=h+hi); j=np.argmax(z[m]-((t[m]-h)/.12)**2*.5) if m.any() else 0
            o[p['key']].append(round(float(t[m][j]),3) if m.any() and z[m][j]>-1 else h)
    return o
def src(rec,dbl): return [r for r in others(rec) if dbl or not isd(r)]
def a1(a): rec,dbl=a; Z=score_hit(fit_hit(src(rec,dbl),{},1),rec); return align(Z,rec)
soft=lambda z:(lambda e:e/e.sum(1,keepdims=True))(np.exp(z-z.max(1,keepdims=True)))
def a2(a):
    rec,dbl,al=a; hm=fit_hit(src(rec,dbl),al); cm=fit_cls(src(rec,dbl),al); Z=score_hit(hm,rec); F=mel(rec); r=np.zeros(5,int)
    json.dump(dict(classes=CL,audio=dict(hit=[m.pack() for m in hm],cls=[m.pack() for m in cm])),open(f'{W}/fold/audio_{rec}.json','w'))
    for p in points(rec):                                                  # 当たり具合の目安: 山だけで取れた打（±0.2 秒）・余分・音だけの球種
        ks,z=Z[p['key']]; m=(tof(ks)>=p['t0'])&(tof(ks)<=p['t1']); t=tof(ks[m]); z=z[m]; pk=[]; u=set()
        for i in np.argsort(-z):
            if z[i]<0: break
            if all(abs(t[i]-x)>.2 for x in pk): pk.append(t[i])
        for h in p['hits']:
            c=[(abs(h['t']-x),i) for i,x in enumerate(pk) if i not in u and abs(h['t']-x)<=.2]
            if c: u.add(min(c)[1])
        q=[(CL.index(h['cls']),x) for h,x in zip(p['hits'],al[p['key']]) if h['cls'] in CL]; P=sum(soft(m.fwd(patches(F,[ctr(x) for _,x in q],-10,50))) for m in cm)
        r+=[len(u),len(p['hits']),len(pk)-len(u),(P.argmax(1)==[c for c,_ in q]).sum(),len(q)]
    return rec,r
def audio(dbl):
    os.makedirs(f'{W}/fold',exist_ok=True)
    with Pool(min(JOBS,9)) as po:
        f=f'{W}/align.json'; al={}
        if '--align' in sys.argv: al=json.load(open(opt('--align',f)))                                                # 前に合わせた時刻を使い回す
        else: [al.update(o) for o in po.imap_unordered(a1,[(r,False) for r in RECS],chunksize=1)]
        json.dump(al,open(f,'w')); R=dict(po.imap_unordered(a2,[(r,dbl,al) for r in ONLY],chunksize=1))
    for n,g in (('単',[r for r in ONLY if not isd(r)]),('複',[r for r in ONLY if isd(r)])):
        if not g: continue
        for v in g+[n+'計']: r=R[v] if v in R else sum(R[u] for u in g); print(f'{v:7s} 打点 {r[0]}/{r[1]} = {r[0]/r[1]:.3f} 余分 {r[2]:4d} | 音だけの球種 {r[3]/r[4]:.3f}')
# ───── 決定木の束（勾配ブースティング）─────
class GB:
    def __init__(s,n,depth,lr,mc,col,K=1,seed=0,lam=2.,bins=48,sub=.7): s.__dict__.update(locals()); s.T=[]
    def fit(s,X,y,w):
        r=np.random.default_rng(s.seed); n,D=X.shape; K=s.K; nb=s.bins; E=[np.unique(np.quantile(X[:,d],np.linspace(0,1,nb+1)[1:-1])).astype(np.float32) for d in range(D)]
        B=np.stack([np.searchsorted(E[d],X[:,d],side='left') for d in range(D)],1).astype(np.int32); Y=y[:,None]==np.arange(K) if K>1 else y[:,None]
        if K==1: p=np.average(y,weights=w); s.b=np.array([np.log(p/(1-p))])
        else: c=np.array([w[y==k].sum() for k in range(K)])+1; s.b=np.log(c/c.sum())
        F=np.zeros((n,K))+s.b; w=w[:,None]
        for it in range(s.n):
            P=1/(1+np.exp(-F)) if K==1 else soft(F); G=(P-Y)*w; H=np.maximum(P*(1-P),1e-4)*w
            for k in range(K):
                m=r.random(n)<s.sub; cols=np.where(r.random(D)<s.col)[0]; node=np.zeros(n,int); t=[None]; act=[0]; o=np.arange(len(cols))*nb; Lc=len(cols)*nb
                for dep in range(s.depth+1):
                    nxt=[]
                    for q in act:
                        ii=np.where((node==q)&m)[0]; g=G[ii,k]; h=H[ii,k]; Gs,Hs=g.sum(),h.sum(); best=None
                        if dep<s.depth and len(ii)>=2*s.mc:
                            ix=(B[np.ix_(ii,cols)]+o).ravel(); gh,hh,ch=[np.bincount(ix,None if a is None else np.repeat(a,len(cols)),Lc).reshape(-1,nb).cumsum(1) for a in (g,h,None)]
                            gain=np.where((ch>=s.mc)&(len(ii)-ch>=s.mc),gh**2/(hh+s.lam)+(Gs-gh)**2/(Hs-hh+s.lam)-Gs**2/(Hs+s.lam),-1); a=gain.argmax()
                            if gain.flat[a]>1e-3: c,b=divmod(a,nb); best=(cols[c],b)
                        if best and best[1]<len(E[best[0]]): l=len(t); t+=[None,None]; t[q]=(int(best[0]),float(E[best[0]][best[1]]),l); J_=node==q; go=B[:,best[0]]<=best[1]; node[J_&go]=l; node[J_&~go]=l+1; nxt+=[l,l+1]
                        else: t[q]=(-1,float(-Gs/(Hs+s.lam)*s.lr),0)
                    act=nxt
                    if not act: break
                s.T.append(t); F[:,k]+=np.array([a[1] if a[0]<0 else 0 for a in t])[node]
        return s
    def raw(s,X):
        F=np.zeros((len(X),s.K))+s.b; R=np.arange(len(X))
        for i,t in enumerate(s.T):
            f,v,l=(np.array(a) for a in zip(*t)); n=np.zeros(len(X),int)
            for _ in range(s.depth): n=np.where(f[n]<0,n,l[n]+(X[R,np.maximum(f[n],0)]>v[n]))
            F[:,i%s.K]+=v[n]
        return F
def packgb(ms):                                                            # 種違いの束を 1 つにまとめる（葉の値と初期値を本数で割る）
    f=[];v=[];l=[];z=[]; c=1/len(ms); K=ms[0].K
    for m in ms:
        for t in m.T: z.append(len(t)); f+=[a[0] for a in t]; v+=[a[1]*(c if a[0]<0 else 1) for a in t]; l+=[a[2] for a in t]
    return dict(K=K,b=[float(x) for x in sum(m.b for m in ms)*c],nt=len(z),sizes=b64(z,np.int16),f=b64(f,np.int16),v=b64(v,np.float32),l=b64(l,np.int16))
EMPTY=lambda K:dict(K=K,b=[0.]*K,nt=0,sizes='',f='',v='',l='')
DP=dict(a=dict(ss=.7,bias=1.5,same=8.,skip=1.2),v=dict(ss=.7,bias=2.,same=8.,skip=1.2))   # bias = 打を採る基準の甘さ（小さいほど余分が減り、見逃しが増える）
def load(name,rec): j=json.load(open(f'{W}/{name}_{rec}.json',encoding='utf8')); return np.fromfile(f'{W}/{name}_{rec}.f32',np.float32).reshape(-1,j['d']),j['points']
def label(T,hits,tol):                                                     # 候補ごとの正解: 0 = 打でない・1 = 自分・2 = 相手・-1 = 使わない（正解のすぐ隣）
    T=np.array(T); y=np.zeros(len(T),int)
    for t,s in hits:
        d=np.abs(T-t); m=np.where(d<=tol)[0]
        if len(m): j=m[d[m].argmin()]; y[m[(y[m]==0)&(d[m]<.12)]]=-1; y[j]=1+(s=='opp')
    return y
def hitdata(kind,recs=RECS):
    al=json.load(open(f'{W}/align.json')); D={}
    for r in RECS:
        X,P=load('hit_'+kind,r); L=[label(p['T'],[(t,h['side']) for h,t in zip(p['hits'],al[p['key']] if kind=='a' else [h['t'] for h in p['hits']])],.17 if kind=='a' else .3) if p['kind']!='eval' else np.full(len(p['T']),-1) for p in P]; D[r]=(X,np.hstack(L))
    return D
def g1(a):
    kind,rec,what,seed=a; D=hitdata(kind); R=others(rec); X=np.vstack([D[r][0] for r in R]); y=np.hstack([D[r][1] for r in R]); w=np.hstack([np.full(len(D[r][1]),wt(r,0)) for r in R])
    m=y>=0 if what=='hit' else y>0; return rec,what,GB(160,4,.08,15,.4,seed=seed).fit(X[m],(y[m]>0)*1 if what=='hit' else (y[m]==2)*1,w[m])
def clsdata(kind,seq=False):                                                # seq=True: 自分で選んだ並び（時刻のずれ・抜けを含む）での手がかりも足す
    D={}
    for r in RECS:
        X=[];y=[]; x,P=load(f'cls_{"seq" if seq else "gt"}_{kind}',r); i=0
        for p in P:
            use=set(); lab={}
            if seq:
                for h in p['hits']:
                    c=[(abs(q['t']-h['t']),j) for j,q in enumerate(p['seq']) if j not in use and q['side']==h['side'] and abs(q['t']-h['t'])<=.4]
                    if c: j=min(c)[1]; use.add(j); lab[j]=h['cls']
            else: lab={j:h['cls'] for j,h in enumerate(p['hits'])}
            for j in range(len(p['seq'])):
                if p['kind']!='eval' and lab.get(j) in CL: X.append(x[i]); y.append(CL.index(lab[j]))
                i+=1
        D[r]=(np.array(X),np.array(y))
    return D
SEQ='--seq' in sys.argv
def g2(a):
    kind,rec,seed=a; D=clsdata(kind)
    if SEQ: E=clsdata(kind,True); D={r:tuple(np.concatenate(z) for z in zip(D[r],E[r])) for r in D}
    R=others(rec); X=np.vstack([D[r][0] for r in R]); y=np.hstack([D[r][1] for r in R]); c=np.bincount(y,minlength=9)
    w=(len(y)/9/np.maximum(c,1))**.3; w=w[y]*(.5 if SEQ else 1.)*np.hstack([np.full(len(D[r][1]),wt(r,1)) for r in R]); return rec,GB(90,3,.08,8,.3,K=9,seed=seed).fit(X,y,w)
def fold(kind,what,recs=ONLY):
    with Pool(JOBS) as po: R=po.map(g1,[(kind,r,k,s) for r in recs for k in ('hit','side') for s in (0,1)],chunksize=1) if what=='hit' else po.map(g2,[(kind,r,s) for r in recs for s in (0,1)],chunksize=1)
    return R
def put(rec,kind,**kw):
    f=f'{W}/fold/{rec}.json'; j=json.load(open(f)) if os.path.exists(f) else {}; a=f'{W}/fold/audio_{rec}.json'
    if os.path.exists(a): j.update(json.load(open(a)))
    s=j.setdefault(kind,dict(hit=EMPTY(1),side=EMPTY(1),cls=EMPTY(9))); s.update(kw,dp=DP[kind]); json.dump(j,open(f,'w'))
def fpack(a): what,dbl,al=a; return [m.pack() for m in (fit_hit if what=='hit' else fit_cls)(src(None,dbl),al)]
def final(dbl,out):                                                        # 全部の録画で学習。木の手がかりは「録画を抜いた音」で作ったもの（<work>/hit_a_*・cls_*_a_*）のまま使う
    al=json.load(open(f'{W}/align.json'))
    with Pool(JOBS) as po:
        A={k:po.apply_async(fpack,((k,dbl,al),)) for k in ('hit','cls')}; G={(v,k,s):po.apply_async(g1,((v,None,k,s),)) for v in 'av' for k in ('hit','side') for s in (0,1)}; C={(v,s):po.apply_async(g2,((v,None,s),)) for v in 'av' for s in (0,1)}
        j=dict(classes=CL,audio={k:A[k].get() for k in A})
        for v in 'av': j[v]=dict(**{k:packgb([G[v,k,s].get()[2] for s in (0,1)]) for k in ('hit','side')},cls=packgb([C[v,s].get()[1] for s in (0,1)]),dp=DP[v])
    j['meta']=dict(date=time.strftime('%Y-%m-%d'),recs=TRAIN,hits={r:sum(len(p['hits']) for p in points(r)) for r in TRAIN},dbl=dbl,seq=SEQ); json.dump(j,open(out,'w',newline='\n'),separators=(',',':')); print(out,os.path.getsize(out)//1024,'KB',j['meta'])
if __name__=='__main__':
    t0=time.time(); c=sys.argv[1]; get=lambda k,d:sys.argv[sys.argv.index(k)+1] if k in sys.argv else d
    if c=='audio': audio(get('--dbl','1')=='1')
    if c=='final': final(get('--dbl','1')=='1',get('--out',os.path.join(HERE,'..','rally-model.json')))
    if c in ('hit','cls'):
        k=sys.argv[3]; R=fold(k,c)
        if c=='hit':
            D=hitdata(k)
            for g in ('hit','side'):
                a={}
                for r in ONLY:
                    m=[x[2] for x in R if x[0]==r and x[1]==g]; put(r,k,**{g:packgb(m)}); z=sum(x.raw(D[r][0])[:,0] for x in m); y=D[r][1]; q=y>=0 if g=='hit' else y>0; a[r]=np.mean((z[q]>0)==((y[q]>0) if g=='hit' else (y[q]==2)))
                print(g,{r:round(float(v),3) for r,v in a.items()})
        else:
            D=clsdata(k); A=np.zeros((2,2))
            for r in ONLY: m=[x[1] for x in R if x[0]==r]; put(r,k,cls=packgb(m)); ok=(sum(x.raw(D[r][0]) for x in m).argmax(1)==D[r][1]); A[int(isd(r))]+=[ok.sum(),len(ok)]; print(r,round(ok.mean(),3),end=' ')
            print('| 単 %.3f 複 %.3f'%tuple(A[:,0]/np.maximum(A[:,1],1)))
    print(c,round(time.time()-t0),'秒')
