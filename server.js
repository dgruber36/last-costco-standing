// Last Costco Standing: play-by-email game server.
// Stores each game as a JSON file, gives every player a private link, and emails
// the next player when a turn ends. No framework; one dependency (nodemailer).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const GAMES_DIR = path.join(DATA_DIR, 'games');
const CREATE_KEY = process.env.CREATE_KEY || '';
const BASE_URL = (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const GMAIL_USER = process.env.GMAIL_USER || '';
const GMAIL_APP_PASSWORD = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s/g, '');
fs.mkdirSync(GAMES_DIR, { recursive: true });

const FACTIONS = ['Gallatin Militia', 'Paradise Ranchers', 'Big Sky Lodge', 'Magic City Raiders', 'Snake River Syndicate'];
const TEAMS = ['Valley Alliance', 'Iron Caravan'];
const ORDER = [0, 3, 1, 4, 2];
const MAX_BODY = 1_000_000;
const chatClock = new Map();
const REACTIONS = ['👍', '😂', '🔥', '😮', '💀', '🦬'];
const chatRev = g => g.chatRev || (g.chat || []).reduce((a, m) => Math.max(a, m.u || m.n), 0);

/* ---------- email ---------- */
let transport = null;
if (GMAIL_USER && GMAIL_APP_PASSWORD) {
  transport = require('nodemailer').createTransport({ service: 'gmail', auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD } });
}
async function sendMail(to, subject, text) {
  if (!to) return false;
  if (!transport) { console.log(`[email not configured] To: ${to}\nSubject: ${subject}\n${text}\n`); return false; }
  try {
    await transport.sendMail({ from: `"Last Costco Standing" <${GMAIL_USER}>`, to, subject, text });
    return true;
  } catch (e) { console.error('Email failed:', e.message); return false; }
}
const link = (g, i) => `${BASE_URL}/g/${g.id}?t=${g.players[i].token}`;

async function emailTurn(g, recap) {
  const s = g.state, p = ORDER[s.cur], pl = g.players[p];
  const subject = `${g.name}: your move, ${FACTIONS[p]} (round ${s.round})`;
  const text = `Howdy ${pl.name},\n\nIt's your move as ${FACTIONS[p]} in "${g.name}".\n\n${link(g, p)}\n\n` +
    (recap ? `What happened since your last look:\n${recap}\n\n` : '') +
    `Score: ${TEAMS[0]} ${s.vp[0]}, ${TEAMS[1]} ${s.vp[1]} (first to 60).\n\nThat link is your login, so don't forward it.\n`;
  return sendMail(pl.email, subject, text);
}
async function emailWinner(g) {
  const s = g.state;
  await Promise.all(g.players.map((pl, i) => sendMail(pl.email, `${g.name}: ${TEAMS[s.winner]} wins`,
    `Howdy ${pl.name},\n\n${TEAMS[s.winner]} won "${g.name}" in round ${s.round}. Final score: ${TEAMS[0]} ${s.vp[0]}, ${TEAMS[1]} ${s.vp[1]}.\n\nSee the final board: ${link(g, i)}\n`)));
}

/* ---------- storage ---------- */
const file = id => path.join(GAMES_DIR, `${id}.json`);
const validId = id => /^[a-z0-9]{10}$/.test(id);
function load(id) { if (!validId(id)) return null; try { return JSON.parse(fs.readFileSync(file(id), 'utf8')); } catch { return null; } }
function save(g) { const tmp = file(g.id) + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(g)); fs.renameSync(tmp, file(g.id)); }
const token = () => crypto.randomBytes(18).toString('base64url');
const safeEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
function who(g, t) {
  if (safeEq(t, g.hostToken)) return { seat: null, host: true };
  const i = g.players.findIndex(p => safeEq(t, p.token));
  return i < 0 ? null : { seat: i, host: false };
}
function publicView(g, me) {
  return { id: g.id, name: g.name, version: g.version, state: g.state, players: g.players.map(p => ({ name: p.name })), me: me.seat, host: me.host,
    links: me.host ? g.players.map((_, i) => link(g, i)) : undefined };
}

/* ---------- http helpers ---------- */
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new Error('too big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
const page = fs.readFileSync(path.join(__dirname, 'public', 'game.html'), 'utf8');
const rulesPage = fs.readFileSync(path.join(__dirname, 'public', 'rules.html'), 'utf8');
const emailOk = e => typeof e === 'string' && /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(e) && e.length < 200;
const recapOf = s => (s.log || []).filter(l => l.n > (s.prevTurnSeq || 0)).reverse().map(l => '- ' + l.t).join('\n');

/* ---------- routes ---------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);
  const t = url.searchParams.get('t') || '';
  try {
    if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true });
    if (req.method === 'GET' && url.pathname === '/rules') return send(res, 200, rulesPage, 'text/html; charset=utf-8');
    if (req.method === 'GET' && (url.pathname === '/' || (parts[0] === 'g' && parts.length === 2))) return send(res, 200, page, 'text/html; charset=utf-8');

    // Create a game: { key, name, players:[{name,email}x5], state }
    if (req.method === 'POST' && url.pathname === '/api/games') {
      const b = await readBody(req);
      if (!CREATE_KEY || !safeEq(String(b.key || ''), CREATE_KEY)) return send(res, 403, { error: 'Wrong host key.' });
      if (!Array.isArray(b.players) || b.players.length !== 5 || !b.players.every(p => p && typeof p.name === 'string' && p.name.trim() && emailOk(p.email)))
        return send(res, 400, { error: 'Every faction needs a name and a valid email.' });
      if (!b.state || b.state.v !== 2) return send(res, 400, { error: 'Missing starting board.' });
      const g = { id: crypto.randomBytes(8).toString('hex').slice(0, 10).replace(/[^a-z0-9]/g, 'a'), name: String(b.name || 'Last Costco Standing').slice(0, 60),
        created: new Date().toISOString(), version: 1, hostToken: token(), lastNudge: 0,
        players: b.players.map(p => ({ name: p.name.trim().slice(0, 40), email: p.email.trim(), token: token() })), state: b.state };
      g.state.players.forEach((p, i) => { p.who = g.players[i].name; delete p.email; });
      save(g);
      const first = ORDER[g.state.cur];
      const sent = await Promise.all(g.players.map((pl, i) => i === first ? emailTurn(g, '') :
        sendMail(pl.email, `${g.name}: you're in as ${FACTIONS[i]}`, `Howdy ${pl.name},\n\nYou're playing ${FACTIONS[i]} (${TEAMS[i < 3 ? 0 : 1]}) in "${g.name}". You'll get an email when it's your move.\n\nYour private game link (it's your login, so don't forward it):\n${link(g, i)}\n`)));
      return send(res, 200, { id: g.id, hostLink: `${BASE_URL}/g/${g.id}?t=${g.hostToken}`, links: g.players.map((p, i) => ({ faction: FACTIONS[i], name: p.name, link: link(g, i) })), emailed: sent.every(Boolean) });
    }

    if (parts[0] === 'api' && parts[1] === 'games' && parts[2]) {
      // Read the body before loading the game so nothing else can slip in between load and save.
      const body = req.method === 'POST' ? await readBody(req) : null;
      const g = load(parts[2]); if (!g) return send(res, 404, { error: 'Game not found.' });
      const me = who(g, t); if (!me) return send(res, 403, { error: 'That link is not valid for this game.' });

      if (req.method === 'GET' && parts.length === 3) {
        if (url.searchParams.get('since') && +url.searchParams.get('since') === g.version) return send(res, 200, { version: g.version, unchanged: true });
        return send(res, 200, publicView(g, me));
      }

      // Save the board: { version, state }. Only the faction whose turn it is (or the host) may write.
      if (req.method === 'POST' && parts[3] === 'state') {
        const b = body;
        const old = g.state, mover = ORDER[old.cur];
        if (old.winner != null) return send(res, 409, { error: 'This game is over.' });
        if (!me.host && me.seat !== mover) return send(res, 403, { error: `It's ${FACTIONS[mover]}'s turn.` });
        if (b.version !== g.version) return send(res, 409, { error: 'The board changed. Reloading.', version: g.version });
        const s = b.state;
        if (!s || s.v !== 2 || !Array.isArray(s.players) || s.players.length !== 5 || typeof s.cur !== 'number') return send(res, 400, { error: 'Bad board.' });
        s.players.forEach((p, i) => { p.who = g.players[i].name; });
        const turnEnded = s.cur !== old.cur || s.round !== old.round, wonNow = s.winner != null;
        g.state = s; g.version++; g.updated = new Date().toISOString(); save(g);
        let emailed = null;
        if (wonNow) { await emailWinner(g); emailed = 'everyone'; }
        else if (turnEnded) { g.lastNudge = Date.now(); save(g); emailed = (await emailTurn(g, recapOf(s))) ? g.players[ORDER[s.cur]].name : false; }
        return send(res, 200, { version: g.version, emailed });
      }

      // Re-send the "your move" email to whoever is up. Once an hour at most.
      if (req.method === 'POST' && parts[3] === 'nudge') {
        if (g.state.winner != null) return send(res, 409, { error: 'This game is over.' });
        if (Date.now() - (g.lastNudge || 0) < 3600_000 && !me.host) return send(res, 429, { error: 'A reminder already went out in the last hour.' });
        g.lastNudge = Date.now(); save(g);
        const ok = await emailTurn(g, recapOf(g.state));
        return send(res, 200, { emailed: ok ? g.players[ORDER[g.state.cur]].name : false });
      }

      // Chat. Channels: 'all', or 0 / 1 for an alliance. Players see 'all' and their own alliance; the host sees everything.
      const myTeam = me.host ? null : (me.seat < 3 ? 0 : 1);
      const canSee = m => m.ch === 'all' || me.host || m.ch === myTeam;
      if (req.method === 'GET' && parts[3] === 'chat') {
        const since = +url.searchParams.get('since') || 0;
        const msgs = (g.chat || []).filter(m => (m.u || m.n) > since && canSee(m));
        return send(res, 200, { msgs, last: chatRev(g) });
      }
      if (req.method === 'POST' && parts[3] === 'chat') {
        const text = String(body.text || '').trim().slice(0, 500);
        if (!text) return send(res, 400, { error: 'Type a message first.' });
        let ch = body.ch === 'all' ? 'all' : me.host ? (body.ch === 0 || body.ch === 1 ? body.ch : 'all') : myTeam;
        const key = t, now = Date.now();
        if (now - (chatClock.get(key) || 0) < 400) return send(res, 429, { error: 'Slow down a little.' });
        chatClock.set(key, now);
        g.chat = g.chat || [];
        const m = { n: (g.chat.length ? g.chat[g.chat.length - 1].n : 0) + 1, at: new Date().toISOString(), seat: me.host ? null : me.seat, ch, text };
        g.chatRev = Math.max(chatRev(g), m.n) + 1; m.u = g.chatRev;
        g.chat.push(m); if (g.chat.length > 400) g.chat = g.chat.slice(-400);
        save(g);
        return send(res, 200, { msg: m });
      }
      // Toggle an emoji reaction on a message: { n, e }
      if (req.method === 'POST' && parts[3] === 'react') {
        const m = (g.chat || []).find(x => x.n === body.n);
        if (!m || !canSee(m)) return send(res, 404, { error: 'Message not found.' });
        if (!REACTIONS.includes(body.e)) return send(res, 400, { error: 'Unknown reaction.' });
        const who = me.host ? 'h' : me.seat;
        m.r = m.r || {}; const list = m.r[body.e] || [];
        m.r[body.e] = list.includes(who) ? list.filter(x => x !== who) : list.concat(who);
        if (!m.r[body.e].length) delete m.r[body.e];
        g.chatRev = chatRev(g) + 1; m.u = g.chatRev; save(g);
        return send(res, 200, { msg: m });
      }
    }
    send(res, 404, { error: 'Not found.' });
  } catch (e) {
    console.error(e);
    send(res, 400, { error: 'Something went wrong with that request.' });
  }
});
server.listen(PORT, () => console.log(`Last Costco Standing on ${BASE_URL} (email ${transport ? 'on' : 'off: links print to this log'})`));
