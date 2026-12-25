/* 나만의 차트 - 가격 알림 서버
   1분마다 시세를 확인하고, 도달하면 폰·PC에 시스템 알림(Web Push)을 보냅니다.
   "확인"을 누를 때까지 다시 보냅니다. 비밀번호와 키는 모두 서버 저장소에만 있습니다. */
import { Stock, isStock, isOpen } from './stock.js';
const SITE = 'https://padam-git.github.io';
const MIN = 60000, MAX = 50, MAXSYM = 20, MAXSUB = 6;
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
export class Watch {
  constructor(state, env) {
    this.db = state.storage; this.env = env; this.stock = new Stock(state.storage, env);
    state.blockConcurrencyWhile(async () => {
      this.s = await this.db.get('s') || { auth: null, tok: [], subs: [], al: [], ak: '', next: 0, rep: 0, ok: {}, fail: {}, beat: 0, bad: 0, until: 0, err: '' };
      if (!this.s.vapid) {
        const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        this.s.vapid = { pub: b64(await crypto.subtle.exportKey('raw', k.publicKey)), priv: await crypto.subtle.exportKey('jwk', k.privateKey) };
        await this.save();
      }
    });
  }
  save() { return this.db.put('s', this.s) }
  pend() { return this.s.al.filter(a => a.hit && !a.ack) }
  view() {
    const s = this.s, now = Date.now();
    return { key: s.vapid.pub, beat: s.beat, subs: s.subs.length, err: s.err, bad: Object.keys(s.fail).filter(k => now - s.fail[k].at > 3 * MIN),
      al: s.al.map(a => ({ id: a.id, s: a.s, n: a.n, p: a.p, d: a.d, on: a.on, at: a.hit?.at || 0, px: a.hit?.px || 0, pend: !!a.hit && !a.ack, test: !!a.test })) };
  }
  async fetch(q) {
    const path = new URL(q.url).pathname, J = (o, st = 200) => Response.json(o, { status: st }), s = this.s;
    if (path === '/cron') { await this.cron(); return J({}) }
    if (path === '/') return J({ app: 'my-chart-alert', v: 1, set: !!s.auth });
    let b = {};
    if (q.method === 'POST') { const t = await q.text(); if (t.length > 8000) return J({ e: '내용이 너무 길어요.' }, 413); try { b = JSON.parse(t) || {} } catch { return J({ e: '잘못된 요청이에요.' }, 400) } }
    if (path === '/ack' && q.method === 'POST') { if (typeof b.k === 'string' && s.ak && same(b.k, s.ak)) { this.ackAll(); await this.save(); return J({ ok: 1 }) } return J({ ok: 0 }) }
    if (path === '/login' && q.method === 'POST') return this.login(b, J);
    const tk = (q.headers.get('authorization') || '').replace(/^Bearer /, ''), h = tk && await sha(tk);
    if (!h || !s.tok.some(t => same(t, h))) return J({ e: '다시 연결해 주세요.' }, 401);
    if (path === '/state') return J(this.view());
    if (path === '/stock' && q.method === 'POST') try { return J(await this.stock.run(b)) } catch (e) { return J({ e: e.message }, 502) }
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
  async op(b) {
    const s = this.s, now = Date.now();
    if (b.op === 'put') {
      const a = b.a || {};
      if (!/^[\w-]{8,40}$/.test(a.id) || !(/^(F:)?[A-Z0-9]{1,20}$/.test(a.s) || isStock(a.s)) || !num(a.p) || a.p <= 0 || !['up', 'dn'].includes(a.d)) return '알림 내용이 올바르지 않아요.';
      const rest = s.al.filter(x => x.id !== a.id);
      if (rest.filter(x => !x.test).length >= MAX) return '알림은 50개까지 저장돼요.';
      if (new Set([...rest.filter(x => x.on).map(x => x.s), a.s]).size > MAXSYM) return '알림을 켤 수 있는 종목은 20개까지예요.';
      s.al = [{ id: a.id, s: a.s, n: String(a.n || a.s).slice(0, 30), p: a.p, d: a.d, on: a.on !== false, mk: now, ref: num(a.ref) && a.ref > 0 ? a.ref : 0, hit: null, ack: false }, ...rest];
    } else if (b.op === 'off') { const a = s.al.find(x => x.id === b.id); if (a) { a.on = false; a.hit = null } }
    else if (b.op === 'del') s.al = s.al.filter(x => x.id !== b.id);
    else if (b.op === 'hit') { const a = s.al.find(x => x.id === b.id); if (a?.on && num(b.px) && (a.d === 'up' ? b.px >= a.p : b.px <= a.p)) { a.on = false; a.hit = { at: now, px: b.px }; a.ack = false; await this.fresh() } }
    else if (b.op === 'ack') this.ackAll();
    else if (b.op === 'sub') {
      const u = b.sub || {}; if (!okPush(u.endpoint) || u.endpoint.length > 1000 || !/^[\w-]{80,100}$/.test(u.keys?.p256dh) || !/^[\w-]{16,40}$/.test(u.keys?.auth)) return '이 브라우저의 알림 주소를 쓸 수 없어요.';
      s.subs = [...s.subs.filter(x => x.endpoint !== u.endpoint && x.endpoint !== b.old), { endpoint: u.endpoint, keys: { p256dh: u.keys.p256dh, auth: u.keys.auth } }].slice(-MAXSUB); s.err = '';
    } else if (b.op === 'unsub') s.subs = s.subs.filter(x => x.endpoint !== b.endpoint);
    else if (b.op === 'test') await this.db.setAlarm(now + 15000);
    else return '모르는 요청이에요.';
  }
  ackAll() { for (const a of this.pend()) a.ack = true; this.s.al = this.s.al.filter(a => !a.test); this.s.ak = ''; this.s.next = 0; this.s.rep = 0 }
  async alarm() { this.s.al = this.s.al.filter(a => !a.test); this.s.al.unshift({ id: 'test-' + rnd(8), s: 'TEST', n: '시험 알림', p: 1, d: 'up', on: false, mk: 0, test: true, hit: { at: Date.now(), px: 1 }, ack: false }); await this.fresh(); await this.save() }
  async fresh() { this.s.ak = rnd(18); this.s.rep = 0; await this.ring() }
  async ring() {
    const s = this.s, L = this.pend(); if (!L.length) return; s.rep++;
    s.next = s.rep > 32 ? 9e15 : Date.now() + (s.rep < 15 ? 2 : 10) * MIN;   // 2분 간격 30분, 이후 10분 간격 3시간
    const t = a => a.test ? '시험 알림이 잘 도착했어요' : `${a.n} ${money(a.p)} ${a.d === 'up' ? '이상' : '이하'} 도달`;
    const hm = a => new Date(a.hit.at + 9 * 36e5).toISOString().slice(11, 16);
    await this.push({ tag: 'price', k: s.ak, t: L.length > 1 ? `가격 알림 ${L.length}건` : t(L[0]),
      b: (L.length > 1 ? L.slice(0, 5).map(a => `${hm(a)} ${t(a)}`).join('\n') : L[0].test ? '확인을 누르면 사라집니다.' : `${hm(L[0])} 기준 ${money(L[0].hit.px)}`) + (s.rep > 1 ? '\n아직 확인하지 않은 알림이에요.' : '') });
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
  async cron() {
    if (this.busy) return; this.busy = true;
    try {
      const s = this.s, now = Date.now(), L = [...new Set(s.al.filter(a => a.on).map(a => a.s))]; let hit = false; const warn = [];
      for (const k of Object.keys(s.fail)) if (!L.includes(k)) delete s.fail[k];
      for (const k of Object.keys(s.ok)) if (!L.includes(k)) delete s.ok[k];
      await Promise.all(L.map(async k => {
        const st = isStock(k); if (st && !isOpen(k)) { delete s.fail[k]; return }      // 장이 닫힌 동안은 쉼
        const A = s.al.filter(a => a.on && a.s === k), ref = A.find(a => a.ref)?.ref;
        const n = Math.min(100, Math.max(2, Math.ceil((now - (s.ok[k] || now)) / MIN) + 2)), c = st ? await this.stock.quote(k).then(q => [{ t: now, h: q.c, l: q.c, c: q.c }], () => null) : await candles(k, n, ref);
        if (!c) { const f = s.fail[k] ||= { at: now, w: false }; if (!f.w && now - f.at >= 10 * MIN) { f.w = true; warn.push(A[0].n) } return }
        delete s.fail[k]; s.ok[k] = now; const z = c[c.length - 1];
        for (const a of s.al) if (a.on && a.s === k) {                  // 기다리는 동안 바뀐 목록도 반영
          const up = a.d === 'up', f = (up ? z.c >= a.p : z.c <= a.p) ? z.c : (x => x && (up ? x.h : x.l))(c.find(x => x.t >= a.mk && (up ? x.h >= a.p : x.l <= a.p)));
          if (f) { a.on = false; a.hit = { at: Date.now(), px: f }; a.ack = false; hit = true } else a.ref = z.c;
        }
      }));
      s.beat = Date.now();
      if (hit) await this.fresh(); else if (this.pend().length && now >= s.next - 20000) await this.ring();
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
