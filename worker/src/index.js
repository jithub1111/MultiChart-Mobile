// Multichart's Schwab helper: a small Cloudflare Worker that holds the Schwab app keys,
// signs in, keeps the sign-in fresh, and passes market data requests through to Schwab.
// It also fetches what the Fundamentals panel shows: news from Yahoo Finance and Google News,
// company details and filings from the SEC, and float data from Yahoo Finance and Finviz
// (browsers can't read those sites directly). The Active Trader panel sends Schwab orders through it (/trade/...).
// Every route except /login needs the app password (X-App-Password header).
const API = 'https://api.schwabapi.com';
const CALLBACK = 'https://127.0.0.1';
const REFRESH_LIFE = 7 * 864e5;  // Schwab ends a sign-in after 7 days

class Fail extends Error {
  constructor(msg, status = 500, code = '') { super(msg); this.status = status; this.code = code; }
}
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-App-Password',
  'Access-Control-Max-Age': '86400'
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

function sameText(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

async function tokenRequest(env, params) {
  const r = await fetch(`${API}/v1/oauth/token`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa(`${env.SCHWAB_APP_KEY}:${env.SCHWAB_APP_SECRET}`), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const why = j.error_description || j.error || r.status;
    // A fresh sign-in (pasting the code) that fails really does need doing again. A routine refresh that fails is
    // usually momentary (Schwab busy, or several requests refreshing at once when the app starts), so the app
    // retries it instead of stopping with "sign in again".
    if (params.grant_type === 'refresh_token') throw new Fail(`Schwab's sign-in check didn't go through (${why}). Retrying; if this keeps up, sign in again.`, 503, 'retry');
    throw new Fail(`Schwab sign-in failed: ${why}. Sign in again.`, 401, 'signin');
  }
  return j;
}
async function loadTokens(env) { return JSON.parse(await env.TOKENS.get('schwab') || 'null'); }
async function saveTokens(env, t) { await env.TOKENS.put('schwab', JSON.stringify(t)); }

// A fresh access token, refreshing it when it is within a minute of expiring.
async function accessToken(env, force) {
  const t = await loadTokens(env), now = Date.now();
  if (!t) throw new Fail('Not signed in to Schwab yet.', 401, 'signin');
  if (now > t.refreshExp) throw new Fail('Your weekly Schwab sign-in has expired. Sign in again.', 401, 'signin');
  if (!force && t.accessExp - 60e3 > now) return t.access;
  // When the app starts, many charts ask at once; they share one refresh instead of each asking Schwab.
  if (!refreshing) refreshing = refreshAccess(env, t).finally(() => { refreshing = null; });
  return refreshing;
}
let refreshing = null;
async function refreshAccess(env, t) {
  try {
    const j = await tokenRequest(env, { grant_type: 'refresh_token', refresh_token: t.refresh });
    t.access = j.access_token;
    t.accessExp = Date.now() + (j.expires_in || 1800) * 1000;
    if (j.refresh_token) t.refresh = j.refresh_token;
    await saveTokens(env, t);
    return t.access;
  } catch (e) {
    // Another copy of the helper may have refreshed at the same moment: use its token if there is one.
    const n = await loadTokens(env);
    if (n && n.access !== t.access && n.accessExp - 60e3 > Date.now()) return n.access;
    throw e;
  }
}
async function schwab(env, path, opt = {}) {
  for (const force of [false, true]) {
    const headers = { Authorization: 'Bearer ' + await accessToken(env, force), Accept: 'application/json' };
    if (opt.body) headers['Content-Type'] = 'application/json';
    const r = await fetch(API + path, { method: opt.method || 'GET', headers, body: opt.body ? JSON.stringify(opt.body) : undefined });
    if (r.status === 401 && !force) continue;
    const body = await r.text();
    if (!r.ok) {
      let msg = body;
      try { const j = JSON.parse(body); msg = j.message || j.error || (j.errors && j.errors.map(e => e.detail || e.title).join(', ')) || body; } catch (e) {}
      throw new Fail(`Schwab returned an error (${r.status}): ${String(msg).slice(0, 200)}`, r.status === 429 ? 429 : 502, r.status === 429 ? 'rate' : 'schwab');
    }
    // Placing or cancelling an order answers with an empty body; a new order's number is in the Location header.
    if (opt.raw) return { status: r.status, location: r.headers.get('Location') || '' };
    return JSON.parse(body);
  }
}

/* ---------- Trading (Active Trader panel) ---------- */
// Schwab has no practice mode, so every order here is real. Orders are refused until live trading is turned on
// (POST /trade/arm), and turning it off on one device turns it off everywhere.
const ARM_KEY = 'trade-armed';
const WORKING = ['AWAITING_PARENT_ORDER', 'AWAITING_CONDITION', 'AWAITING_STOP_CONDITION', 'AWAITING_MANUAL_REVIEW', 'ACCEPTED', 'AWAITING_UR_OUT',
  'PENDING_ACTIVATION', 'QUEUED', 'WORKING', 'NEW', 'AWAITING_RELEASE_TIME', 'PENDING_ACKNOWLEDGEMENT', 'PENDING_CANCEL', 'PENDING_REPLACE'];
async function tradeAccounts(env) {
  const [nums, accts] = await Promise.all([schwab(env, '/trader/v1/accounts/accountNumbers'), schwab(env, '/trader/v1/accounts')]);
  return (nums || []).map(n => {
    const a = (accts || []).map(x => x.securitiesAccount || {}).find(x => x.accountNumber === n.accountNumber) || {};
    const b = a.currentBalances || {};
    return { id: n.hashValue, label: '…' + String(n.accountNumber).slice(-4), type: a.type || '', buyingPower: b.buyingPower ?? b.cashAvailableForTrading ?? null };
  });
}
async function tradeState(env, acct) {
  const now = Date.now(), iso = t => new Date(t).toISOString().replace(/\.\d+Z$/, '.000Z');
  const [a, orders] = await Promise.all([
    schwab(env, `/trader/v1/accounts/${encodeURIComponent(acct)}?fields=positions`),
    schwab(env, `/trader/v1/accounts/${encodeURIComponent(acct)}/orders?fromEnteredTime=${iso(now - 2 * 864e5)}&toEnteredTime=${iso(now + 60e3)}&maxResults=200`)
  ]);
  const sa = a.securitiesAccount || {}, b = sa.currentBalances || {};
  return {
    buyingPower: b.buyingPower ?? b.cashAvailableForTrading ?? null,
    positions: (sa.positions || []).filter(p => p.instrument && p.instrument.symbol).map(p => ({
      sym: p.instrument.symbol, qty: (p.longQuantity || 0) - (p.shortQuantity || 0), avg: p.averagePrice || 0, dayPL: p.currentDayProfitLoss ?? null
    })),
    orders: (orders || []).filter(o => WORKING.includes(o.status)).flatMap(o => (o.orderLegCollection || []).slice(0, 1).map(l => ({
      id: String(o.orderId), sym: l.instrument && l.instrument.symbol, side: /^BUY/.test(l.instruction) ? 'buy' : 'sell', instruction: l.instruction,
      qty: o.quantity, filled: o.filledQuantity || 0, type: o.orderType, price: o.price ?? null, stop: o.stopPrice ?? null, status: o.status, session: o.session
    })))
  };
}
const INSTRUCTIONS = ['BUY', 'SELL', 'SELL_SHORT', 'BUY_TO_COVER'], ORDER_TYPES = ['LIMIT', 'STOP', 'MARKET'];
function schwabOrder(o) {
  const sym = String(o.sym || '').toUpperCase(), qty = +o.qty, price = +o.price;
  if (!/^[A-Z0-9.]{1,10}$/.test(sym)) throw new Fail('Odd symbol.', 400, 'order');
  if (!INSTRUCTIONS.includes(o.instruction) || !ORDER_TYPES.includes(o.type)) throw new Fail('Odd order.', 400, 'order');
  if (!Number.isInteger(qty) || qty < 1 || qty > 1e6) throw new Fail('Quantity must be a whole number of shares.', 400, 'order');
  if (o.type !== 'MARKET' && !(price > 0 && price < 1e6)) throw new Fail('Odd price.', 400, 'order');
  // Extended hours only take limit orders: those go in as SEAMLESS (premarket, regular and after hours).
  const out = { orderType: o.type, session: o.type === 'LIMIT' && o.ext ? 'SEAMLESS' : 'NORMAL', duration: 'DAY', orderStrategyType: 'SINGLE',
    orderLegCollection: [{ instruction: o.instruction, quantity: qty, instrument: { symbol: sym, assetType: 'EQUITY' } }] };
  const px = String(+price.toFixed(price < 1 ? 4 : 2));
  if (o.type === 'LIMIT') out.price = px;
  if (o.type === 'STOP') out.stopPrice = px;
  return out;
}
async function tradeRoute(req, env, url, p) {
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  const acct = String(body.acct || url.searchParams.get('acct') || '');
  if (p === '/trade/arm') {
    if (req.method === 'POST') { if (body.on === true) await env.TOKENS.put(ARM_KEY, '1'); else await env.TOKENS.delete(ARM_KEY); }
    return json({ armed: !!await env.TOKENS.get(ARM_KEY) });
  }
  if (p === '/trade/accounts') return json({ armed: !!await env.TOKENS.get(ARM_KEY), accounts: await tradeAccounts(env) });
  if (!/^[A-Za-z0-9]{8,80}$/.test(acct)) throw new Fail('Pick an account first.', 400, 'acct');
  if (p === '/trade/state') return json(await tradeState(env, acct));
  if (req.method !== 'POST') throw new Fail('Not found', 404, 'notfound');
  if (!await env.TOKENS.get(ARM_KEY)) throw new Fail('Live Schwab trading is turned off. Turn it on in the Active Trader panel first.', 403, 'disarmed');
  const path = `/trader/v1/accounts/${encodeURIComponent(acct)}/orders`;
  if (p === '/trade/order') {
    const r = await schwab(env, path, { method: 'POST', body: schwabOrder(body.order || {}), raw: true });
    return json({ placed: true, id: (r.location.match(/\/orders\/(\d+)/) || [])[1] || '' });
  }
  if (p === '/trade/cancel') {
    if (!/^\d{1,20}$/.test(String(body.id))) throw new Fail('Odd order number.', 400, 'order');
    await schwab(env, `${path}/${body.id}`, { method: 'DELETE', raw: true });
    return json({ cancelled: true });
  }
  throw new Fail('Not found', 404, 'notfound');
}

/* ---------- Fundamentals: news, company profile and SEC filings ---------- */
const AGENT = 'Mozilla/5.0 (compatible; MultiChart-Mobile/1.0; +https://github.com/jithub1111/MultiChart-Mobile)';
const tidy = t => t.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const tagText = (x, t) => { const m = x.match(new RegExp(`<${t}\\b[^>]*>([\\s\\S]*?)</${t}>`)); return m ? tidy(m[1]) : ''; };
async function rss(url) {
  const r = await fetch(url, { headers: { 'User-Agent': AGENT, Accept: 'application/rss+xml, application/xml, text/xml' } });
  if (!r.ok) throw new Error(`returned ${r.status}`);
  const xml = await r.text();
  return [...xml.matchAll(/<item\b[\s\S]*?<\/item>/g)].map(([x]) => ({
    title: tagText(x, 'title'), link: tagText(x, 'link'), time: Date.parse(tagText(x, 'pubDate')) || 0, source: tagText(x, 'source')
  })).filter(i => i.title && /^https?:\/\//.test(i.link));
}
// Company names as people write them in headlines: "APPLE INC" -> "APPLE".
const plainName = n => {
  let t = String(n || '').replace(/[,.]/g, ' ').replace(/\s+/g, ' ').trim(), was;
  do { was = t; t = t.replace(/\s+(inc|corp|corporation|co|company|ltd|limited|plc|sa|nv|ag|se|lp|llc|holdings?|group|common stock|class [a-z]|ordinary shares|shares|shs|com|new)$/i, '').trim(); } while (t !== was);
  return t.length > 2 ? t : '';
};
// Yahoo Finance's headlines for the ticker plus a Google News search for the ticker and company
// name, merged, without repeats, newest first.
async function news(sym, name) {
  const words = plainName(name);
  const q = (words ? `("${sym}" OR "${words}")` : `"${sym}" stock`) + ' when:14d';
  const feeds = {
    yahoo: rss(`https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(sym)}&region=US&lang=en-US`),
    google: rss(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`)
  };
  const names = Object.keys(feeds), done = await Promise.allSettled(Object.values(feeds)), got = {}, all = [];
  done.forEach((d, n) => {
    const k = names[n];
    if (d.status === 'rejected') { got[k] = String(d.reason && d.reason.message || d.reason); return; }
    got[k] = d.value.length;
    d.value.forEach(i => {
      if (k === 'yahoo') { const host = new URL(i.link).hostname; i.source = /(^|\.)yahoo\.com$/.test(host) ? 'Yahoo Finance' : host.replace(/^www\./, ''); }
      else if (i.source && i.title.endsWith(' - ' + i.source)) i.title = i.title.slice(0, -(i.source.length + 3));
      all.push(i);
    });
  });
  const seen = new Set(), cutoff = Date.now() - 30 * 864e5;
  const items = all.sort((a, b) => b.time - a.time).filter(i => {
    const key = i.title.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '').slice(0, 70);
    if (seen.has(key) || (i.time && i.time < cutoff)) return false;
    seen.add(key);
    return true;
  }).slice(0, 60);
  return { items, feeds: got };
}
// The SEC turns away automated requests that don't name a contact email, so the helper sends the
// one saved from the app (kept here in the helper, never in the app's public code).
const SEC_KEY = 'sec-contact';
const isEmail = v => typeof v === 'string' && v.length <= 120 && /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i.test(v);
async function sec(env, url, as = 'json') {
  const contact = await env.TOKENS.get(SEC_KEY);
  const agent = contact ? `MultiChart-Mobile personal app ${contact}` : AGENT;
  const r = await fetch(url, { headers: { 'User-Agent': agent, Accept: as === 'json' ? 'application/json' : 'text/plain' } });
  if (r.status === 403 && !contact) throw new Fail('The SEC asks apps that read its site to include a contact email.', 502, 'seccontact');
  if (r.status === 403) throw new Fail("The SEC's site turned the request away (403). It may be limiting requests for a while; try again later.", 502, 'sec');
  if (!r.ok) throw new Fail(`The SEC's site returned an error (${r.status}).`, 502, 'sec');
  return as === 'json' ? r.json() : r.text();
}
// The SEC's company number for a ticker, remembered for a week. Empty when the company doesn't file with the SEC.
async function cikFor(env, sym) {
  const key = 'cik:' + sym, hit = await env.TOKENS.get(key);
  if (hit !== null) return hit;
  const list = await sec(env, 'https://www.sec.gov/include/ticker.txt', 'text');
  const t = sym.toLowerCase().replace(/[./]/g, '-').replace(/[^a-z0-9-]/g, '');
  const m = t && list.match(new RegExp(`^${t}\\t(\\d+)`, 'm'));
  const cik = m ? m[1] : '';
  await env.TOKENS.put(key, cik, { expirationTtl: 7 * 86400 });
  return cik;
}
// The company's Wikipedia summary, found through Wikidata by its SEC number so it is the right company.
async function wikiSummary(cik) {
  const q = `SELECT ?a WHERE { VALUES ?c { "${cik.padStart(10, '0')}" "${cik}" } ?i wdt:P5531 ?c . ?a schema:about ?i ; schema:isPartOf <https://en.wikipedia.org/> . } LIMIT 1`;
  const r = await fetch('https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(q), { headers: { 'User-Agent': AGENT, Accept: 'application/sparql-results+json' } });
  const hit = r.ok && (await r.json()).results.bindings[0];
  if (!hit) return null;
  const page = hit.a.value, title = page.split('/wiki/')[1];
  const s = await (await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${title}`, { headers: { 'User-Agent': AGENT } })).json();
  return s.extract ? { text: s.extract, url: (s.content_urls && s.content_urls.desktop && s.content_urls.desktop.page) || page } : null;
}
async function company(env, sym) {
  const cik = String(+(await cikFor(env, sym)) || '');
  if (!cik) return { cik: null };
  const [sub, wiki] = await Promise.allSettled([sec(env, `https://data.sec.gov/submissions/CIK${cik.padStart(10, '0')}.json`), wikiSummary(cik)]);
  if (sub.status === 'rejected') throw sub.reason;
  const s = sub.value, f = s.filings.recent, a = (s.addresses && s.addresses.business) || {};
  const filings = f.form.slice(0, 80).map((form, i) => {
    const folder = `https://www.sec.gov/Archives/edgar/data/${cik}/${f.accessionNumber[i].replace(/-/g, '')}/`;
    return { form, date: f.filingDate[i], report: f.reportDate[i], items: f.items[i], desc: f.primaryDocDescription[i], url: folder + (f.primaryDocument[i] || `${f.accessionNumber[i]}-index.htm`) };
  });
  return {
    cik, name: s.name, industry: s.sicDescription, sic: s.sic, category: s.category, entityType: s.entityType,
    exchanges: s.exchanges, tickers: s.tickers, fiscalYearEnd: s.fiscalYearEnd, incorporated: s.stateOfIncorporationDescription,
    website: s.website || s.investorWebsite, phone: s.phone, description: s.description,
    address: [a.street1, a.street2, a.city, [a.stateOrCountry, a.zipCode].filter(Boolean).join(' ')].filter(Boolean).join(', '),
    formerNames: (s.formerNames || []).slice(0, 3).map(n => n.name),
    wiki: wiki.status === 'fulfilled' ? wiki.value : null,
    filings
  };
}

// Float, short interest and ownership from Yahoo Finance and Finviz, for the Key statistics tab.
// Both sites turn away requests that don't look like a browser. The answer is remembered for 6 hours,
// since these numbers change a few times a month at most.
const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36';
const BROWSER_HEADERS = { 'User-Agent': BROWSER, Accept: 'text/html,application/json,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.5' };
// "14.81B" → 14810000000, "0.71%" → 0.71, "-" → null
function numOf(t) {
  const m = String(t || '').replace(/,/g, '').match(/^\s*(-?\d+(?:\.\d+)?)\s*([KMBT%]?)/i);
  if (!m) return null;
  return +m[1] * ({ K: 1e3, M: 1e6, B: 1e9, T: 1e12 }[m[2].toUpperCase()] || 1);
}
// Yahoo's data needs a cookie and a matching "crumb", which last about a day.
async function yahooSession(env, fresh) {
  if (!fresh) { const s = await env.TOKENS.get('yahoo-session', 'json'); if (s) return s; }
  const r = await fetch('https://fc.yahoo.com/', { headers: BROWSER_HEADERS, redirect: 'manual' });
  const raw = r.headers.getSetCookie ? r.headers.getSetCookie() : (r.headers.get('set-cookie') || '').split(/,(?=\s*[A-Za-z0-9_]+=)/);
  const cookie = raw.map(c => c.split(';')[0].trim()).filter(c => c.includes('=')).join('; ');
  if (!cookie) throw new Error('gave no sign-in cookie');
  let crumb = '';
  for (const host of ['query1', 'query2']) {
    const c = await fetch(`https://${host}.finance.yahoo.com/v1/test/getcrumb`, { headers: { ...BROWSER_HEADERS, Cookie: cookie } });
    crumb = c.ok ? (await c.text()).trim() : '';
    if (crumb && !/[<\s]|Unauthorized/.test(crumb)) break;
    crumb = '';
  }
  if (!crumb) throw new Error('gave no crumb');
  const s = { cookie, crumb };
  await env.TOKENS.put('yahoo-session', JSON.stringify(s), { expirationTtl: 86400 });
  return s;
}
async function yahooFloat(env, sym) {
  const ysym = sym.replace(/[./]/g, '-');  // BRK.B is BRK-B on Yahoo
  for (const fresh of [false, true]) {
    const s = await yahooSession(env, fresh);
    const r = await fetch(`https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(ysym)}?modules=defaultKeyStatistics&crumb=${encodeURIComponent(s.crumb)}`, { headers: { ...BROWSER_HEADERS, Cookie: s.cookie } });
    if ((r.status === 401 || r.status === 403) && !fresh) continue;  // the session ran out: get a new one
    if (r.status === 404) return null;  // Yahoo doesn't know this symbol
    if (!r.ok) throw new Error(`returned ${r.status}`);
    const j = await r.json(), k = j.quoteSummary && j.quoteSummary.result && j.quoteSummary.result[0] && j.quoteSummary.result[0].defaultKeyStatistics;
    if (!k) return null;
    const raw = x => k[x] && typeof k[x].raw === 'number' ? k[x].raw : null, pct = x => raw(x) == null ? null : raw(x) * 100;
    return {
      float: raw('floatShares'), outstanding: raw('sharesOutstanding') ?? raw('impliedSharesOutstanding'),
      short: raw('sharesShort'), shortFloat: pct('shortPercentOfFloat'), shortRatio: raw('shortRatio'),
      insiders: pct('heldPercentInsiders'), institutions: pct('heldPercentInstitutions'),
      shortDate: raw('dateShortInterest') && raw('dateShortInterest') * 1000
    };
  }
}
// One-minute bars with premarket from Yahoo's chart data, as Schwab-style candles (datetime in ms).
async function yahooMinutes(env, sym, from, to) {
  const ysym = sym.replace(/[./]/g, '-'), p1 = Math.floor(from / 1000), p2 = Math.ceil(to / 1000);
  const src = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ysym)}?interval=1m&includePrePost=true&period1=${p1}&period2=${p2}`;
  const cache = caches.default, key = new Request(`https://early.cache/${encodeURIComponent(ysym)}/${p1}/${Math.floor(p2 / 60)}`);
  const hit = await cache.match(key);
  if (hit) return hit.json();
  let r = await fetch(src, { headers: BROWSER_HEADERS });
  if (r.status === 401 || r.status === 403 || r.status === 429) {
    const s = await yahooSession(env, false).catch(() => null);
    if (s) r = await fetch(src + `&crumb=${encodeURIComponent(s.crumb)}`, { headers: { ...BROWSER_HEADERS, Cookie: s.cookie } });
  }
  if (r.status === 404) return [];
  if (!r.ok) throw new Fail(`Yahoo's minute data returned ${r.status}.`, 502, 'yahoo');
  const j = await r.json(), res = j.chart && j.chart.result && j.chart.result[0];
  const t = (res && res.timestamp) || [], q = (res && res.indicators && res.indicators.quote && res.indicators.quote[0]) || {};
  const out = [];
  t.forEach((ts, i) => {
    const o = q.open && q.open[i], h = q.high && q.high[i], l = q.low && q.low[i], c = q.close && q.close[i];
    if ([o, h, l, c].every(v => typeof v === 'number' && v > 0)) out.push({ datetime: ts * 1000, open: o, high: h, low: l, close: c, volume: (q.volume && q.volume[i]) || 0 });
  });
  await cache.put(key, new Response(JSON.stringify(out), { headers: { 'Cache-Control': 'max-age=60' } }));
  return out;
}
// Finviz's quote page has a "snapshot" table of label and value cells side by side.
async function finvizFloat(sym) {
  const r = await fetch(`https://finviz.com/quote.ashx?t=${encodeURIComponent(sym.replace(/[./]/g, '-'))}&p=d`, { headers: BROWSER_HEADERS });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`returned ${r.status}`);
  const html = await r.text(), t = html.match(/<table[^>]*snapshot-table2[^>]*>([\s\S]*?)<\/table>/);
  if (!t) return null;  // Finviz doesn't cover this symbol (OTC stocks, for one)
  const cells = [...t[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map(m => tidy(m[1])), v = {};
  for (let i = 0; i + 1 < cells.length; i += 2) v[cells[i]] = cells[i + 1];
  const [sf, sr] = (v['Short Float / Ratio'] || '').split('/');
  return {
    float: numOf(v['Shs Float']), outstanding: numOf(v['Shs Outstand']),
    short: numOf(v['Short Interest']), shortFloat: numOf(v['Short Float'] || sf), shortRatio: numOf(v['Short Ratio'] || sr),
    insiders: numOf(v['Insider Own']), institutions: numOf(v['Inst Own'])
  };
}
async function floatData(env, sym) {
  const key = 'float:' + sym, hit = await env.TOKENS.get(key, 'json');
  if (hit) return hit;
  const got = await Promise.allSettled([yahooFloat(env, sym), finvizFloat(sym)]), out = { at: Date.now(), errors: {} };
  ['yahoo', 'finviz'].forEach((k, i) => {
    if (got[i].status === 'fulfilled') out[k] = got[i].value;
    else out.errors[k] = String(got[i].reason && got[i].reason.message || got[i].reason).slice(0, 120);
  });
  if (!Object.keys(out.errors).length) await env.TOKENS.put(key, JSON.stringify(out), { expirationTtl: 6 * 3600 });
  return out;
}

async function route(req, env, url) {
  const p = url.pathname.replace(/\/+$/, '') || '/';
  if (p === '/') return new Response('Multichart Schwab helper is running.', { headers: cors });
  if (p === '/login') {
    return Response.redirect(`${API}/v1/oauth/authorize?client_id=${encodeURIComponent(env.SCHWAB_APP_KEY)}&redirect_uri=${encodeURIComponent(CALLBACK)}`, 302);
  }
  if (!env.APP_PASSWORD || !sameText(req.headers.get('X-App-Password') || '', env.APP_PASSWORD)) {
    throw new Fail('Wrong app password.', 401, 'password');
  }
  if (p === '/token' && req.method === 'POST') {
    const { url: pasted = '' } = await req.json().catch(() => ({}));
    const m = String(pasted).match(/[?&]code=([^&#\s]+)/);
    if (!m) throw new Fail('That address has no sign-in code in it. Copy the whole address from the page Schwab sent you to.', 400, 'code');
    const j = await tokenRequest(env, { grant_type: 'authorization_code', code: decodeURIComponent(m[1]), redirect_uri: CALLBACK });
    const now = Date.now();
    await saveTokens(env, { access: j.access_token, accessExp: now + (j.expires_in || 1800) * 1000, refresh: j.refresh_token, refreshExp: now + REFRESH_LIFE });
    await env.TOKENS.delete('streamer');
    return json({ signedIn: true, refreshExp: now + REFRESH_LIFE });
  }
  if (p === '/status') {
    const t = await loadTokens(env);
    return json({ signedIn: !!t && Date.now() < t.refreshExp, refreshExp: t ? t.refreshExp : null });
  }
  if (p === '/session') {
    const access = await accessToken(env);
    let streamer = JSON.parse(await env.TOKENS.get('streamer') || 'null');
    if (!streamer) {
      const pref = await schwab(env, '/trader/v1/userPreference');
      streamer = (pref.streamerInfo || [])[0];
      if (!streamer) throw new Fail('Schwab did not return streaming details for this account.', 502, 'schwab');
      await env.TOKENS.put('streamer', JSON.stringify(streamer));
    }
    const t = await loadTokens(env);
    return json({ accessToken: access, accessExp: t.accessExp, refreshExp: t.refreshExp, streamer });
  }
  if (p === '/settings') {
    if (req.method === 'POST') {
      const { secContact } = await req.json().catch(() => ({}));
      if (secContact === '') await env.TOKENS.delete(SEC_KEY);
      else if (isEmail(String(secContact || '').trim())) await env.TOKENS.put(SEC_KEY, String(secContact).trim());
      else throw new Fail('That does not look like an email address.', 400, 'email');
    }
    return json({ secContact: await env.TOKENS.get(SEC_KEY) || '' });
  }
  // The desktop app's last layout and settings, saved when it closes, so another device can open the same setup.
  if (p === '/setup') {
    if (req.method === 'POST') {
      const text = await req.text();
      if (text.length > 4e6) throw new Fail('That setup is too large to save.', 413, 'size');
      let body;
      try { body = JSON.parse(text); } catch (e) { throw new Fail('That setup could not be read.', 400, 'setup'); }
      if (!body || typeof body.data !== 'object' || !body.data) throw new Fail('That setup is empty.', 400, 'setup');
      const data = Object.fromEntries(Object.entries(body.data).filter(([k, v]) => /^multichart-[\w-]+$/.test(k) && typeof v === 'string'));
      // The save it replaces moves into a short history (newest first), so a mistake can be undone. A save
      // identical to the last one changes nothing.
      const prevText = await env.TOKENS.get('setup:last');
      const prev = prevText ? JSON.parse(prevText) : null;
      if (prev && JSON.stringify(prev.data) === JSON.stringify(data)) return json({ saved: true, same: true });
      if (prev && prev.at) {
        await env.TOKENS.put('setup:old:' + prev.at, prevText, { expirationTtl: 30 * 86400 });
        const hist = [prev.at, ...JSON.parse(await env.TOKENS.get('setup:hist') || '[]').filter(t => t !== prev.at)];
        for (const t of hist.slice(SETUP_KEEP)) await env.TOKENS.delete('setup:old:' + t);
        await env.TOKENS.put('setup:hist', JSON.stringify(hist.slice(0, SETUP_KEEP)));
      }
      await env.TOKENS.put('setup:last', JSON.stringify({ at: Date.now(), from: String(body.from || '').slice(0, 60), data }));
      return json({ saved: true });
    }
    // ?list=1 gives the times of the earlier saves; ?at=<time> gives one of them.
    if (url.searchParams.get('list')) {
      const hist = JSON.parse(await env.TOKENS.get('setup:hist') || '[]');
      const last = JSON.parse(await env.TOKENS.get('setup:last') || 'null');
      return json({ last: last ? last.at : 0, earlier: hist });
    }
    const at = url.searchParams.get('at');
    if (at) {
      if (!/^\d{1,15}$/.test(at)) throw new Fail('Odd setup time.', 400, 'setup');
      return json(JSON.parse(await env.TOKENS.get('setup:old:' + at) || 'null') || { at: 0 });
    }
    return json(JSON.parse(await env.TOKENS.get('setup:last') || 'null') || { at: 0 });
  }
  // Schwab's minute history leaves out today's 4:00-7:00 AM premarket until the next day, so the app fills
  // that stretch from Yahoo's one-minute chart (same shape as Schwab's candles). Cached for a minute.
  if (p === '/early') {
    const sym = String(url.searchParams.get('symbol') || '').toUpperCase(), from = +url.searchParams.get('from'), to = +url.searchParams.get('to');
    if (!/^[A-Z0-9.\/-]{1,12}$/.test(sym) || !(from > 0) || !(to > from) || to - from > 864e5) throw new Fail('Odd request.', 400, 'early');
    return json({ candles: await yahooMinutes(env, sym, from, to) });
  }
  if (p.startsWith('/trade/')) return tradeRoute(req, env, url, p);
  if (p === '/pricehistory' || p === '/quotes' || p === '/instruments') return json(await schwab(env, `/marketdata/v1${p}${url.search}`));
  const sym = (url.searchParams.get('symbol') || '').toUpperCase().trim();
  if ((p === '/news' || p === '/company' || p === '/float') && !/^[A-Z0-9.\/^-]{1,12}$/.test(sym)) throw new Fail('Missing or odd symbol.', 400, 'symbol');
  if (p === '/news') return json(await news(sym, url.searchParams.get('name') || ''));
  if (p === '/company') return json(await company(env, sym));
  if (p === '/float') return json(await floatData(env, sym));
  throw new Fail('Not found', 404, 'notfound');
}

const SETUP_KEEP = 20; // earlier desktop setups kept for undo

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try { return await route(req, env, new URL(req.url)); }
    catch (e) { return json({ error: e.message, code: e.code || 'error' }, e.status || 500); }
  }
};
