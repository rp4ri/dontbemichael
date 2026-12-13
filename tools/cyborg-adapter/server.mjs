#!/usr/bin/env node
/**
 * Cyborg -> dontbemichael adapter. Solo lectura sobre Cyborg, escucha solo en 127.0.0.1.
 *
 *  Modo CLI (por defecto): sondea la CLI de Cyborg cada pollMs (agent:list, agent:history,
 *  msg:list, task:list) y emite por SSE (/events): snapshot, tool, message.
 *  Modo relevo (UPSTREAM=http://127.0.0.1:4318): no usa la CLI; reenvia el SSE de otro adaptador
 *  (p. ej. uno que corre en la Mac, llegado por tunel inverso).
 *
 *  Sirve ademas dist/ (la UI compilada) en /. Nunca se leen ni se envian textos de mensajes.
 *  Env: CONFIG, PORT, CYBORG_BIN, UPSTREAM, STATIC (=0 para no servir la UI).
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(process.env.CONFIG ?? path.join(here, 'cyborg-agents.json'), 'utf8'));
const PORT = Number(process.env.PORT ?? cfg.port ?? 4317);
const CLI = process.env.CYBORG_BIN ?? cfg.cli ?? 'cyborg';
const UPSTREAM = process.env.UPSTREAM;
const POLL = cfg.pollMs ?? 5000;
const ACTIVE_MS = 25_000;
const DIST = path.join(here, 'dist');
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ---------- SSE hub ---------- */
const clients = new Set();
let lastSnapshot = null;
const recent = [];
function emit(event, data) {
  if (event === 'snapshot') lastSnapshot = data;
  else { recent.push({ event, ...data, at: Date.now() }); if (recent.length > 30) recent.shift(); }
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) c.write(frame);
}

/* ---------- CLI (solo lectura) ---------- */
const run = (args) => new Promise((resolve, reject) => {
  execFile(CLI, args, { maxBuffer: 32 * 1024 * 1024, timeout: 30_000 }, (err, out, errOut) => {
    if (err) return reject(new Error(`${args[0]}: ${(errOut || out || err.message).slice(0, 200)}`));
    try { resolve(JSON.parse(out)); } catch { reject(new Error(`${args[0]}: salida no JSON`)); }
  });
});

const byCybo = new Map(cfg.agents.map((a) => [a.cyboId, a]));
const state = new Map(cfg.agents.map((a) => [a.id, { lastActiveAt: 0, lastTool: null, lastToolAt: null, sessions: 0, running: false, thinkingAt: 0 }]));
const seqSeen = new Map();  // sesion -> ultima seq vista
const msgSeen = new Set();
let baselined = false;

const cleanTool = (t) => String(t ?? '').replace(/\s*\([a-z_ ]+\)\s*$/i, '').trim();
/** wa-ceiba -> el puente de WhatsApp de la UI: leer = entra, enviar = sale. */
function uiTool(name) {
  if (/^mcp__wa[-_a-z0-9]*__/.test(name)) return /send|reply|post/.test(name) ? 'mcp__md-whatsapp__suggest_reply' : 'mcp__md-whatsapp__read_chat';
  return name;
}
const taskStatus = (t) => {
  const s = `${t.state_group ?? ''} ${t.state_name ?? ''}`.toLowerCase();
  if (/complet|done|cancel/.test(s)) return 'done';
  if (/block/.test(s)) return 'blocked';
  if (/start|progress|doing|review/.test(s)) return 'doing';
  return 'todo';
};

async function pollOnce() {
  const now = Date.now();
  const sessions = await run(['agent:list', cfg.workspace, '--json']);
  const mine = sessions.filter((s) => byCybo.has(s.cyboId));
  for (const a of cfg.agents) { const st = state.get(a.id); st.sessions = 0; st.running = false; }
  for (const s of mine) {
    const st = state.get(byCybo.get(s.cyboId).id);
    st.sessions++;
    const lc = s.turnStatus?.lifecycle ?? s.lifecycle;
    if (lc === 'running' || s.lifecycle === 'running' || s.pendingWork) st.running = true;
  }
  // historial: sesiones vivas siempre; las muertas una sola vez (para la ultima herramienta)
  for (const s of mine) {
    const a = byCybo.get(s.cyboId); const st = state.get(a.id);
    if (seqSeen.has(s.agentId) && s.processGone === true) continue;
    let rows;
    try { rows = await run(['agent:history', s.agentId, '--workspace', cfg.workspace, '--json', '--limit', '12']); } catch (e) { log('history', e.message); continue; }
    const last = seqSeen.get(s.agentId) ?? -1;
    let max = last;
    for (const r of rows) {
      if (typeof r.seq !== 'number') continue;
      max = Math.max(max, r.seq);
      if (r.seq <= last) continue;
      if (r.kind === 'tool_call') {
        const tool = cleanTool(r.text);
        if (baselined) { st.lastActiveAt = now; st.lastToolAt = now; st.lastTool = tool; emit('tool', { agentId: a.id, tool: uiTool(tool), rawTool: tool, source: 'cyborg' }); }
        else st.lastTool = tool;
      } else if (baselined && (r.kind === 'assistant_message' || r.kind === 'user_message')) {
        st.lastActiveAt = now;
        if (r.kind === 'user_message') st.thinkingAt = now;
      }
    }
    seqSeen.set(s.agentId, max);
  }
  // canales: solo metadatos (nunca text)
  for (const ch of cfg.channels ?? []) {
    let res;
    try { res = await run(['msg:list', cfg.workspace, ch, '--json', '--limit', '20']); } catch (e) { log('msg', e.message); continue; }
    for (const m of res.messages ?? []) {
      if (msgSeen.has(m.id)) continue;
      msgSeen.add(m.id);
      if (!baselined) continue;
      const agent = cfg.agents.find((a) => a.cyboId === m.fromId);
      const holder = cfg.agents.find((a) => a.whatsapp);
      if (m.source === 'webhook' && holder) {
        const st = state.get(holder.id); st.lastActiveAt = now; st.thinkingAt = now;
        emit('tool', { agentId: holder.id, tool: 'mcp__md-whatsapp__read_chat', rawTool: 'whatsapp:entrante', source: 'whatsapp' });
      } else if (agent) {
        emit('message', { from: agent.id, to: 'god', act: 'inform', origin: 'canal' });
      } else if (m.fromType === 'human') {
        const target = cfg.agents[0];
        if (target) { const st = state.get(target.id); st.thinkingAt = now; st.lastActiveAt = now; emit('message', { from: 'human', to: 'god', act: 'request', origin: 'canal' }); }
      }
    }
  }
  // tareas: solo estado y asignado, titulo anonimizado
  let tasks = [];
  try {
    const all = await run(['task:list', cfg.workspace, '--json']);
    tasks = all.filter((t) => byCybo.has(t.assigneeId) && !t.archivedAt && !t.isDraft).map((t) => ({ id: t.id, title: 'Tarea', status: taskStatus(t), assignee: byCybo.get(t.assigneeId).id }));
  } catch (e) { log('tasks', e.message); }
  baselined = true;
  publish(tasks);
}

function publish(tasks) {
  const now = Date.now();
  const agents = cfg.agents.map((a) => {
    const st = state.get(a.id);
    const fresh = now - st.lastActiveAt < ACTIVE_MS;
    const status = st.running || (fresh && st.lastToolAt && now - st.lastToolAt < ACTIVE_MS) ? 'working' : fresh ? 'thinking' : 'idle';
    const action = status === 'working' && st.lastTool ? `using ${uiTool(st.lastTool).replace(/^mcp__.+?__/, '')}` : '';
    return { id: a.id, name: a.name, character: a.character, description: a.description, status, action, lastTool: st.lastTool, lastToolAt: st.lastToolAt, sessions: st.sessions, whatsapp: !!a.whatsapp, ...(a.sprite ? { sprite: a.sprite } : {}) };
  });
  const holder = cfg.agents.find((a) => a.whatsapp);
  emit('snapshot', {
    at: now, source: UPSTREAM ? 'relay' : 'cli', agents, tasks,
    config: holder ? { whatsapp: { id: 'wa', status: 'connected' }, agentCapabilities: { [holder.id]: { whatsapp: { enabled: true } } } } : {}
  });
}

let failing = false;
async function loop() {
  try { await pollOnce(); if (failing) log('cli ok de nuevo'); failing = false; }
  catch (e) { if (!failing) log('poll error:', e.message); failing = true; emit('snapshot', { ...(lastSnapshot ?? { agents: [], tasks: [], config: {} }), at: Date.now(), error: e.message.slice(0, 160) }); }
  setTimeout(loop, POLL);
}

/* ---------- relevo ---------- */
async function relay() {
  for (;;) {
    try {
      const res = await fetch(`${UPSTREAM}/events`);
      if (!res.ok || !res.body) throw new Error(`upstream ${res.status}`);
      log('relevo conectado a', UPSTREAM);
      const dec = new TextDecoder(); let buf = '';
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(frame)?.[1]; const d = /^data: (.+)$/m.exec(frame)?.[1];
          if (ev && d) { try { emit(ev, JSON.parse(d)); } catch { /* ignora */ } }
        }
      }
      throw new Error('stream cerrado');
    } catch (e) {
      log('relevo caido:', e.message);
      emit('snapshot', { ...(lastSnapshot ?? { agents: [], tasks: [], config: {} }), at: Date.now(), error: `upstream: ${e.message}`.slice(0, 160) });
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

/* ---------- HTTP ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png' };
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    if (lastSnapshot) res.write(`event: snapshot\ndata: ${JSON.stringify(lastSnapshot)}\n\n`);
    clients.add(res); req.on('close', () => clients.delete(res));
    return;
  }
  if (url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: !failing, source: UPSTREAM ? 'relay' : 'cli', clients: clients.size, recent })); }
  if (process.env.STATIC === '0') { res.writeHead(404); return res.end(); }
  const f = path.join(DIST, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!f.startsWith(DIST) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no encontrado'); }
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] ?? 'application/octet-stream' });
  fs.createReadStream(f).on('error', () => res.destroy()).pipe(res);
}).listen(PORT, '127.0.0.1', () => log(`adaptador en http://127.0.0.1:${PORT} (${UPSTREAM ? 'relevo de ' + UPSTREAM : 'CLI ' + CLI})`));

setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 15_000);
if (UPSTREAM) relay(); else loop();
