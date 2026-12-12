/**
 * Reemplaza a tools/studio-lab/mock.ts: el puente window.cth de la UI se alimenta
 * del SSE del adaptador de Cyborg (/events) en lugar de datos falsos.
 *   snapshot -> lista de agentes, tareas y config (WhatsApp)
 *   tool     -> onHiveHookEvent  { agentId, event:'PreToolUse', tool }
 *   message  -> onHiveMessage    { from, to, act }
 * No llega ningun texto de mensajes ni telefonos: solo nombre, herramienta, estado, origen.
 */
const w = window as unknown as Record<string, any>;
try { localStorage.setItem('cth.theme', 'light'); } catch { /* ventana privada */ }

let tasks: unknown[] = [];
const noop = () => () => {};
w.cth = new Proxy({
  hiveTasks: async () => ({ tasks }),
  hiveLog: async () => [],
  listScheduleRequests: async () => [],
  onScheduleRequestsUpdated: noop,
  listMissions: async () => [],
  onMissionsUpdated: noop,
  onConfigChanged: noop,
  packsList: async () => ({ packs: [], core: null }),
  quickbooksRoleDefaults: async () => [],
  listMailProposals: async () => [],
  engineSetupStatus: async () => ({ applies: true, installed: true, signedIn: true, needed: false })
}, {
  get: (t: Record<string, unknown>, k: string) => (k in t ? t[k]
    : /^on[A-Z]/.test(k) ? ((cb: unknown) => { ((w.__L ??= {})[k] ??= []).push(cb); return () => {}; })
    : k.endsWith('Sync') ? (() => null)
    : (async () => null))
});

const fire = (k: string, e: unknown) => (w.__L?.[k] ?? []).forEach((cb: (e: unknown) => void) => cb(e));

export interface Snapshot {
  at: number; source: string; error?: string;
  agents: { id: string; name: string; character: string; description: string; status: string; action: string; lastTool: string | null; sessions: number }[];
  tasks: unknown[];
  config: Record<string, unknown>;
}

const toAgent = (a: Snapshot['agents'][number]) =>
  ({ ...a, accent: 'sky', project: '', cwd: '/tmp', progress: 3 });

export const godFrom = (agents: Snapshot['agents']) => ({
  id: 'god', name: 'Cyborg', character: 'michael', status: agents.some((a) => a.status === 'working') ? 'working' : 'idle',
  action: '', description: '', accent: 'sky', project: '', cwd: '/tmp', progress: 3, isGod: true, contextTokens: 0, contextLimit: 200000
});

export function connect(onSnapshot: (agents: unknown[], config: unknown, snap: Snapshot) => void, onState: (ok: boolean, err?: string) => void) {
  const es = new EventSource('/events');
  es.onopen = () => onState(true);
  es.onerror = () => onState(false, 'sin conexion con el adaptador');
  es.addEventListener('snapshot', (ev) => {
    const s = JSON.parse((ev as MessageEvent).data) as Snapshot;
    tasks = s.tasks ?? [];
    onSnapshot([godFrom(s.agents), ...s.agents.map(toAgent)], s.config ?? {}, s);
    onState(!s.error, s.error);
  });
  // El adaptador sondea cada 5 s: las herramientas de un turno llegan juntas. Se escalonan
  // (2,2 s entre una y otra) para que cada una se vea en la oficina en lugar de fundirse en una.
  const queue: { agentId: string; tool: string }[] = [];
  let draining = false;
  const drain = () => {
    const e = queue.shift();
    if (!e) { draining = false; return; }
    draining = true;
    fire('onHiveHookEvent', { agentId: e.agentId, event: 'PreToolUse', tool: e.tool});
    setTimeout(drain, 2200);
  };
  es.addEventListener('tool', (ev) => {
    const e = JSON.parse((ev as MessageEvent).data);
    queue.push({ agentId: e.agentId, tool: e.tool });
    if (!draining) drain();
  });
  es.addEventListener('message', (ev) => {
    const e = JSON.parse((ev as MessageEvent).data);
    fire('onHiveMessage', { id: String(Math.random()), from: e.from, to: e.to, act: e.act, subject: '', targets: [e.to] });
  });
  return () => es.close();
}
