/* 나만의 차트 - 가격 알림 서버
   1분마다 시세를 확인하고, 도달하면 폰·PC에 시스템 알림(Web Push)을 보냅니다.
   "확인"을 누를 때까지 다시 보냅니다. 비밀번호와 키는 모두 서버 저장소에만 있습니다. */
import { Stock, isStock, isOpen } from './stock.js';
import { signals, lvl, walk, shutAt, ruleFor, SK, canSig } from './signal.js';
const SITE = 'https://padam-git.github.io';
const MIN = 60000, MAX = 50, MAXSYM = 20, MAXSUB = 6, DAY = 864e5, MAXPOS = 200;
const enc = new TextEncoder();
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const un64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length } return o };
const rnd = n => b64(crypto.getRandomValues(new Uint8Array(n)));
const sha = async s => b64(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return !d };
async function pwHash(pw, salt) {
  const k = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: un64(salt), iterations: 20000 }, k, 256));
}

/* ---------- Web Push (RFC 8291, RFC 8292) ---------- */
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
export async function encrypt(keys, text, salt = crypto.getRandomValues(new Uint8Array(16)), pair) {
  const ua = un64(keys.p256dh), P = { name: 'ECDH', namedCurve: 'P-256' };
  pair ||= await crypto.subtle.generateKey(P, true, ['deriveBits']);
  const as = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pub = await crypto.subtle.importKey('raw', ua, P, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, pair.privateKey, 256));
  const ikm = await hkdf(un64(keys.auth), secret, cat(enc.encode('WebPush: info\0'), ua, as), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(text), Uint8Array.of(2))));
  return cat(salt, Uint8Array.of(0, 0, 16, 0, 65), as, ct);
}
async function vapid(v, endpoint) {
  const j = o => b64(enc.encode(JSON.stringify(o)));
  const t = j({ typ: 'JWT', alg: 'ES256' }) + '.' + j({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE + '/My-Chart/' });
  const k = await crypto.subtle.importKey('jwk', v.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return `vapid t=${t}.${b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k, enc.encode(t)))}, k=${v.pub}`;
}
/* 알려진 푸시 서비스로만 보냄 */
const okPush = u => { try { const x = new URL(u); return x.protocol === 'https:' && /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)$/.test(x.hostname) } catch { return false } };

/* ---------- 시세: 앞의 곳이 막히면 다음 곳 ---------- */
async function get(u) {
  const r = await fetch(u, { signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' } });
  if (!r.ok) { await r.body?.cancel(); throw Error('HTTP ' + r.status) }
  return r.json();
}
export async function candles(s, n, ref) {
  const f = s.startsWith('F:'), b = f ? s.slice(2) : s, p = b + 'USDT';
  const okx = async () => (await get(`https://www.okx.com/api/v5/market/candles?instId=${b}-USDT${f ? '-SWAP' : ''}&bar=1m&limit=${n}`)).data;
  const src = f ? [() => get(`https://fapi.binance.com/fapi/v1/klines?symbol=${p}&interval=1m&limit=${n}`),
    async () => (await get(`https://api.bitget.com/api/v2/mix/market/candles?symbol=${p}&granularity=1m&limit=${n}&productType=usdt-futures`)).data, okx]
    : [() => get(`https://data-api.binance.vision/api/v3/klines?symbol=${p}&interval=1m&limit=${n}`), okx];
  for (let i = 0; i < src.length; i++) try {
    const a = (await src[i]()).map(k => ({ t: +k[0], h: +k[2], l: +k[3], c: +k[4] })).sort((x, y) => x.t - y.t), z = a[a.length - 1];
    if (!z || !a.every(k => k.l > 0 && k.h >= k.l && k.c > 0)) continue;
    if (Date.now() - z.t > 15 * MIN) continue;                       // 멈춘 시세는 쓰지 않음
    if (i && ref && Math.abs(z.c / ref - 1) > .3) continue;          // 이름만 같은 다른 상품 방지
    return a;
  } catch { }
  return null;
}

/* ---------- 저장소 + 감시 ---------- */
const num = x => typeof x === 'number' && Number.isFinite(x);
const money = p => p.toLocaleString('en-US', { maximumFractionDigits: p >= 100 ? 2 : p >= 1 ? 4 : 8 });
/* 내 매매 기록과 전략 신호 */
const okSym = s => /^(F:)?[A-Z0-9]{1,20}$/.test(s) || isStock(s), okId = i => typeof i === 'string' && /^[\w-]{8,40}$/.test(i), pos = x => num(x) && x > 0;
const left = x => { const r = x.q - x.sells.reduce((a, e) => a + e.q, 0); return r > x.q * 1e-9 ? r : 0 }, live = x => left(x) > 0 && !lvl(x).end;
const KIND = { tp: '절반 매도', all: '전량 매도 (익절)', tp2: '나머지 매도 (익절)', be: '나머지 매도 (매수가로 내려옴)', sl: '전량 매도 (손절)', day: '매도 (보유 기간 끝)' };
const WHY = { '손절': 'sl', '익절': 'all', '모두 익절': 'tp2', '절반 익절': 'be', '기간 만료': 'day' };
const pc = (a, b) => (a >= b ? '+' : '') + ((a / b - 1) * 100).toFixed(1) + '%', qty = q => +q.toPrecision(8) + '';
const moved = (x, g) => `매수가 ${money(x.p)}, 신호 가격 ${money(g.px)} (${pc(g.px, x.p)})`;
const okSell = e => e && okId(e.id) && pos(e.p) && pos(e.q) && pos(e.t);
const RULE = { n: [5, 200], w: [1, 300], m: [5, 400], m2: [5, 400, 1], rs: [2, 200, 1], v: [.1, 20], a: [.1, 50], tp: [.1, 500], tp2: [.1, 900, 1], sl: [.1, 95], d: [1, 400], kt: [5, 400, 1], kn: [2, 50, 1], kr: [1, 99, 1], ka: [.1, 50, 1], km: [5, 400, 1], kf: [2, 200, 1], kp: [.1, 500, 1], kl: [.1, 95, 1], kd: [1, 400, 1] };
const readRule = (r, keys = Object.keys(RULE)) => { const o = {}; for (const k of keys) { const [a, b, opt] = RULE[k], v = r?.[k] ?? null; if (v === null ? !opt : !num(v) || v < a || v > b) return null; o[k] = v } return o };
/* 주식 기준을 모르는 이전 버전 앱이 보낸 값이면 저장된 주식 기준을 그대로 둠 */
const keep = (r, o) => r && typeof r === 'object' && !SK.some(k => k in r) ? { ...r, ...Object.fromEntries(SK.map(k => [k, o?.[k] ?? null])) } : r;
/* 기기들이 함께 쓰는 자료. 'w:종목' 관심 목록, 'd:종목 번호' 차트에 그린 선, 's:이름' 표시 설정 */
const MAXW = 120, MAXKV = 3000;
const okKV = (k, v) => {
  if (typeof k !== 'string' || !v && v !== false) return null;
  if (/^s:(kr|sg|mag|st1)$/.test(k)) return typeof v === 'boolean' ? { v } : null;
  if (k.startsWith('w:')) return okSym(k.slice(2)) ? { v: { n: String(v.n || '').slice(0, 40) } } : null;
  const [s, id, z] = k.slice(2).split(' '), P = p => p && num(p.t) && num(p.p);
  return k.startsWith('d:') && z === undefined && okSym(s) && okId(id) && ['line', 'h', 'v', 'box'].includes(v.k) && P(v.a) && P(v.b) && [0, 1, 2, 3].includes(v.c) ? { v: { k: v.k, a: { t: v.a.t, p: v.a.p }, b: { t: v.b.t, p: v.b.p }, c: v.c } } : null;
};
export class Watch {
  constructor(state, env) {
    this.db = state.storage; this.env = env; this.stock = new Stock(state.storage, env);
    state.blockConcurrencyWhile(async () => {
      this.s = await this.db.get('s') || { auth: null, tok: [], subs: [], al: [], ak: '', next: 0, rep: 0, ok: {}, fail: {}, beat: 0, bad: 0, until: 0, err: '' };
      this.kv = await this.db.get('kv') || { v: 0, d: {} };
      this.s.pos ||= []; this.s.sg ||= null; if (this.s.sg) { this.s.sg.wait ||= {}; for (const o of [this.s.sg.st, this.s.sg.wait]) for (const c in o) if (!canSig(c)) delete o[c]; if (this.kv.v) this.aim(this.s.sg, this.coins()) } this.s.rule ||= this.s.sg?.r ? { r: this.s.sg.r, at: Date.now() } : null;
      if (!this.s.vapid) {
        const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        this.s.vapid = { pub: b64(await crypto.subtle.exportKey('raw', k.publicKey)), priv: await crypto.subtle.exportKey('jwk', k.privateKey) };
        await this.save();
      }
    });
  }
  save() { return this.db.put('s', this.s) }
  pend() { return [...this.s.al.filter(a => a.hit && !a.ack), ...this.s.pos.flatMap(x => x.sig.filter(g => !g.ack))] }
  view() {
    const s = this.s, now = Date.now();
    return { key: s.vapid.pub, beat: s.beat, subs: s.subs.length, err: s.err, bad: Object.keys(s.fail).filter(k => now - s.fail[k].at > 3 * MIN),
      al: s.al.map(a => ({ id: a.id, s: a.s, n: a.n, p: a.p, d: a.d, on: a.on, at: a.hit?.at || 0, px: a.hit?.px || 0, pend: !!a.hit && !a.ack, test: !!a.test })),
      pos: s.pos, rule: s.rule, kv: this.kv.v, sg: s.sg && { on: s.sg.on, stk: s.sg.stk !== false, r: s.sg.r, w: s.sg.w.map(c => c.s), log: s.sg.log } };
  }
  async fetch(q) {
    const path = new URL(q.url).pathname, J = (o, st = 200) => Response.json(o, { status: st }), s = this.s;
    if (path === '/cron') { await this.cron(); return J({}) }
    if (path === '/') return J({ app: 'my-chart-alert', v: 1, set: !!s.auth });
    let b = {};
    if (q.method === 'POST') { const t = await q.text(); if (t.length > 90000) return J({ e: '내용이 너무 길어요.' }, 413); try { b = JSON.parse(t) || {} } catch { return J({ e: '잘못된 요청이에요.' }, 400) } }
    if (path === '/ack' && q.method === 'POST') { if (typeof b.k === 'string' && s.ak && same(b.k, s.ak)) { this.ackAll(); await this.save(); return J({ ok: 1 }) } return J({ ok: 0 }) }
    if (path === '/login' && q.method === 'POST') return this.login(b, J);
    const tk = (q.headers.get('authorization') || '').replace(/^Bearer /, ''), h = tk && await sha(tk);
    if (!h || !s.tok.some(t => same(t, h))) return J({ e: '다시 연결해 주세요.' }, 401);
    if (path === '/state') return J(this.view());
    if (path === '/stock' && q.method === 'POST') try { return J(await this.stock.run(b)) } catch (e) { return J({ e: e.message }, 502) }
    if (path === '/op' && q.method === 'POST' && b.op === 'kv') { const e = await this.sync(b); return e ? J({ e }, 400) : J({ kv: this.kv.v, doc: this.kv.d }) }
    if (path === '/op' && q.method === 'POST') { const e = await this.op(b); if (e) return J({ e }, 400); await this.save(); return J(this.view()) }
    return J({ e: '없는 주소예요.' }, 404);
  }
  async login(b, J) {
    const s = this.s, now = Date.now();
    if (now < s.until) return J({ e: '비밀번호를 여러 번 틀렸어요. 10분 뒤에 다시 해 주세요.' }, 429);
    if (typeof b.pw !== 'string' || b.pw.length < 8 || b.pw.length > 100) return J({ e: '비밀번호는 8자 이상이어야 해요.' }, 400);
    const salt = s.auth?.salt || rnd(16); s.bad++;                     // 확인 전에 먼저 세어 동시 시도를 막음
    if (s.bad > 8) { s.bad = 0; s.until = now + 10 * MIN; await this.save(); return J({ e: '비밀번호를 여러 번 틀렸어요. 10분 뒤에 다시 해 주세요.' }, 429) }
    const h = await pwHash(b.pw, salt);
    if (!s.auth) s.auth = { salt, h };
    if (!same(s.auth.h, h)) { await this.save(); return J({ e: '비밀번호가 맞지 않아요.' }, 403) }
    s.bad = 0; const t = rnd(32); s.tok.push(await sha(t)); s.tok = s.tok.slice(-10); await this.save();
    return J({ token: t });
  }
  coins(stk = this.s.sg?.stk !== false) { return Object.entries(this.kv.d).filter(([k]) => /^w:[A-Z0-9]{1,20}$/.test(k) || stk && isStock(k.slice(2))).slice(0, 60).map(([k, v]) => ({ s: k.slice(2), n: (v.n || k.slice(2)).slice(0, 30) })) }
  aim(o, W) { o.w = W; for (const k of ['st', 'day', 'buy', 'tried', 'wait']) for (const c in o[k]) if (!W.some(y => y.s === c)) delete o[k][c] }
  /* 바뀐 것만 받아 반영하고 전체를 돌려줌. 하나라도 올바르지 않으면 아무것도 바꾸지 않음 */
  async sync(b) {
    const set = b.set || {}, del = b.del || [], s = this.s; if (typeof set !== 'object' || !Array.isArray(del)) return '맞출 내용이 올바르지 않아요.';
    if (!Object.keys(set).length && !del.length) return;
    const d = { ...this.kv.d }; if (!this.kv.v) for (const c of s.sg?.w || []) d['w:' + c.s] = { n: c.n };
    for (const k of del) if (typeof k === 'string') delete d[k];
    for (const k in set) { const x = okKV(k, set[k]); if (!x) return '맞출 내용이 올바르지 않아요.'; d[k] = x.v }
    const K = Object.keys(d); if (K.filter(k => k.startsWith('w:')).length > MAXW) return '기기들의 종목을 합치면 120개가 넘어 맞추지 못했어요. 종목을 줄여 주세요.';
    if (K.length > MAXKV) return '차트에 그린 선이 너무 많아 맞추지 못했어요.';
    this.kv = { v: Math.max(Date.now(), this.kv.v + 1), d }; if (s.sg) this.aim(s.sg, this.coins());
    await this.db.put('kv', this.kv); await this.save();
  }
  async op(b) {
    const s = this.s, now = Date.now();
    if (b.op === 'put') {
      const a = b.a || {};
      if (!/^[\w-]{8,40}$/.test(a.id) || !(/^(F:)?[A-Z0-9]{1,20}$/.test(a.s) || isStock(a.s)) || !num(a.p) || a.p <= 0 || !['up', 'dn'].includes(a.d)) return '알림 내용이 올바르지 않아요.';
      const rest = s.al.filter(x => x.id !== a.id);
      if (rest.filter(x => !x.test).length >= MAX) return '알림은 50개까지 저장돼요.';
      if (new Set([...rest.filter(x => x.on).map(x => x.s), ...s.pos.filter(live).map(x => x.s), a.s]).size > MAXSYM) return '알림을 켤 수 있는 종목은 20개까지예요.';
      s.al = [{ id: a.id, s: a.s, n: String(a.n || a.s).slice(0, 30), p: a.p, d: a.d, on: a.on !== false, mk: now, ref: num(a.ref) && a.ref > 0 ? a.ref : 0, hit: null, ack: false }, ...rest];
    } else if (b.op === 'off') { const a = s.al.find(x => x.id === b.id); if (a) { a.on = false; a.hit = null } }
    else if (b.op === 'del') s.al = s.al.filter(x => x.id !== b.id);
    else if (b.op === 'hit') { const a = s.al.find(x => x.id === b.id); if (a?.on && num(b.px) && (a.d === 'up' ? b.px >= a.p : b.px <= a.p)) { a.on = false; a.hit = { at: now, px: b.px }; a.ack = false; await this.fresh() } }
    else if (b.op === 'ack') this.ackAll();
    else if (b.op === 'sub') {
      const u = b.sub || {}; if (!okPush(u.endpoint) || u.endpoint.length > 1000 || !/^[\w-]{80,100}$/.test(u.keys?.p256dh) || !/^[\w-]{16,40}$/.test(u.keys?.auth)) return '이 브라우저의 알림 주소를 쓸 수 없어요.';
      s.subs = [...s.subs.filter(x => x.endpoint !== u.endpoint && x.endpoint !== b.old), { endpoint: u.endpoint, keys: { p256dh: u.keys.p256dh, auth: u.keys.auth } }].slice(-MAXSUB); s.err = '';
    } else if (b.op === 'unsub') s.subs = s.subs.filter(x => x.endpoint !== b.endpoint);
    else if (b.op === 'pput') {
      const x = b.x || {}, r = readRule(x.r, ['tp', 'tp2', 'sl', 'd']), sells = x.sells || [], sig = x.sig || [];
      if (!okId(x.id) || !okSym(x.s) || !pos(x.p) || !pos(x.q) || !pos(x.t) || x.t % DAY || x.t > now + DAY || !r || !Array.isArray(sells) || sells.length > 20 || !sells.every(okSell) || !Array.isArray(sig) || sig.length > 3 || !sig.every(g => g && Object.hasOwn(KIND, g.k) && pos(g.at) && pos(g.px))) return '매매 기록이 올바르지 않아요.';
      const y = s.pos.find(y => y.id === x.id);
      if (y) { for (const e of sells) if (!y.sells.some(z => z.id === e.id) && y.sells.length < 20 && e.q <= left(y) * (1 + 1e-9)) y.sells.push({ id: e.id, p: e.p, q: e.q, t: e.t }); return }   // 다른 기기에서 적은 판 기록만 더함
      if (s.pos.length >= MAXPOS) return '매매 기록은 200개까지 저장돼요. 지난 기록을 지워 주세요.';
      if (new Set([...s.al.filter(a => a.on).map(a => a.s), ...s.pos.filter(live).map(y => y.s), x.s]).size > MAXSYM) return '알림을 켤 수 있는 종목은 20개까지예요.';
      s.pos.unshift({ id: x.id, s: x.s, n: String(x.n || x.s).slice(0, 30), p: x.p, q: x.q, t: x.t, r, from: now, ref: pos(b.ref) ? b.ref : 0, sells: sells.map(e => ({ id: e.id, p: e.p, q: e.q, t: e.t })), sig: sig.map(g => ({ k: g.k, at: g.at, px: g.px, ack: true })) });
    } else if (b.op === 'psell') {
      const x = s.pos.find(y => y.id === b.id), e = b.e; if (!x || !okSell(e)) return '판 기록이 올바르지 않아요.';
      if (x.sells.some(y => y.id === e.id)) return;
      if (x.sells.length >= 20) return '판 기록은 한 매매에 20번까지예요.';
      if (e.q > left(x) * (1 + 1e-9)) return '남은 수량보다 많아요.';
      x.sells.push({ id: e.id, p: e.p, q: e.q, t: e.t }); x.from = now; for (const g of x.sig) g.ack = true;
    } else if (b.op === 'pundo') { const x = s.pos.find(y => y.id === b.id); if (x?.sells.at(-1)?.id === b.eid) { x.sells.pop(); x.from = now } }
    else if (b.op === 'pdel') s.pos = s.pos.filter(x => x.id !== b.id);
    else if (b.op === 'rule') {                                        // 기기들이 함께 쓰는 기준값
      const r = readRule(keep(b.r, s.rule?.r)), o = s.sg; if (!r) return '기준값이 다 들어오지 않았어요.';
      if (JSON.stringify(r) !== JSON.stringify(s.rule?.r)) s.rule = { r, at: Math.max(now, (s.rule?.at || 0) + 1) };
      if (o && JSON.stringify(r) !== JSON.stringify(o.r)) { o.r = r; o.st = {}; o.day = {}; o.tried = {}; o.wait = {} }
    }
    else if (b.op === 'sigstk') { if (s.sg) { s.sg.stk = b.on !== false; if (this.kv.v) this.aim(s.sg, this.coins()) } }
    else if (b.op === 'sig') {
      const o = s.sg || { on: false, r: null, w: [], st: {}, day: {}, tried: {}, buy: {}, wait: {}, log: [] };
      if (b.on === false) o.on = false;
      else {
        const stk = typeof b.stk === 'boolean' ? b.stk : o.stk !== false;
        const r = readRule(keep(b.r, s.rule?.r)), W = this.kv.v ? this.coins(stk) : b.w; if (!r) return '전략 탭의 기준값을 먼저 모두 넣어 주세요.';
        if (!Array.isArray(W) || W.length > 60 || !W.every(c => c && (/^[A-Z0-9]{1,20}$/.test(c.s) || isStock(c.s)))) return '관심 종목이 올바르지 않아요.';
        if (!o.on || JSON.stringify(r) !== JSON.stringify(o.r)) { o.st = {}; o.day = {}; o.wait = {} }
        s.rule ||= { r, at: now };
        o.on = true; o.stk = stk; o.r = r; o.tried = {};
        this.aim(o, W.map(c => ({ s: c.s, n: String(c.n || c.s).slice(0, 30) })));
      }
      s.sg = o;
    }
    else if (b.op === 'test') await this.db.setAlarm(now + 15000);
    else return '모르는 요청이에요.';
  }
  ackAll() { for (const a of this.pend()) a.ack = true; this.s.al = this.s.al.filter(a => !a.test); this.s.ak = ''; this.s.next = 0; this.s.rep = 0 }
  async alarm() { this.s.al = this.s.al.filter(a => !a.test); this.s.al.unshift({ id: 'test-' + rnd(8), s: 'TEST', n: '시험 알림', p: 1, d: 'up', on: false, mk: 0, test: true, hit: { at: Date.now(), px: 1 }, ack: false }); await this.fresh(); await this.save() }
  async fresh() { this.s.ak = rnd(18); this.s.rep = 0; await this.ring() }
  async ring() {
    const s = this.s, L = this.pend(); if (!L.length) return; s.rep++;
    s.next = s.rep > 32 ? 9e15 : Date.now() + (s.rep < 15 ? 2 : 10) * MIN;   // 2분 간격 30분, 이후 10분 간격 3시간
    const hm = t => new Date(t + 9 * 36e5).toISOString().slice(11, 16), mine = new Map(s.pos.flatMap(x => x.sig.map(g => [g, x])));
    const I = L.map(a => {
      const x = mine.get(a); if (!x) return { at: a.hit.at, t: a.test ? '시험 알림이 잘 도착했어요' : `${a.n} ${money(a.p)} ${a.d === 'up' ? '이상' : '이하'} 도달`, b: a.test ? '확인을 누르면 사라집니다.' : `${hm(a.hit.at)} 기준 ${money(a.hit.px)}` };
      return { at: a.at, my: 1, t: `[내 매매] ${x.n} ${KIND[a.k]} 신호`, b: `${hm(a.at)} · ${moved(x, a)}\n팔 수량 ${qty(a.k === 'tp' ? Math.min(left(x), x.q / 2) : left(x))}` };
    });
    await this.push({ tag: 'price', k: s.ak, t: I.length > 1 ? `${I.every(i => i.my) ? '[내 매매] 매도 신호' : I.some(i => i.my) ? '매도 신호와 가격 알림' : '가격 알림'} ${I.length}건` : I[0].t,
      b: (I.length > 1 ? I.slice(0, 5).map(i => `${hm(i.at)} ${i.t}`).join('\n') : I[0].b) + (s.rep > 1 ? '\n아직 확인하지 않은 알림이에요.' : '') });
  }
  async push(m) {
    const s = this.s, text = JSON.stringify(m); let e = '';
    await Promise.all([...s.subs].map(async u => {
      try {
        const r = await fetch(u.endpoint, { method: 'POST', signal: AbortSignal.timeout(8000), body: await encrypt(u.keys, text),
          headers: { authorization: await vapid(s.vapid, u.endpoint), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '14400', urgency: 'high', topic: m.tag } });
        await r.body?.cancel();
        if (r.status === 404 || r.status === 410) s.subs = s.subs.filter(x => x.endpoint !== u.endpoint); else if (!r.ok) e = '알림 전송 실패 ' + r.status;
      } catch { e = '알림 전송 실패' }
    }));
    s.err = s.subs.length ? e : '알림 받을 기기가 없어요';
  }
  /* 전략 신호: 하루 봉이 마감되면 관심 종목을 1분에 몇 개씩 다시 계산. 산 뒤의 매도 가격은 cron이 1분마다 확인.
     한 번에 부를 수 있는 횟수 제한 때문에 코인을 먼저 끝내고 주식을 함 */
  async daily(G, now, news) {
    const today = Math.floor(now / DAY) * DAY, R = G.r, ready = k => !(G.tried[k] > now - 5 * MIN), bt = this.bt ||= {};
    const pick = (T, n) => G.w.filter(c => T(c.s) && canSig(c.s) && ruleFor(R, c.s) && G.day[c.s] !== T(c.s) && ready(c.s)).slice(0, n).map(c => c.s);
    const ok = k => G.r === R && G.w.some(c => c.s === k);             // 기다리는 동안 바뀐 설정은 다음 번에
    const O = a => a.map(k => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
    const bars = async (s, end) => O(await get(`https://data-api.binance.vision/api/v3/klines?symbol=${s}USDT&interval=1d&limit=1000${end ? '&endTime=' + end : ''}`));
    const coins = now < today + 15000 ? [] : pick(k => isStock(k) ? 0 : today, 4);
    if (coins.length) {
      if (bt.BTC?.day !== today) try { const b = await bars('BTC'); if (b.at(-1).t < today) return; bt.BTC = { day: today, b: [...await bars('BTC', b[0].t - 1), ...b] } } catch { return }
      await Promise.all(coins.map(async k => {
        G.tried[k] = now; let L; try { L = await bars(k) } catch { return }
        if (!ok(k) || L.length < 2 || L.at(-1).t < today) return;
        G.day[k] = today; delete G.tried[k]; this.judge(G, k, L, L.length - 1, bt.BTC.b, now, news);
      }));
      return;
    }
    /* 주식: 마지막으로 마감된 평일 */
    const last = k => { if (!isStock(k)) return 0; let t = today; while ([0, 6].includes(new Date(t).getUTCDay()) || shutAt(k, t) > now) t -= DAY; return t };
    for (const k of Object.keys(G.wait).filter(k => ruleFor(R, k) && isOpen(k) && ready(k)).slice(0, 3)) {        // 신호 다음 거래일의 시가로 매수가를 정함
      G.tried[k] = now; let L; try { L = O((await this.stock.bars(k, '1d', 0, 1)).b) } catch { continue }
      const e = L.find(b => b.t > G.wait[k]); if (!ok(k) || !G.wait[k] || !e || !e.v) continue;
      const x = G.st[k] = { s: G.wait[k], t: e.t, p: e.o, r: ruleFor(R, k), from: now, sig: [] }; delete G.wait[k]; delete G.tried[k];
      for (const g of walk(x, [{ t: now, h: e.h, l: e.l, c: e.c }], now)) news.push({ c: k, x, g: Object.assign(g, { ack: true }) });
    }
    const todo = pick(last, 2); if (!todo.length) return;
    const m = todo[0][0] === 'K' ? 'K:069500' : 'A:SPY', T = last(m);
    if (bt[m]?.day !== T) { if (!ready(m)) return; G.tried[m] = now; try { bt[m] = { day: T, b: O((await this.stock.bars(m, '1d', 0, Math.min(9, Math.ceil((R.km + 300) / 90)))).b) }; delete G.tried[m] } catch { } return }
    for (const k of todo.filter(k => (k[0] === 'K') === (m[0] === 'K'))) {
      G.tried[k] = now; let L; try { L = O((await this.stock.bars(k, '1d', 0, Math.max(3, Math.ceil((R.kt + 60) / 90)))).b) } catch { continue }
      if (!ok(k)) continue; const n = L.filter(b => shutAt(k, b.t) <= now).length; if (L[n] && !L[n].v) L = L.slice(0, n);
      G.day[k] = T; delete G.tried[k]; if (n > 1) this.judge(G, k, L, n, bt[m].b, now, news);
    }
  }
  /* L의 앞 n개가 마감된 봉, T는 시장 기준(비트코인, KODEX 200, SPY)의 일봉 */
  judge(G, k, L, n, T, now, news) {
    const R = ruleFor(G.r, k); if (!R) return;
    const A = signals(L, n, T, R).L, x = A.at(-1), o = G.st[k], today = Math.floor(now / DAY) * DAY, fresh = x && x.s === L[n - 1].t && G.buy[k] !== x.s;
    const add = (q, kind, px) => { const g = { k: kind, at: now, px, ack: true }; q.sig.push(g); news.push({ c: k, x: q, g }) };
    if (o && !lvl(o).end) {                                            // 1분 확인이 놓친 매도를 일봉으로 보충
      const y = A.find(a => a.s === o.s);
      if (!y) delete G.st[k]; else { if (y.half && !o.sig.length) add(o, 'tp', y.tp); if (y.end && !lvl(o).end) add(o, WHY[y.why], y.out) }
    }
    if (x?.s !== G.wait[k]) delete G.wait[k];
    if (!x || x.end) { delete G.wait[k]; return }
    if (!x.t) { G.wait[k] = x.s; if (fresh) { G.buy[k] = x.s; news.push({ c: k, x: { p: L[n - 1].c, t: 0, r: R, sig: [] }, next: true, g: { k: 'buy', at: now, px: L[n - 1].c } }) } return }   // 주식은 다음 거래일 시가에 삼
    delete G.wait[k]; if (x.s === G.st[k]?.s) return;
    const q = G.st[k] = { s: x.s, t: x.t, p: x.p, r: R, from: x.t === today && !x.half && now - today < 90 * MIN && !isStock(k) ? today : now, sig: x.half ? [{ k: 'tp', at: x.half, px: x.tp, ack: true }] : [] };
    delete this.s.ok[k];
    if (fresh) { G.buy[k] = x.s; news.push({ c: k, x: q, g: { k: 'buy', at: now, px: L.at(-1).c } }) }
  }
  async tell(G, news) {
    const I = news.map(({ c, x, g, next }) => { const n = G.w.find(y => y.s === c)?.n || c, v = lvl({ ...x, sig: [] }); return { c, k: g.k, at: g.at, px: g.px, p: x.p,
      t: `[전략] ${n} ${g.k === 'buy' ? '매수' : KIND[g.k]} 신호`, b: next ? `종가 ${money(x.p)}. 다음 거래일 시가에 매수하는 신호예요.` : g.k === 'buy' ? `매수가 ${money(x.p)}, 현재 ${money(g.px)}\n${v.two ? '절반 익절' : '익절'} ${money(v.tp)}, 손절 ${money(v.sl)}` : moved(x, g) } });
    G.log = [...I.map(({ c, k, at, px, p }) => ({ c, k, at, px, p })).reverse(), ...G.log].slice(0, 20);
    await this.push({ tag: 'sig-' + Math.floor(Date.now() / MIN), t: I.length > 1 ? `[전략] 신호 ${I.length}건` : I[0].t, b: I.length > 1 ? I.slice(0, 6).map(i => i.t.slice(5)).join('\n') : I[0].b });
  }
  async cron() {
    if (this.busy) return; this.busy = true;
    try {
      const s = this.s, now = Date.now(), G = s.sg?.on ? s.sg : null, news = [], own = [...s.al.filter(a => a.on), ...s.pos.filter(live)].map(a => a.s); let hit = false; const warn = [];
      const held = G ? Object.keys(G.st).filter(k => !lvl(G.st[k]).end) : [], L = [...new Set([...own, ...held])];
      const wait = new Set(L.length > 24 ? held.filter((k, i) => !own.includes(k) && (i + Math.floor(now / MIN)) % 2) : []);   // 한 번에 부를 수 있는 횟수 제한 때문에 번갈아 확인
      for (const k of Object.keys(s.fail)) if (!L.includes(k)) delete s.fail[k];
      for (const k of Object.keys(s.ok)) if (!L.includes(k)) delete s.ok[k];
      await Promise.all(L.map(async k => {
        if (wait.has(k)) return;
        const st = isStock(k); if (st && !isOpen(k)) { delete s.fail[k]; return }      // 장이 닫힌 동안은 쉼
        const A = [...s.al.filter(a => a.on && a.s === k), ...s.pos.filter(x => x.s === k && live(x))], ref = A.find(a => a.ref)?.ref || G?.st[k]?.p;
        const n = Math.min(100, Math.max(2, Math.ceil((now - (s.ok[k] || Math.min(now, G?.st[k]?.from || now))) / MIN) + 2)), c = st ? await this.stock.quote(k).then(q => [{ t: now, h: q.c, l: q.c, c: q.c }], () => null) : await candles(k, n, ref);
        if (!c) { const f = s.fail[k] ||= { at: now, w: false }; if (!f.w && now - f.at >= 10 * MIN) { f.w = true; warn.push(A[0]?.n || k) } return }
        delete s.fail[k]; s.ok[k] = now; const z = c[c.length - 1];
        for (const a of s.al) if (a.on && a.s === k) {                  // 기다리는 동안 바뀐 목록도 반영
          const up = a.d === 'up', f = (up ? z.c >= a.p : z.c <= a.p) ? z.c : (x => x && (up ? x.h : x.l))(c.find(x => x.t >= a.mk && (up ? x.h >= a.p : x.l <= a.p)));
          if (f) { a.on = false; a.hit = { at: Date.now(), px: f }; a.ack = false; hit = true } else a.ref = z.c;
        }
        for (const x of s.pos) if (x.s === k && live(x)) { if (walk(x, c, now).length) hit = true; x.ref = z.c }
        const x = G?.st[k]; if (x) for (const g of walk(x, c, now)) news.push({ c: k, x, g });
      }));
      if (G) await this.daily(G, now, news);
      s.beat = Date.now();
      if (hit) await this.fresh(); else if (this.pend().length && now >= s.next - 20000) await this.ring();
      if (G && news.length && s.sg.on) await this.tell(G, news);
      if (warn.length) await this.push({ tag: 'warn', t: '가격 감시가 멈췄어요', b: `${warn.slice(0, 5).join(', ')} 시세를 10분 넘게 받지 못했어요. 거래소 앱에서 직접 확인해 주세요.` });
      await this.save();
    } finally { this.busy = false }
  }
}

const stub = env => env.WATCH.get(env.WATCH.idFromName('main'), { locationHint: 'apac' });
export default {
  async fetch(q, env) {
    const o = q.headers.get('origin'), H = { 'access-control-allow-origin': SITE, 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST', 'access-control-max-age': '86400', vary: 'origin', 'cache-control': 'no-store' };
    if (q.method === 'OPTIONS') return new Response(null, { status: 204, headers: H });
    const path = new URL(q.url).pathname;
    if (!['/', '/login', '/state', '/op', '/ack', '/stock'].includes(path) || !['GET', 'POST'].includes(q.method)) return new Response('not found', { status: 404 });
    if (o && o !== SITE) return new Response('forbidden', { status: 403 });
    const r = await stub(env).fetch(q), h = new Headers(r.headers); for (const k in H) h.set(k, H[k]);
    return new Response(r.body, { status: r.status, headers: h });
  },
  async scheduled(e, env, ctx) { ctx.waitUntil(stub(env).fetch('https://do/cron')) }
};
