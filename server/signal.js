/* 매수·매도 신호 계산. index.html에 있는 같은 이름의 함수와 내용이 같아야 한다(한쪽을 바꾸면 다른 쪽도 바꾼다).
   기준값은 여기에 두지 않는다. 앱이 보낸 값을 서버 저장소에서 읽어 쓴다. */
const sma=(a,n)=>{let s=0;return a.map((x,i)=>{s+=x;if(i>=n)s-=a[i-n];return i>=n-1?s/n:NaN})};
const ext=(a,n,f)=>{const q=[],o=[];a.forEach((x,i)=>{if(q.length&&q[0]<i-n)q.shift();o.push(i>=n?a[q[0]]:NaN);while(q.length&&!f(a[q[q.length-1]],x))q.pop();q.push(i)});return o};/* 현재 봉을 뺀 직전 n개의 최고/최저 */
const wild=(a,n)=>{let s=0,e=NaN;return a.map((x,i)=>{if(!i)return NaN;if(i<=n){s+=x;return e=i===n?s/n:NaN}return e=(e*(n-1)+x)/n})};
const TR=B=>B.map((b,i)=>i?Math.max(b.h-b.l,Math.abs(b.h-B[i-1].c),Math.abs(b.l-B[i-1].c)):0);
const atr=(B,n)=>wild(TR(B),n);
const split=R=>R.tp2!==null&&R.tp2>R.tp;
const rsi=(c,n)=>{const u=wild(c.map((x,i)=>i?Math.max(x-c[i-1],0):0),n),d=wild(c.map((x,i)=>i?Math.max(c[i-1]-x,0):0),n);return u.map((x,i)=>isNaN(x)?NaN:x+d[i]?100*x/(x+d[i]):50)};
/* 주식 기준은 따로 둔다. SK가 모두 있어야 주식 신호를 낸다. 없으면 null */
const SK=['kt','kn','kr','ka','km','kf','kp','kl','kd'],ruleFor=(R,s)=>!/^[KNYA]:/.test(s)?R:!R||SK.some(k=>(R[k]??null)===null)?null:{stk:1,...Object.fromEntries(SK.map(k=>[k,R[k]])),tp:R.kp,tp2:null,sl:R.kl,d:R.kd};
/* 주식 전략 신호를 낼지. 더 나은 전략이 마련될 때까지 꺼 둠(차트 신호와 폰 알림 모두) */
const STK=false,canSig=s=>STK||!/^[KNYA]:/.test(s);
/* 코인: 좁은 박스를 위로 돌파. 주식: 오르는 종목이 시장과 함께 잠시 눌렸을 때 */
function rise(L,T,R){const h=ext(L.map(b=>b.h),R.n,(p,x)=>p>x),l=ext(L.map(b=>b.l),R.n,(p,x)=>p<x),a=atr(L,14),v=sma(L.map(b=>b.v),20),tc=T.map(b=>b.c),up=n=>{const q=sma(tc,n);return new Map(T.map((b,i)=>[b.t,isNaN(q[i])?null:b.c>q[i]]))},ok=up(R.m),o2=R.m2===null?null:up(R.m2),ti=new Map(T.map((b,i)=>[b.t,i]));
  const rel=i=>{const k=ti.get(L[i].t),d=R.rs;return i<d||!(k>=d)?NaN:(L[i].c/L[i-d].c-tc[k]/tc[k-d])*100};
  return{test:i=>{const b=L[i];return{box:(h[i]/l[i]-1)*100,top:h[i],vol:b.v/v[i],atr:a[i]/b.c*100,btc:ok.get(b.t)??null,b2:o2?.get(b.t)??null,rel:R.rs===null?NaN:rel(i)}},pass:q=>[q.box<R.w,q.c>q.top,q.btc===true,q.vol>R.v,q.atr<R.a,R.m2===null?null:q.b2===true,R.rs===null?null:q.rel<=0]}}/* null: 쓰지 않는 조건 */
function dip(L,T,R){const c=L.map(b=>b.c),s=sma(c,R.kt),q=rsi(c,R.kn),a=atr(L,14),tc=T.map(b=>b.c),m=sma(tc,R.km),f=sma(tc,R.kf),ix=new Map(T.map((b,i)=>[b.t,[isNaN(m[i])?null:b.c>m[i],isNaN(f[i])?null:b.c<f[i]]]));
  return{test:i=>{const x=ix.get(L[i].t);return{ma:s[i],rsi:q[i],atr:a[i]/c[i]*100,up:x?.[0]??null,dn:x?.[1]??null}},pass:q=>[q.c>q.ma,q.rsi<R.kr,q.atr>=R.ka,q.up===true,q.dn===true]}}
function signals(L,n,T,R){const{test,pass}=(R.stk?dip:rise)(L,T,R);
  const out=[];let now=null;
  for(let i=0;i<n;i++){const q={...test(i),c:L[i].c,t:L[i].t},p=pass(q);if(i===n-1)now={q,p};if(p.includes(false))continue;
    const x={s:L[i].t,t:0,p:0,end:0,out:0,r:0,why:''};out.push(x);const e=i+1;if(e>=L.length)break;x.t=L[e].t;x.p=L[e].o;x.tp=x.p*(1+R.tp/100);x.sl=x.p*(1-R.sl/100);
    const two=split(R);x.tp2=two?x.p*(1+R.tp2/100):0;x.half=0;let got=0,j=e;
    for(;j<L.length;j++){const b=L[j],z=(w,y)=>{x.why=w;x.out=y;x.end=b.t;x.r=((got+(x.half?.5:1)*y/x.p)*.998001-1)*100};
      if(b.t-x.t>=R.d*864e5)z('기간 만료',b.o);
      else if(!x.half){if(b.l<=x.sl)z('손절',Math.min(b.o,x.sl));else if(b.h>=x.tp){const y=Math.max(b.o,x.tp);if(!two)z('익절',y);else{x.half=b.t;got=.5*y/x.p;if(b.h>=x.tp2)z('모두 익절',Math.max(b.o,x.tp2));else if(b.c<=x.p)z('절반 익절',x.p)}}}
      else if(b.l<=x.p)z('절반 익절',Math.min(b.o,x.p));else if(b.h>=x.tp2)z('모두 익절',Math.max(b.o,x.tp2));
      if(x.end)break}
    if(!x.end){x.last=1;if(i<n-1){const q={...test(n-1),c:L[n-1].c,t:L[n-1].t};now={q,p:pass(q)}}break}i=j-1;if(i>=n-1&&!now){const q={...test(n-1),c:L[n-1].c,t:L[n-1].t};now={q,p:pass(q)}}}
  return{L:out,now,z:L[L.length-1].t}}
/* 그날 봉이 확정되는 시각. 국내주식은 시간외 거래까지 끝난 18시 10분, 나머지는 다음 날 오전 9시(한국 시간) */
const shutAt=(s,t)=>t+(s.startsWith('K:')?33e6:864e5);
/* 산 가격 기준 매도 단계. x: {p 산 가격, t 산 날(UTC 0시), r 매도 기준, sig 나온 신호, sells 판 기록, from 이 시각부터 봄} */
const lvl=x=>{const r=x.r,two=r.tp2!==null&&r.tp2>r.tp,half=two&&(x.sig.some(q=>q.k==='tp')||(x.sells||[]).some(e=>e.p>x.p));return{two,half,end:x.sig.some(q=>q.k!=='tp'),tp:x.p*(1+r.tp/100),tp2:two?x.p*(1+r.tp2/100):0,sl:half?x.p:x.p*(1-r.sl/100),last:x.t+r.d*864e5}};
/* 봉을 시간 순으로 보며 새 신호를 x.sig에 더함. 한 봉에서 손절과 익절에 모두 닿으면 손절로 봄. 끝 값은 현재가로 한 번 더 확인 */
function walk(x,c,now){const out=[],z=c[c.length-1],add=(k,px)=>{const q={k,at:now,px,ack:false};x.sig.push(q);out.push(q)};if(lvl(x).end)return out;
  for(const b of[...c.filter(b=>b.t>=x.from),...(z?[{t:z.t,h:z.c,l:z.c}]:[])]){const v=lvl(x);if(v.end)break;
    if(b.l<=v.sl)add(v.half?'be':'sl',Math.min(b.h,v.sl));
    else if(!v.half&&b.h>=v.tp){add(v.two?'tp':'all',Math.max(b.l,v.tp));x.from=b.t+1;if(v.two&&b.h>=v.tp2)add('tp2',Math.max(b.l,v.tp2));}
    else if(v.half&&b.h>=v.tp2)add('tp2',Math.max(b.l,v.tp2))}
  if(z&&!lvl(x).end&&now>=lvl(x).last)add('day',z.c);return out}
export{signals,lvl,walk,shutAt,ruleFor,SK,canSig};
