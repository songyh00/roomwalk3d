import { add, inAnyRoom, len, sub, wallFrame } from "./geometry";
import type { Opening, Scene, Vec2 } from "./types";

export const PY = 3.305785; // 1평 = 3.3058㎡

// ---- 서버(backend/app/main.py) ----
export interface PlanReport {
  /** scene 좌표 (0, 0)이 놓인 원본 그림의 픽셀 */
  origin_px: Vec2;
  /** 회전 정보를 적용한 원본 그림의 [가로, 세로] */
  image_size: Vec2;
  room_coverage: number; wall_coverage: number; broken_room: number; outside_room: number;
}
export interface PlanResult { scene: Scene; warnings: string[]; report: PlanReport }
export type Health = "checking" | "cuda" | "cpu" | "no_model" | "offline";

/** 축척을 정하는 값. 실측은 벽을 뺀 집 안쪽 전체의 가로·세로(m)이며 하나만 있어도 된다 */
export type Scale = { kind: "area"; m2: number } | { kind: "size"; w?: number; h?: number } | { kind: "none" };

const TIMEOUT = 90_000; // CPU로 처리하는 서버도 기다려 준다

export async function getHealth(signal?: AbortSignal): Promise<Health> {
  try {
    const timeout = AbortSignal.timeout(5000);
    const r = await fetch("/api/health", { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    const body = await r.json();
    if (!r.ok || typeof body?.status !== "string") return "offline";
    return body.status === "ok" ? (body.device === "cuda" ? "cuda" : "cpu") : "no_model";
  } catch { return "offline"; }
}

async function post(file: File, fields: Record<string, number>, signal: AbortSignal): Promise<PlanResult> {
  const form = new FormData();
  form.set("file", file);
  for (const [k, v] of Object.entries(fields)) form.set(k, String(v));
  let r: Response;
  try {
    r = await fetch("/api/floorplan", { method: "POST", body: form, signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]) });
  } catch (e) {
    if (signal.aborted) throw e;
    throw new Error((e as Error).name === "TimeoutError" ? "분석이 너무 오래 걸려 멈췄습니다. 다시 시도해 주세요" : "분석 서버에 연결할 수 없습니다");
  }
  const body = await r.json().catch(() => null);
  if (r.ok && body?.scene && body.report) return body as PlanResult;
  // 직접 만든 오류는 문장, FastAPI의 입력 검사 오류는 배열이다. 본문이 없으면 프록시가 서버에 닿지 못한 것이다
  if (typeof body?.detail === "string") throw new Error(body.detail);
  throw new Error(r.status === 422 ? "입력한 값을 확인해 주세요" : body ? `분석 중 오류가 났습니다(${r.status})` : "분석 서버에 연결할 수 없습니다");
}

/** 방 전체를 감싸는 사각형의 왼쪽 위와 오른쪽 아래 (원본 픽셀) */
function extentPx({ scene, report }: PlanResult): [Vec2, Vec2] {
  const k = scene.scale.m_per_px!, pts = scene.rooms.flatMap((r) => r.polygon), xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return [add(report.origin_px, [Math.min(...xs), Math.min(...ys)], 1 / k), add(report.origin_px, [Math.max(...xs), Math.max(...ys)], 1 / k)];
}

export async function parsePlan(file: File, scale: Scale, signal: AbortSignal): Promise<PlanResult> {
  if (scale.kind === "area") return post(file, { area_m2: scale.m2 }, signal);
  if (scale.kind === "none" || !(scale.w || scale.h)) return post(file, {}, signal);
  // 가로·세로가 그림의 어디부터 어디까지인지는 인식해 봐야 안다. 임시 면적으로 한 번 인식한 뒤 두 점을 정해 다시 보낸다
  const [a, b] = extentPx(await post(file, { area_m2: 30 }, signal)), { w, h } = scale;
  // 둘 다 있으면 대각선으로 맞춰 오차를 나눈다
  const p = w ? a : [a[0], a[1]], q = w && h ? b : w ? [b[0], a[1]] : [a[0], b[1]];
  const result = await post(file, { ref_x1: p[0], ref_y1: p[1], ref_x2: q[0], ref_y2: q[1], ref_length_m: Math.hypot(w ?? 0, h ?? 0) }, signal);
  if (w && h) {
    const drawn = (b[0] - a[0]) / (b[1] - a[1]), off = Math.abs(drawn / (w / h) - 1);
    if (off > 0.07) result.warnings.unshift(`입력한 가로·세로 비율이 도면과 ${Math.round(off * 100)}% 다릅니다. 벽을 뺀 안쪽 전체 치수인지 확인하세요`);
  }
  return result;
}

// ---- 현관 지정 ----
export const isDoor = (o: Opening) => o.type === "hinged_door" || o.type === "sliding_door";

export function openingMid(scene: Scene, o: Opening): Vec2 {
  const w = scene.walls.find((w) => w.id === o.wall_id)!;
  return add(w.start, wallFrame(w).u, o.offset + o.width / 2);
}

/** 누른 곳에서 가장 가까운 문. reach(m)보다 멀면 없음 */
export function nearestDoor(scene: Scene, p: Vec2, reach = 0.6): Opening | null {
  let best: Opening | null = null, min = reach;
  for (const o of scene.openings.filter(isDoor)) {
    const w = scene.walls.find((w) => w.id === o.wall_id)!, { u } = wallFrame(w), v = sub(p, w.start);
    const along = Math.min(o.offset + o.width, Math.max(o.offset, v[0] * u[0] + v[1] * u[1]));
    const d = len(sub(p, add(w.start, u, along)));
    if (d <= min) { min = d; best = o; }
  }
  return best;
}

/** 현관을 바꾼 새 Scene. 가구는 그대로 두고, 현관문은 서버와 같이 바깥으로 열리게 한다. */
export function withEntrance(scene: Scene, id: string): Scene {
  const target = scene.openings.find((o) => o.id === id);
  if (!target || !isDoor(target) || target.is_entrance) return scene;
  const w = scene.walls.find((w) => w.id === target.wall_id)!, { left } = wallFrame(w), mid = openingMid(scene, target), off = w.thickness / 2 + 0.2;
  const l = inAnyRoom(scene, add(mid, left, off)), r = inAnyRoom(scene, add(mid, left, -off));
  const openings = scene.openings
    .filter((o) => !(o.is_entrance && o.confidence === 0)) // 현관을 못 찾아 서버가 임시로 넣은 문은 실제로 없다
    .map((o): Opening => {
      if (o.id !== id) return o.is_entrance ? { ...o, is_entrance: false } : o;
      return { ...o, is_entrance: true, ...(o.type === "hinged_door" && l !== r ? { swing_side: l ? "right" : "left" } : {}) };
    });
  return { ...scene, openings };
}
