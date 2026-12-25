/* 실제 주식 시세 (한국투자증권 Open API). 시세 조회만 하고 주문 기능은 없습니다.
   인증키는 Cloudflare의 Secret(KIS_KEY, KIS_SECRET)에만 두고 이 저장소에는 넣지 않습니다.
   종목 표기: K:005930 국내, N:AAPL 나스닥, Y:KO 뉴욕, A:SPY 아멕스 */
const API = 'https://openapi.koreainvestment.com:9443', MST = 'https://new.real.download.dws.co.kr/common/master/';
const EX = { N: 'NAS', Y: 'NYS', A: 'AMS' }, EXN = { N: '나스닥', Y: '뉴욕', A: '아멕스' }, DAY = 864e5;
export const isStock = s => /^(K:[0-9A-Z]{6,7}|[NYA]:[A-Z0-9./]{1,12})$/.test(s);
/* 흔히 부르는 이름과 종목 목록의 이름이 다른 경우 */
const NICK = { 네이버: 'NAVER', 구글: '알파벳', 메타: 'META', 페이스북: 'META', 포스코: 'POSCO홀딩스', 하이닉스: 'SK하이닉스' };
const wait = ms => new Promise(f => setTimeout(f, ms));
const ymd = t => new Date(t).toISOString().slice(0, 10).replace(/-/g, '');
const day = s => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
/* 봉의 시작 날짜: 주봉은 월요일, 월봉은 1일 */
const start = (t, tf) => { const d = new Date(t); return tf === '1w' ? t - (d.getUTCDay() + 6) % 7 * DAY : tf === '1M' ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) : t };
/* 정규장 시간인지 (공휴일은 구분하지 않음) */
export function isOpen(s, now = Date.now()) {
  const kr = s[0] === 'K', p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: kr ? 'Asia/Seoul' : 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map(x => [x.type, x.value]));
  const m = +p.hour * 60 + +p.minute; return !/Sat|Sun/.test(p.weekday) && (kr ? m >= 540 && m <= 935 : m >= 570 && m <= 965);
}
async function unzip(buf) {
  const v = new DataView(buf); let e = buf.byteLength - 22; while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw Error('zip');
  const c = v.getUint32(e + 16, true), m = v.getUint16(c + 10, true), n = v.getUint32(c + 20, true), l = v.getUint32(c + 42, true), o = l + 30 + v.getUint16(l + 26, true) + v.getUint16(l + 28, true);
  const d = buf.slice(o, o + n); return m ? new Response(new Response(d).body.pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer() : d;
}
/* 종목 파일의 뒤쪽 고정 길이(글자) 앞까지가 코드와 이름 */
export function parseKr(text, tail, k) {
  return text.split(/\r?\n/).flatMap(r => { if (r.length <= tail + 21) return []; const h = r.slice(0, -tail), g = r.slice(-tail).slice(0, 2), c = h.slice(0, 9).trim(), n = h.slice(21).trim(); return /^(ST|EF|FS|DR|RT|MF|IF)$/.test(g) && /^[0-9A-Z]{6}$/.test(c) && n ? [['K:' + c, n, '', g === 'EF' ? 'ETF' : k]] : [] });
}
export function parseUs(text, x) {
  return text.split(/\r?\n/).flatMap(r => { const f = r.split('\t').map(q => q.trim()), s = x + ':' + f[4]; return f.length > 8 && (f[8] === '2' || f[8] === '3') && isStock(s) ? [[s, f[6] || f[7], f[7] || '', EXN[x] + (f[8] === '3' ? ' ETF' : '')]] : [] });
}

export class Stock {
  constructor(db, env) { this.db = db; this.env = env; this.line = Promise.resolve(); this.gap = 70 }
  async token(renew) {
    const { KIS_KEY: k, KIS_SECRET: x } = this.env; if (!k || !x) throw Error('한국투자증권 인증키가 아직 서버에 등록되지 않았어요.');
    this.tk ||= await this.db.get('kis') || null;
    if (!renew && this.tk?.k === k.slice(-6) && this.tk.exp > Date.now() + 6e5) return this.tk.t;
    if (this.bad > Date.now()) throw Error('한국투자증권 인증에 실패했어요. 인증키를 확인하고 1분 뒤 다시 해 주세요.');
    return this.job ||= (async () => {                               // 발급은 1분에 한 번만 가능
      try {
        const r = await fetch(API + '/oauth2/tokenP', { method: 'POST', signal: AbortSignal.timeout(8000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'client_credentials', appkey: k.trim(), appsecret: x.trim() }) });
        const j = await r.json().catch(() => ({})); if (!j.access_token) { this.bad = Date.now() + 65000; throw Error(`한국투자증권 인증에 실패했어요. 인증키를 확인해 주세요. (${j.error_code || r.status})`) }
        this.tk = { t: j.access_token, k: k.slice(-6), exp: Date.now() + (+j.expires_in || 86400) * 1000 }; await this.db.put('kis', this.tk); return this.tk.t;
      } finally { this.job = null }
    })();
  }
  turn() { return this.line = this.line.then(() => wait(this.gap)) }
  async call(path, tr, q) {
    for (let i = 0, renew = false; ; i++) {
      const t = await this.token(renew); renew = false; await this.turn(); let j = {}, r;
      try {
        r = await fetch(`${API}/uapi/${path}?${new URLSearchParams(q)}`, { signal: AbortSignal.timeout(8000), headers: { 'content-type': 'application/json; charset=utf-8', authorization: 'Bearer ' + t, appkey: this.env.KIS_KEY.trim(), appsecret: this.env.KIS_SECRET.trim(), tr_id: tr, custtype: 'P' } });
        j = await r.json();
      } catch { if (i < 1) continue; throw Error('한국투자증권에 연결하지 못했어요. 잠시 후 다시 해 주세요.') }
      if (j.rt_cd === '0') { this.gap = Math.max(70, this.gap - 20); return j }
      if (j.msg_cd === 'EGW00201' && i < 4) { this.gap = 350; await wait(400 * (i + 1)); continue }   // 초당 호출 수 초과
      if (/EGW0012[13]/.test(j.msg_cd) && i < 1) { renew = true; continue }                            // 토큰 만료
      throw Error(`시세를 받지 못했어요. (${j.msg_cd || r.status})`);
    }
  }
  /* 한 번에 약 100봉씩, 최신 봉부터 pages번 거슬러 올라감. 결과: [시각, 시, 고, 저, 종, 거래량] */
  async bars(s, tf, end, pages) {
    const kr = s[0] === 'K', M = new Map(); let to = end || Date.now() + 9 * 36e5, more = true;
    for (let i = 0; i < pages && more; i++) {
      let R, from;
      if (kr) {
        from = start(day(ymd(to - { '1d': 139, '1w': 690, '1M': 2950 }[tf] * DAY)), tf);
        R = (await this.call('domestic-stock/v1/quotations/inquire-daily-itemchartprice', 'FHKST03010100', { FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: s.slice(2), FID_INPUT_DATE_1: ymd(from), FID_INPUT_DATE_2: ymd(to), FID_PERIOD_DIV_CODE: { '1d': 'D', '1w': 'W', '1M': 'M' }[tf], FID_ORG_ADJ_PRC: '0' })).output2;
      } else R = (await this.call('overseas-price/v1/quotations/dailyprice', 'HHDFS76240000', { AUTH: '', EXCD: EX[s[0]], SYMB: s.slice(2), GUBN: { '1d': '0', '1w': '1', '1M': '2' }[tf], BYMD: ymd(to), MODP: '1' })).output2;
      const L = (R || []).map(r => kr ? [r.stck_bsop_date, r.stck_oprc, r.stck_hgpr, r.stck_lwpr, r.stck_clpr, r.acml_vol] : [r.xymd, r.open, r.high, r.low, r.clos, r.tvol]).filter(r => /^\d{8}$/.test(r[0]) && +r[4] > 0);
      let min = Infinity, add = 0;
      for (const [d, ...x] of L) {
        const t = start(day(d), tf), [o, h, l, c, v] = x.map(Number); min = Math.min(min, t); if (M.has(t)) continue; add++;
        M.set(t, o > 0 && h > 0 && l > 0 ? [t, o, h, l, c, v || 0] : [t, c, c, c, c, 0]);       // 거래 정지일은 시·고·저가 0으로 옴
      }
      if (!add) more = false; else to = (kr ? from : min) - DAY;
    }
    return { b: [...M.values()].sort((a, b) => a[0] - b[0]), more };
  }
  async quote(s) {
    if (s[0] === 'K') { const o = (await this.call('domestic-stock/v1/quotations/inquire-price', 'FHKST01010100', { FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: s.slice(2) })).output || {}; if (!(+o.stck_prpr > 0)) throw Error('없는 종목이에요.'); return { c: +o.stck_prpr, o: +o.stck_sdpr || +o.stck_prpr } }
    const o = (await this.call('overseas-price/v1/quotations/price', 'HHDFS00000300', { AUTH: '', EXCD: EX[s[0]], SYMB: s.slice(2) })).output || {}, c = +o.last || +o.base; if (!(c > 0)) throw Error('없는 종목이에요.'); return { c, o: +o.base || c };
  }
  /* 전체 종목 목록은 하루 한 번만 받음 */
  async list() {
    const now = Date.now(); if (this.L && now - this.L.at < DAY) return this.L.a; if (!this.L) this.L = await this.db.get('list') || null;
    if (this.L && now - this.L.at < DAY || this.lbad > now) return this.L?.a || [];
    return this.ljob ||= (async () => {
      try {
        const get = async (f, p) => { const r = await fetch(MST + f, { signal: AbortSignal.timeout(9000) }); if (!r.ok) throw Error(); return p(new TextDecoder('euc-kr').decode(await unzip(await r.arrayBuffer()))) };
        const a = (await Promise.all([get('kospi_code.mst.zip', t => parseKr(t, 227, '코스피')), get('kosdaq_code.mst.zip', t => parseKr(t, 221, '코스닥')), ...[['N', 'nas'], ['Y', 'nys'], ['A', 'ams']].map(([x, f]) => get(f + 'mst.cod.zip', t => parseUs(t, x)))])).flat();
        if (a.length < 1000) throw Error(); this.L = { at: now, a }; await this.db.put('list', this.L).catch(() => { }); return a;
      } catch { this.lbad = now + 6e5; return this.L?.a || [] } finally { this.ljob = null }
    })();
  }
  async find(q) {
    const z = x => x.replace(/\s/g, '').toUpperCase(), w = z(String(q)).slice(0, 30), u = NICK[w] || w; if (!u) return [];
    const L = await this.list(), sc = ([s, n, e]) => { const c = s.slice(2), a = z(n), b = z(e); return c === u || a === u ? 0 : a.startsWith(u) ? 1 : c.startsWith(u) ? 2 : b.startsWith(u) ? 3 : a.includes(u) || u.length > 2 && b.includes(u) ? 4 : 9 };
    const H = L.map(x => [sc(x), x]).filter(x => x[0] < 9).sort((a, b) => a[0] - b[0] || a[1][1].length - b[1][1].length).slice(0, 25).map(([, [s, n, , k]]) => ({ s, n: n.slice(0, 40), k }));
    if (H.length || L.length) return H;
    /* 목록을 못 받았을 때는 코드나 티커로 직접 확인 */
    if (/^\d[0-9A-Z]{5}$/.test(u)) { const j = await this.call('domestic-stock/v1/quotations/inquire-daily-itemchartprice', 'FHKST03010100', { FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: u, FID_INPUT_DATE_1: ymd(Date.now() - 9 * DAY), FID_INPUT_DATE_2: ymd(Date.now()), FID_PERIOD_DIV_CODE: 'D', FID_ORG_ADJ_PRC: '0' }).catch(() => ({})), n = j.output1?.hts_kor_isnm; return n ? [{ s: 'K:' + u, n, k: '국내' }] : [] }
    if (/^[A-Z][A-Z./]{0,7}$/.test(u)) for (const x of 'NYA') try { await this.quote(x + ':' + u); return [{ s: x + ':' + u, n: u, k: EXN[x] }] } catch (e) { if (!/없는 종목|시세를 받지/.test(e.message)) throw e }
    return [];
  }
  async run(b) {
    if (b.do === 'find') { await this.token(); return { list: await this.find(b.q || '') } }
    if (b.do === 'bars') { if (!isStock(b.s) || !['1d', '1w', '1M'].includes(b.tf)) throw Error('종목이나 봉이 올바르지 않아요.'); return this.bars(b.s, b.tf, Number.isFinite(b.end) ? b.end : 0, Math.min(10, Math.max(1, b.n | 0))) }
    if (b.do === 'quote') { const L = (Array.isArray(b.s) ? b.s : []).filter(isStock).slice(0, 50), q = {}; let e = ''; await Promise.all(L.map(async s => { try { q[s] = { ...await this.quote(s), open: isOpen(s) } } catch (x) { e = x.message } })); return { q, e } }
    throw Error('모르는 요청이에요.');
  }
}
