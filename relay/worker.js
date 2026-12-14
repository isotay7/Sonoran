// Sonoran relay: catches leads from Thumbtack (and later Stripe, Gmail, website)
// and saves them into the private sonoran-data repo. Runs on Cloudflare Workers.
//
// Settings (Cloudflare > Worker > Settings > Variables and Secrets):
//   GH_TOKEN   (secret)  GitHub key that can read/write sonoran-data contents
//   HOOK_KEY   (secret)  any long random password; senders must include it
//   REPO       (text)    isotay7/sonoran-data
//   PUSHOVER_APP  (secret, optional)  Pushover app token
//   PUSHOVER_USERS (secret, optional) Pushover user keys, comma separated
//   APP_URL    (text, optional) https://isotay7.github.io/Sonoran/

const AZ = -7 * 3600e3;
const azIso = (d = new Date()) => new Date(d.getTime() + AZ).toISOString().slice(0, 19) + '-07:00';

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/') return new Response('Sonoran relay is running.', { status: 200 });
    // Phone-friendly test: open /test?key=HOOK_KEY in a browser to drop a test lead into Sonoran.
    if (req.method === 'GET' && url.pathname === '/test') {
      if (!env.HOOK_KEY || url.searchParams.get('key') !== env.HOOK_KEY) return new Response('Wrong key', { status: 401 });
      try {
        await handleManual({ name: 'Test Lead', zip: '85396', service: 'biweekly', sqft: 2000, source: 'Website', notes: 'Test from the relay. Mark it Lost.' }, env);
        return new Response('Test lead sent. Open Sonoran and look for "Test Lead".', { status: 200 });
      } catch (e) { return new Response('Relay error: ' + e.message, { status: 500 }); }
    }
    // Phone-friendly test of a Thumbtack lead + alert: /test-tt?key=HOOK_KEY
    if (req.method === 'GET' && url.pathname === '/test-tt') {
      if (!env.HOOK_KEY || url.searchParams.get('key') !== env.HOOK_KEY) return new Response('Wrong key', { status: 401 });
      try {
        await handleThumbtack({ event: { eventType: 'NegotiationCreatedV4' }, data: { negotiationID: 'test-' + Date.now(), customer: { firstName: 'Test', lastName: 'Lead', phone: '' },
          request: { category: { name: 'House Cleaning' }, description: 'Test lead from the relay. Reject it in Sonoran.', location: { city: 'Buckeye', zipCode: '85326' },
            details: [{ question: 'Number of bedrooms', answer: '2 bedrooms' }, { question: 'Number of bathrooms', answer: '2 bathrooms' }, { question: 'Frequency', answer: 'Once a month' }] }, leadPrice: '$0.00' } }, env);
        return new Response('Test Thumbtack lead sent. Check your phone alert and Sonoran for "Test Lead".', { status: 200 });
      } catch (e) { return new Response('Relay error: ' + e.message, { status: 500 }); }
    }
    // Public quote form on the website (no key: hidden-field bot trap + size limits instead)
    if (url.pathname === '/quote') {
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (req.method !== 'POST') return new Response('Not found', { status: 404, headers: cors });
      let q = {}; try { q = JSON.parse((await req.text()).slice(0, 4000)); } catch {}
      if (q.website || !q.name || !q.phone) return new Response('ok', { status: 200, headers: cors });
      const clip = (v, n) => String(v ?? '').slice(0, n);
      const lead = { name: clip(q.name, 60), phone: clip(q.phone, 20), city: clip(q.city, 40), zip: clip(q.zip, 10),
        service: ['biweekly', 'monthly', 'onetime', 'deep', 'moveout', 'junk'].includes(q.service) ? q.service : 'onetime',
        beds: Number(q.beds) || null, baths: Number(q.baths) || null, sqft: Number(q.sqft) || null, source: 'Website',
        notes: (q.src ? `[Came from: ${clip(q.src, 40)}] ` : '') + clip(q.notes, 600), via: clip(q.src, 40) };
      ctx.waitUntil(handleManual(lead, env).catch(e => console.log('quote error', e.stack)));
      return new Response('ok', { status: 200, headers: cors });
    }
    // Thumbtack may check the address with a quick request before saving. Always answer OK here.
    if (url.pathname === '/thumbtack' && req.method !== 'POST') return new Response('ok', { status: 200 });
    if (req.method !== 'POST') return new Response('Not found', { status: 404 });

    // Check the shared password: header, basic auth, or ?key=
    const auth = req.headers.get('authorization') || '';
    let basicPass = '';
    if (auth.startsWith('Basic ')) { try { basicPass = atob(auth.slice(6)).split(':').slice(1).join(':'); } catch {} }
    const given = req.headers.get('x-sonoran-key') || basicPass || url.searchParams.get('key') || '';
    const authorized = !!env.HOOK_KEY && given === env.HOOK_KEY;
    // For Thumbtack, answer OK even to unverified or empty requests (its save-time check),
    // but only act on requests that carry the right key.
    if (!authorized) return url.pathname === '/thumbtack' ? new Response('ok', { status: 200 }) : new Response('Unauthorized', { status: 401 });

    let body;
    const raw = await req.text();
    try { body = raw ? JSON.parse(raw) : {}; } catch { return new Response('ok', { status: 200 }); }
    if (!raw || !Object.keys(body).length) return new Response('ok', { status: 200 });

    // Answer right away (Thumbtack wants a reply within 5 seconds), finish the work in the background.
    if (url.pathname === '/thumbtack') ctx.waitUntil(handleThumbtack(body, env).catch(e => console.log('thumbtack error', e.stack)));
    else if (url.pathname === '/lead') ctx.waitUntil(handleManual(body, env).catch(e => console.log('lead error', e.stack)));
    else return new Response('Not found', { status: 404 });
    return new Response('ok', { status: 200 });
  },
  // Every 30 minutes: phone alert for follow-ups that are due (Thumbtack replies still go out by hand)
  async scheduled(event, env, ctx) { ctx.waitUntil(followUps(env).catch(e => console.log('followups error', e.stack))); }
};

/* ---------- Follow-up alerts ---------- */
async function followUps(env) {
  if (!env.PUSHOVER_APP || !env.PUSHOVER_USERS) return;
  const hour = new Date(Date.now() + AZ).getUTCHours();
  if (hour < 8 || hour >= 20) return; // no buzzing at night (Arizona time)
  const { data: cfg } = await readJSON(env, 'data/config.json', null);
  if (!cfg) return;
  const now = Date.now(), alerts = [];
  await edit(env, 'data/leads.json', { version: 1, leads: [] }, d => {
    alerts.length = 0; // a retry after a save conflict starts fresh
    for (const l of d.leads) {
      if (alerts.length >= 5) break;
      let due = null, label = '', replyId = null;
      if (['Replied', 'Quoted', 'Follow-up'].includes(l.stage) && l.lastOutAt) {
        const st = cfg.followUp?.steps?.[l.followStep || 0];
        if (st) { due = new Date(l.lastOutAt).getTime() + st.after * 60000; label = st.label; replyId = st.reply; }
      } else if (l.nextAction && l.nextDue && !['Lost', 'Rejected'].includes(l.stage)) {
        due = new Date(l.nextDue).getTime(); label = l.nextAction;
      }
      if (!due || due > now || now - due > 3 * 864e5) continue; // not due yet, or too old to nag about
      const key = `${label}@${due}`;
      if (l.alerted === key) continue;
      l.alerted = key;
      const tpl = replyId && (cfg.replies || []).find(r => r.id === replyId);
      const text = tpl ? tpl.text.replaceAll('{first}', String(l.name || '').split(' ')[0]).replaceAll('{price}', l.quote ? String(l.quote) : '[price]') : '';
      alerts.push({ title: `Follow up: ${l.name}`, msg: `${label}${text ? '\n\nCopy and send:\n' + text : ''}` });
    }
    if (!alerts.length) return false;
  }, 'Relay: follow-up alerts sent');
  for (const a of alerts) await push(env, a.title, a.msg.slice(0, 1020));
}

/* ---------- GitHub storage ---------- */
async function gh(env, path, opts = {}) {
  return fetch(`https://api.github.com/repos/${env.REPO}/contents/${path}`, {
    ...opts,
    headers: { 'Authorization': `Bearer ${env.GH_TOKEN}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'sonoran-relay', 'X-GitHub-Api-Version': '2022-11-28', ...(opts.headers || {}) }
  });
}
const dec = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\n/g, '')), c => c.charCodeAt(0)));
const enc = str => { const b = new TextEncoder().encode(str); let s = ''; b.forEach(x => s += String.fromCharCode(x)); return btoa(s); };

async function readJSON(env, path, fallback) {
  const r = await gh(env, path);
  if (r.status === 404) return { data: fallback, sha: undefined };
  if (!r.ok) throw new Error(`read ${path} ${r.status}`);
  const j = await r.json();
  return { data: JSON.parse(dec(j.content)), sha: j.sha };
}
// Read, change, write. Retries if someone else saved at the same moment.
async function edit(env, path, fallback, change, message) {
  for (let i = 0; i < 4; i++) {
    const { data, sha } = await readJSON(env, path, fallback);
    const changed = change(data);
    if (changed === false) return data;
    const r = await gh(env, path, { method: 'PUT', body: JSON.stringify({ message, content: enc(JSON.stringify(data, null, 2) + '\n'), sha }) });
    if (r.ok) return data;
    if (r.status !== 409 && r.status !== 422) throw new Error(`write ${path} ${r.status}`);
    await new Promise(res => setTimeout(res, 400 * (i + 1)));
  }
  throw new Error(`could not save ${path}`);
}

/* ---------- helpers ---------- */
function findObj(o, test, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 6) return null;
  if (test(o)) return o;
  for (const v of Object.values(o)) { const f = findObj(v, test, depth + 1); if (f) return f; }
  return null;
}
function guessService(text) {
  const t = text.toLowerCase();
  if (/junk|haul|removal|dump/.test(t)) return 'junk';
  if (/commercial|office|business|retail/.test(t)) return 'commercial';
  if (/move[- ]?out|move[- ]?in|moving/.test(t)) return 'moveout';
  if (/deep clean/.test(t)) return 'deep';
  if (/once a month|monthly|every month|every 4 weeks/.test(t)) return 'monthly';
  if (/every (2|two) weeks|biweekly|bi-weekly|every other week|every week|weekly|recurring/.test(t)) return 'biweekly';
  if (/just once|one[- ]time|once/.test(t)) return 'onetime';
  if (/deep/.test(t)) return 'deep';
  return 'onetime';
}
// Shared pricing for first replies (kept identical in index.html and relay/worker.js)
function quickPricing(cfg, lead){
  const beds = Number(lead.beds) || null, baths = Number(lead.baths) || null, sqft = Number(lead.sqft) || null;
  const svc = lead.service;
  const home = sqft ? `${Number(sqft).toLocaleString('en-US')} sq ft home` : beds ? `${beds} bed${baths ? ', ' + String(baths).replace('.5', '½') + ' bath' : ''} home` : 'home';
  const out = { home, price: null, alt: null, hours: null, check: '' };
  if (svc === 'junk' || svc === 'commercial') { out.check = 'Junk/commercial: needs photos for a price'; return out; }
  const rows = cfg.quickPrices || [];
  const row = beds ? rows.find(r => r.beds === beds && (baths == null || baths <= r.baths)) : null;
  const est = { 1: 900, 2: 1300, 3: 1900, 4: 2500 };
  const size = sqft || (beds ? est[beds] : null);
  const tier = size ? (cfg.tiers || []).find(t => size <= t.max) : null;
  if (svc === 'deep' || svc === 'moveout') {
    out.price = tier ? tier[svc] : null; out.hours = beds >= 4 ? '5 to 6' : beds === 3 ? '4 to 5' : '3 to 4';
    out.check = out.price ? 'Deep/move-out: confirm size before sending' : 'Size unknown or too big: needs a walkthrough';
    return out;
  }
  const p = sqft && tier ? { onetime: tier.onetime, biweekly: tier.biweekly, monthly: Math.round((tier.onetime + tier.biweekly) / 2 / 5) * 5, hours: sqft > 2200 ? '3 to 4' : '3' } : row;
  if (!p) { out.check = beds ? 'Big home: needs a walkthrough' : 'Size unknown: ask beds/baths'; return out; }
  const s = ['biweekly', 'monthly', 'onetime'].includes(svc) ? svc : 'onetime';
  out.price = p[s]; out.alt = s === 'onetime' ? p.biweekly : p.onetime; out.hours = p.hours;
  if (baths == null && !sqft) out.check = 'Bathrooms unknown: price assumes the smallest';
  return out;
}

function priceFor(cfg, service, sqft) {
  if (!cfg || !sqft || ['junk', 'commercial'].includes(service)) return null;
  const t = (cfg.tiers || []).find(t => sqft <= t.max);
  return t ? t[service] : null;
}
function firstReply(cfg, lead, first) {
  const q = cfg ? quickPricing(cfg, lead) : { check: 'No price card' };
  const ids = { biweekly: 'first_recurring', monthly: 'first_monthly', onetime: 'first_onetime', deep: 'first_deep', moveout: 'first_moveout' };
  const tpl = (cfg?.replies || []).find(r => r.id === ids[lead.service]);
  let reply = '';
  if (tpl && q.price && (q.alt || ['deep', 'moveout'].includes(lead.service))) {
    reply = tpl.text.replaceAll('{first}', first).replaceAll('{home}', q.home)
      .replaceAll('{price}', String(q.price)).replaceAll('{alt}', String(q.alt ?? '')).replaceAll('{hours}', q.hours || '3');
  }
  const body = reply ? `${q.check ? 'CHECK: ' + q.check + '\n\n' : ''}Copy and send:\n${reply}` : `CHECK THIS ONE: ${q.check || 'no price'}`;
  return { q, reply, body };
}
async function logRaw(env, kind, body) {
  await edit(env, 'data/inbox.json', { events: [] }, d => {
    d.events = d.events || [];
    d.events.unshift({ t: azIso(), kind, body });
    d.events = d.events.slice(0, 30);
  }, `Relay: log ${kind} event`);
}
async function push(env, title, message) {
  if (!env.PUSHOVER_APP || !env.PUSHOVER_USERS) return;
  for (const user of env.PUSHOVER_USERS.split(',').map(s => s.trim()).filter(Boolean)) {
    await fetch('https://api.pushover.net/1/messages.json', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: env.PUSHOVER_APP, user, title, message, url: env.APP_URL || '', url_title: 'Open Sonoran', priority: '1' })
    });
  }
}

/* ---------- Thumbtack ---------- */
async function handleThumbtack(body, env) {
  await logRaw(env, 'thumbtack', body);
  const kind = JSON.stringify(body.event || body.eventType || body.type || body.name || '').toLowerCase();

  // A customer message
  const msg = findObj(body, o => typeof o.text === 'string' && o.negotiationID && (o.from || o.messageID));
  if (msg && !/review/.test(kind)) {
    if (String(msg.from || '').toLowerCase() !== 'customer') return; // ignore our own messages
    // A tapback (heart, thumbs up) on our message isn't a reply that needs an answer
    const reaction = /^\s*(\u2764|\u{1F44D}|\u{1F602}|\u203C|\u2753|(Liked|Loved|Emphasized|Laughed at|Disliked|Questioned) ["\u201C])/u.test(msg.text);
    const id = 'tt-' + msg.negotiationID;
    let name = msg.customer?.displayName || 'Thumbtack customer';
    await edit(env, 'data/leads.json', { version: 1, leads: [] }, d => {
      const dn = String(msg.customer?.displayName || '').toLowerCase().trim();
      let lead = d.leads.find(l => l.id === id || l.ttId === msg.negotiationID);
      // Older leads were typed in by hand: match them by customer name, then remember the Thumbtack ID.
      if (!lead && dn) lead = d.leads.find(l => !l.ttId && String(l.name || '').toLowerCase().replace(/\./g, '').startsWith(dn.split(' ')[0]) && (dn.split(' ')[1] ? String(l.name).toLowerCase().includes(dn.split(' ')[1][0]) : true));
      if (!lead) {
        lead = { id, ttId: msg.negotiationID, name: msg.customer?.displayName || 'Thumbtack customer', phone: '', source: 'Thumbtack direct', zip: '', city: '',
          service: 'onetime', sqft: null, beds: null, baths: null, pets: '', quote: null, stage: 'Replied', createdAt: azIso(), lastOutAt: null, followStep: 0,
          nextAction: '', nextDue: null, jobDate: null, cleaner: '', cleanerPay: null, leadCost: null, paid: false, reviewAsked: false,
          lostReason: '', didRight: '', doDifferent: '', address: '', notes: '', history: [] };
        d.leads.unshift(lead);
      }
      lead.ttId = lead.ttId || msg.negotiationID;
      if (lead.stage === 'Lost') lead.stage = 'Follow-up';
      name = lead.name;
      if (!reaction) { lead.followStep = 0; lead.lastOutAt = null;
      lead.nextAction = 'They replied. Answer them'; lead.nextDue = azIso(); }
      lead.history = lead.history || [];
      lead.history.unshift({ t: azIso(), by: 'Thumbtack', text: `They wrote: ${msg.text.slice(0, 400)}` });
    }, `Relay: message from ${name}`);
    if (!reaction) await push(env, `${name} replied`, msg.text.slice(0, 200));
    return;
  }

  // A review
  if (/review/.test(kind) || findObj(body, o => o.rating !== undefined && (o.reviewID || o.review))) {
    const r = findObj(body, o => o.rating !== undefined) || {};
    await push(env, `New review: ${r.rating ?? ''} stars`, String(r.text || r.review || '').slice(0, 200));
    return;
  }

  // A new lead
  const n = findObj(body, o => o.negotiationID && (o.customer || o.request));
  if (!n) return;
  const cust = n.customer || {};
  const reqd = n.request || {};
  const loc = reqd.location || {};
  const details = Array.isArray(reqd.details) ? reqd.details : [];
  const qa = details.map(x => `${x.question}: ${Array.isArray(x.answer) ? x.answer.join(', ') : x.answer}`).join('\n');
  const all = [reqd.category?.name, reqd.description, qa].filter(Boolean).join('\n');
  const num = re => { const m = all.match(re); return m ? Number(m[1].replace(/,/g, '')) : null; };
  const sqft = num(/([\d,]{3,6})\s*(sq\.?\s*ft|square)/i);
  const beds = num(/(\d+)\s*(bed|br\b|bedroom)/i);
  const baths = num(/(\d+(?:\.5)?)\s*(bath|ba\b|bathroom)/i);
  const service = guessService(all);
  const { data: cfg } = await readJSON(env, 'data/config.json', null);
  const name = [cust.firstName, cust.lastName].filter(Boolean).join(' ') || cust.displayName || 'Thumbtack lead';
  const money = v => { if (v == null) return null; const x = Number(String(v.amount ?? v).replace(/[^0-9.]/g, '')); return isNaN(x) ? null : x; };
  const leadPrice = money(n.leadPrice);
  const zip = String(loc.zipCode || loc.zip || '');
  const id = 'tt-' + n.negotiationID;
  let added = false;
  await edit(env, 'data/leads.json', { version: 1, leads: [] }, d => {
    const existing = d.leads.find(l => l.id === id || l.ttId === n.negotiationID);
    if (existing) {
      // A message can arrive before the lead itself; fill in whatever the stub is missing.
      const fill = { phone: cust.phone || '', zip, city: loc.city || '', sqft, beds, baths, pets: /no pets/i.test(all) ? 'No' : /pets in home|dog|cat/i.test(all) ? 'Yes' : '',
        leadCost: leadPrice, address: [loc.address1, loc.address2].filter(Boolean).join(', '), notes: [reqd.category?.name, reqd.description, qa].filter(Boolean).join('\n').slice(0, 1500) };
      let changed = false;
      for (const [k, v] of Object.entries(fill)) if ((existing[k] === '' || existing[k] == null) && v !== '' && v != null) { existing[k] = v; changed = true; }
      if (existing.service === 'onetime' && service !== 'onetime') { existing.service = service; changed = true; }
      if (existing.quote == null) { const q = (cfg ? quickPricing(cfg, existing).price : null) ?? priceFor(cfg, existing.service, existing.sqft) ?? money(n.estimate?.total); if (q) { existing.quote = q; changed = true; } }
      return changed ? undefined : false;
    }
    d.leads.unshift({
      id, ttId: n.negotiationID, name, phone: cust.phone || '', source: 'Thumbtack direct', zip, city: loc.city || '',
      service, sqft, beds, baths, pets: /no pets/i.test(all) ? 'No' : /pets in home|dog|cat/i.test(all) ? 'Yes' : '',
      quote: (cfg ? quickPricing(cfg, { service, sqft, beds, baths }).price : null) ?? priceFor(cfg, service, sqft) ?? money(n.estimate?.total), stage: 'New', createdAt: azIso(), lastOutAt: null, followStep: 0,
      nextAction: '', nextDue: null, jobDate: null, cleaner: '', cleanerPay: null,
      leadCost: leadPrice,
      paid: false, reviewAsked: false, lostReason: '', didRight: '', doDifferent: '', address: [loc.address1, loc.address2].filter(Boolean).join(', '),
      notes: [reqd.category?.name, reqd.description, qa].filter(Boolean).join('\n').slice(0, 1500),
      history: [{ t: azIso(), by: 'Relay', text: 'New lead from Thumbtack' }]
    });
    added = true;
  }, `Relay: new Thumbtack lead ${name}`);
  if (added) {
    const target = cfg?.targetZips?.includes(zip) ? '' : ' (outside target area)';
    const { body } = firstReply(cfg, { name, service, sqft, beds, baths }, String(cust.firstName || name).split(' ')[0]);
    const head = `${cfg?.services?.[service] || service} · ${loc.city || ''} ${zip}${target}`;
    await push(env, `New lead: ${name}`, `${head}\n${body}`.slice(0, 1020));
  }
}

/* ---------- Manual / other sources (website form, Gmail, Quo later) ---------- */
async function handleManual(b, env) {
  await logRaw(env, 'lead', b);
  const { data: cfg } = await readJSON(env, 'data/config.json', null);
  const name = String(b.name || 'New lead').slice(0, 80);
  const service = b.service || guessService(String(b.notes || b.message || ''));
  const sqft = b.sqft ? Number(b.sqft) : null;
  await edit(env, 'data/leads.json', { version: 1, leads: [] }, d => {
    d.leads.unshift({
      id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Date.now().toString(36), name, phone: b.phone || '', source: b.source || 'Website',
      zip: String(b.zip || ''), city: b.city || '', service, sqft, beds: b.beds ?? null, baths: b.baths ?? null, pets: '',
      quote: (cfg ? quickPricing(cfg, { service, sqft, beds: b.beds, baths: b.baths }).price : null) ?? priceFor(cfg, service, sqft), stage: 'New', createdAt: azIso(), lastOutAt: null, followStep: 0,
      nextAction: '', nextDue: null, jobDate: null, cleaner: '', cleanerPay: null, leadCost: b.source === 'Website' ? 0 : null,
      paid: false, reviewAsked: false, lostReason: '', didRight: '', doDifferent: '', address: '',
      notes: String(b.notes || b.message || '').slice(0, 1500), history: [{ t: azIso(), by: 'Relay', text: `New lead from ${b.source || 'Website'}${b.via ? ' (came from ' + b.via + ')' : ''}` }]
    });
  }, `Relay: new lead ${name}`);
  const { body } = firstReply(cfg, { name, service, sqft, beds: b.beds, baths: b.baths }, name.split(' ')[0]);
  await push(env, `New lead: ${name}`, `${b.source || 'Website'}${b.via ? ' via ' + b.via : ''} · ${cfg?.services?.[service] || service}${b.city ? ' · ' + b.city : ''}${b.phone ? ' · ' + b.phone : ''}\nText them:\n${body}`.slice(0, 1020));
}
