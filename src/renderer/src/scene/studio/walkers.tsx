/**
 * Walkers: a full-body character for each agent that has a sprite set (Cyborg fork).
 *
 * Same tricks as Claude-Office (W17ant): 4 still poses plus a 4-frame walk cycle
 * (140 ms a frame), and the rest is motion on top: a 1 px breath at rest, a fast
 * shake while working, a bob while walking. The character sits on its chair (in
 * front of its desk, back to the viewer) and, when it reads or answers WhatsApp,
 * walks to the WhatsApp post at the front edge and back.
 *
 * Sprites live at /sprites/<set>/: pose1 (front, turned left), pose2 (front,
 * right), pose3 (back, left), pose4 (back, right), fl-walk1..4 (walking towards
 * the viewer, to the left), rl-walk1..4 (walking away, to the left). Moving right
 * mirrors the left frames.
 */
import { useEffect, useRef, useState } from 'react';
import { useStore, type Agent } from '@/store/store';
import { P, type Pt } from './iso';
import { POST_GY } from './layout';
import { deskSpots } from './StudioArt';
import type { SeatMap } from './life';

export const WALK_FRAME_MS = 140;
/** Character height on the stage, in stage px (a desk's monitor top is ~72). */
const H = 50;
/** Grid units per second while walking. */
const SPEED = 1.6;
/** How long the character stays at the post. */
const AT_POST_MS = 1800;
/** At most one trip per agent in this window. */
const TRIP_GAP_MS = 15_000;
const ASPECT = 0.69;
const SPRITE_ROOT = '/sprites';

type WithSprite = Agent & { sprite?: string };
interface Trip { pts: Pt[]; seg: number[]; start: number; walkMs: number }

function seatPoint(seatOf: SeatMap, id: string): Pt | null {
  const seat = seatOf.get(id);
  if (!seat) return null;
  const sp = deskSpots(seat.pod.members.length)[seat.index] ?? { dx: 0, dy: 0 };
  // On the chair, just in front of the desk.
  return [seat.pod.grid[0] + sp.dx, seat.pod.grid[1] + sp.dy + 0.42];
}

/** The path to the post: out of the pod towards the front, then along the floor. */
function tripPath(seat: Pt, podFront: number, postGx: number): Pt[] {
  const out: Pt = [seat[0], Math.max(seat[1] + 0.4, podFront)];
  const post: Pt = [postGx + 0.35, POST_GY - 0.45];
  return [seat, out, post];
}

function lengths(pts: Pt[]): number[] {
  const seg: number[] = [];
  for (let i = 1; i < pts.length; i++) seg.push(Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  return seg;
}

/** Position and heading along a polyline after d grid units. */
function along(pts: Pt[], seg: number[], d: number): { at: Pt; dir: Pt } {
  let left = d;
  for (let i = 0; i < seg.length; i++) {
    const a = pts[i], b = pts[i + 1];
    if (left <= seg[i] || i === seg.length - 1) {
      const t = seg[i] ? Math.min(1, left / seg[i]) : 1;
      return { at: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], dir: [b[0] - a[0], b[1] - a[1]] };
    }
    left -= seg[i];
  }
  return { at: pts[pts.length - 1], dir: [0, 1] };
}

/** Which frames and whether to mirror, from the heading on the screen. */
function facing(dir: Pt): { set: 'fl' | 'rl'; flip: boolean } {
  const [x0, y0] = P(0, 0);
  const [x1, y1] = P(dir[0], dir[1]);
  return { set: y1 - y0 >= 0 ? 'fl' : 'rl', flip: x1 - x0 > 0 };
}

export function Walkers({ seatOf, posts, podFrontOf }: {
  seatOf: SeatMap;
  /** The WhatsApp post(s) at the front edge, with who watches each. */
  posts: { kind: 'mail' | 'chat'; ownerId?: string; gx: number }[];
  /** The front edge of an agent's pod (grid y), where a walk leaves the pod. */
  podFrontOf: (id: string) => number;
}) {
  const agents = useStore((s) => s.agents) as WithSprite[];
  const walkers = agents.filter((a) => !a.isGod && a.sprite && seatOf.has(a.id));
  const trips = useRef<Record<string, Trip>>({});
  const lastTrip = useRef<Record<string, number>>({});
  const [now, setNow] = useState(() => performance.now());
  const live = useRef({ seatOf, posts, podFrontOf });
  live.current = { seatOf, posts, podFrontOf };

  // A trip to the post when the agent reads or answers WhatsApp.
  useEffect(() => {
    const cth = (window as unknown as { cth?: { onHiveHookEvent?: (cb: (e: { agentId?: string; event: string; tool?: string }) => void) => () => void } }).cth;
    if (!cth?.onHiveHookEvent) return;
    return cth.onHiveHookEvent((e) => {
      if (e.event !== 'PreToolUse' || !e.agentId || !e.tool || !/^mcp__md-whatsapp__/.test(e.tool)) return;
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
      const t = performance.now();
      if (trips.current[e.agentId] || t - (lastTrip.current[e.agentId] ?? -Infinity) < TRIP_GAP_MS) return;
      const { seatOf: s, posts: ps, podFrontOf: front } = live.current;
      const who = (useStore.getState().agents as WithSprite[]).find((x) => x.id === e.agentId);
      if (!who?.sprite) return;
      const post = ps.find((p) => p.kind === 'chat' && p.ownerId === e.agentId) ?? ps.find((p) => p.kind === 'chat');
      const seat = seatPoint(s, e.agentId);
      if (!post || !seat) return;
      const pts = tripPath(seat, front(e.agentId), post.gx);
      const seg = lengths(pts);
      const walkMs = (seg.reduce((a, b) => a + b, 0) / SPEED) * 1000;
      trips.current[e.agentId] = { pts, seg, start: t, walkMs };
      lastTrip.current[e.agentId] = t;
    });
  }, []);

  // Animate only while someone walks; at rest CSS does the breathing.
  const walking = Object.keys(trips.current).length > 0;
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const t = performance.now();
      // Finished trips end here, not in render, so a walker that left the floor mid-trip never keeps the loop alive.
      for (const [id, tr] of Object.entries(trips.current)) if (t - tr.start > 2 * tr.walkMs + AT_POST_MS) delete trips.current[id];
      setNow(t);
      raf = requestAnimationFrame(tick);
    };
    if (walking) raf = requestAnimationFrame(tick);
    const idle = walking ? 0 : window.setInterval(() => setNow(performance.now()), 500);
    return () => { cancelAnimationFrame(raf); window.clearInterval(idle); };
  }, [walking]);

  return (
    <g className="cth-walkers" pointerEvents="none">
      {walkers.map((a) => {
        const seat = seatPoint(seatOf, a.id);
        if (!seat) return null;
        const set = `${SPRITE_ROOT}/${a.sprite}`;
        const trip = trips.current[a.id];
        let at: Pt = seat;
        // Back to the viewer, turned right towards the monitor.
        let src = `${set}/pose4.webp`;
        let flip = false;
        let cls = a.status === 'working' || a.status === 'thinking' ? 'cth-walker-work' : 'cth-walker-idle';
        if (trip) {
          const e = now - trip.start;
          const frame = Math.floor(now / WALK_FRAME_MS) % 4 + 1;
          if (e < trip.walkMs) {
            const { at: p, dir } = along(trip.pts, trip.seg, (e / 1000) * SPEED);
            const f = facing(dir);
            at = p; flip = f.flip; src = `${set}/${f.set}-walk${frame}.webp`; cls = 'cth-walker-walk';
          } else if (e < trip.walkMs + AT_POST_MS) {
            at = trip.pts[trip.pts.length - 1]; src = `${set}/pose1.webp`; cls = 'cth-walker-work';
          } else if (e < 2 * trip.walkMs + AT_POST_MS) {
            const back = [...trip.pts].reverse();
            const { at: p, dir } = along(back, [...trip.seg].reverse(), ((e - trip.walkMs - AT_POST_MS) / 1000) * SPEED);
            const f = facing(dir);
            at = p; flip = f.flip; src = `${set}/${f.set}-walk${frame}.webp`; cls = 'cth-walker-walk';
          }
        }
        const [x, y] = P(at[0], at[1]);
        const w = H * ASPECT;
        return (
          <g key={a.id} transform={`translate(${x.toFixed(1)} ${y.toFixed(1)})`}>
            <ellipse cx={0} cy={-1} rx={w * 0.32} ry={w * 0.12} fill="#2A2440" opacity={0.12} />
            <g className={cls}>
              <image href={src} x={-w / 2} y={-H} width={w} height={H}
                transform={flip ? 'scale(-1 1)' : undefined} preserveAspectRatio="xMidYMax meet" />
            </g>
          </g>
        );
      })}
    </g>
  );
}

/** Motion on top of the sprites (Claude-Office's idleBob / workShake / walkSway). */
export const WALKER_CSS = `
.cth-walker-idle { animation: cthWalkerBreath 3s ease-in-out infinite; }
.cth-walker-work { animation: cthWalkerShake 0.12s ease-in-out infinite alternate; }
.cth-walker-walk { animation: cthWalkerBob 0.28s ease-in-out infinite alternate; }
@keyframes cthWalkerBreath { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-1px); } }
@keyframes cthWalkerShake { 0% { transform: translateX(-0.6px); } 100% { transform: translateX(0.6px); } }
@keyframes cthWalkerBob { 0% { transform: translateY(0); } 100% { transform: translateY(-1.5px); } }
@media (prefers-reduced-motion: reduce) { .cth-walker-idle, .cth-walker-work, .cth-walker-walk { animation: none; } }
`;
