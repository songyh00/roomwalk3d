import {
  add, clearancePoly, doorSector, EPS, fullWallPolys, furniturePoly, overlaps, pointInPoly, signedGap, solidWallPolys, wallFrame,
} from "./geometry";
import { gridFor, ISOLATED_LIMIT, type GridEval } from "./grid";
import { entranceZone, roomAt, windowZones } from "./rules";
import type { Analysis, Conflict, Opening, Scene } from "./types";

/** 받침 유무에 맞는 조사. 괄호 속 설명은 무시한다. josa("책상", "이", "가") -> "책상이" */
export function josa(word: string, withFinal: string, without: string) {
  const code = word.replace(/\(.*?\)/g, "").trim().slice(-1).charCodeAt(0) - 0xac00;
  return word + (code >= 0 && code <= 11171 && code % 28 ? withFinal : without);
}

function doorName(scene: Scene, o: Opening) {
  if (o.is_entrance) return "현관문";
  const w = scene.walls.find((w) => w.id === o.wall_id)!, { u, left } = wallFrame(w);
  const mid = add(w.start, u, o.offset + o.width / 2);
  const near = scene.rooms.filter((r) => [1, -1].some((k) => pointInPoly(add(mid, left, k * w.thickness), r.polygon)));
  const inner = near.find((r) => r.type === "bathroom") ?? near.find((r) => r.type === "bedroom") ?? near.find((r) => r.type !== "main" && r.type !== "living");
  return inner ? `${inner.name} 문` : "방문";
}

const cm = (m: number) => `${Math.max(1, Math.round(Math.abs(m) * 100))}cm`;

/** 문·의자·앞 공간 간섭. 기하 연산만 쓰므로 격자 해상도와 무관하다. */
export function findConflicts(scene: Scene): Conflict[] {
  const out: Conflict[] = [], margin = scene.settings.warn_margin;
  const bodies = scene.furniture.map((f) => ({ id: f.id, label: f.label, poly: furniturePoly(f) }));
  const walls = solidWallPolys(scene).map((w) => ({ ...w, label: "벽" }));
  const fullWalls = fullWallPolys(scene).map((w) => ({ ...w, label: "벽" }));

  scene.furniture.forEach((f, i) => {
    const hit = bodies.slice(i + 1).find((b) => overlaps(bodies[i].poly, b.poly));
    const wall = fullWalls.find((w) => overlaps(bodies[i].poly, w.poly));
    for (const t of [hit, wall])
      if (t) out.push({
        type: "overlap", source_id: f.id, target_id: t.id, level: "blocked",
        clearance_m: signedGap(bodies[i].poly, t.poly), message: `${josa(f.label, "이", "가")} ${josa(t.label, "과", "와")} 겹칩니다`,
      });
  });

  const entry = entranceZone(scene), windows = windowZones(scene);
  scene.furniture.forEach((f, i) => {
    const at = roomAt(scene, f.center), want = scene.rooms.find((r) => r.id === f.room_id);
    if (want && at !== want)
      out.push({ type: "wrong_room", source_id: f.id, target_id: f.room_id, level: "blocked", clearance_m: null, message: `${josa(f.label, "이", "가")} 지정한 방(${want.name}) 밖에 있습니다` });
    if (f.size.h > scene.ceiling_height.value)
      out.push({ type: "too_tall", source_id: f.id, target_id: f.id, level: "blocked", clearance_m: scene.ceiling_height.value - f.size.h, message: `${josa(f.label, "이", "가")} 천장보다 ${cm(f.size.h - scene.ceiling_height.value)} 높습니다` });
    if (f.fixed) return;
    for (const w of windows)
      if (f.size.h > w.sill && overlaps(bodies[i].poly, w.poly))
        out.push({ type: "window", source_id: f.id, target_id: w.id, level: "warning", clearance_m: null, message: `${josa(f.label, "이", "가")} 창문을 가립니다` });
    if (entry && overlaps(bodies[i].poly, entry))
      out.push({ type: "entrance", source_id: f.id, target_id: "entrance", level: "warning", clearance_m: null, message: `${josa(f.label, "이", "가")} 현관 안쪽 90cm를 차지합니다` });
  });

  for (const o of scene.openings) {
    const zone = doorSector(scene, o), wide = doorSector(scene, o, margin);
    if (!zone || !wide) continue;
    const name = doorName(scene, o);
    for (const b of bodies) {
      if (!overlaps(wide, b.poly)) continue;
      const gap = signedGap(zone, b.poly), blocked = gap < -EPS;
      out.push({
        type: "door_swing", source_id: o.id, target_id: b.id, level: blocked ? "blocked" : "warning",
        clearance_m: blocked ? gap : Math.max(0, gap),
        message: blocked ? `${name}이 ${b.label}에 걸립니다 (${cm(gap)})` : `${josa(name, "과", "와")} ${b.label} 사이 여유가 10cm 미만입니다`,
      });
    }
  }

  for (const f of scene.furniture) {
    for (const c of f.clearances) {
      const zone = clearancePoly(f, c), wide = c.required ? clearancePoly(f, c, margin) : zone;
      let worst: Conflict | null = null;
      for (const t of [...bodies, ...walls]) {
        if (t.id === f.id || !overlaps(wide, t.poly)) continue;
        const gap = signedGap(zone, t.poly), hit = gap < -EPS, blocked = hit && c.required;
        if (worst && (worst.clearance_m ?? 0) <= gap) continue;
        worst = {
          type: "clearance", source_id: f.id, target_id: t.id, clearance_id: c.id, level: blocked ? "blocked" : "warning",
          clearance_m: hit ? gap : Math.max(0, gap),
          message: hit
            ? `${f.label} ${c.label}: ${t.label}에 ${cm(gap)} 걸립니다`
            : `${f.label} ${c.label}: ${t.label}까지 여유가 10cm 미만입니다`,
        };
      }
      if (worst) out.push(worst);
    }
  }
  return out;
}

/** 가구가 없어도 원래 막혀 있는 방(폭이 좁은 실외기실 등)은 가구 탓으로 돌리지 않는다 */
export function pathTrouble(e: GridEval, empty: GridEval, limit = ISOLATED_LIMIT): boolean {
  if (empty.entranceBlocked) return false;
  return e.entranceBlocked || e.lostRooms.some((id) => !empty.lostRooms.includes(id)) || e.isolated > empty.isolated + limit;
}

export function analyze(scene: Scene): Analysis {
  const grid = gridFor(scene), all = scene.furniture, movable = all.filter((f) => !f.fixed);
  const now = grid.evaluate(all, true), empty = grid.evaluate(all.filter((f) => f.fixed), true);
  const conflicts = findConflicts(scene);

  if (pathTrouble(now, empty)) {
    const lost = now.lostRooms.filter((id) => !empty.lostRooms.includes(id));
    const what = now.entranceBlocked ? "현관 앞"
      : lost.length ? lost.map((id) => scene.rooms.find((r) => r.id === id)!.name).join(", ") + " 가는 길"
      : `안쪽 ${now.isolated.toFixed(1)}㎡로 가는 길`;
    // 하나씩 빼 보고, 뺐을 때 뚫리면 그 가구가 원인이다
    const culprits = movable.filter((f) => !pathTrouble(grid.evaluate(all.filter((x) => x !== f), true), empty));
    const target_id = lost[0] ?? "path";
    if (culprits.length)
      for (const f of culprits)
        conflicts.push({ type: "path_blocked", source_id: f.id, target_id, level: "blocked", clearance_m: null, message: `${josa(f.label, "이", "가")} ${josa(what, "을", "를")} 막습니다` });
    else conflicts.push({ type: "path_blocked", source_id: "path", target_id, level: "blocked", clearance_m: null, message: `${josa(what, "이", "가")} 막혀 있습니다` });
  }

  const fixed = all.filter((f) => f.fixed), never = new Set(empty.unreachable.map((k) => fixed[k].id));
  const unreachable_ids = now.unreachable.map((k) => all[k].id);
  for (const id of unreachable_ids) {
    const f = all.find((f) => f.id === id)!;
    conflicts.push({ type: "unreachable", source_id: id, target_id: id, level: never.has(id) ? "warning" : "blocked", clearance_m: null, message: `${f.label}까지 걸어서 갈 수 없습니다` });
  }

  conflicts.sort((a, b) => Number(b.level === "blocked") - Number(a.level === "blocked"));
  return {
    passable_area_m2: now.area, passable_ratio: now.area / scene.scale.area_m2, isolated_area_m2: now.isolated,
    open_circles: now.open, passage_widths: Object.fromEntries(all.map((f, k) => [f.id, now.widths[k]])),
    unreachable_ids, conflicts, grid: { cols: grid.cols, rows: grid.rows, cell: grid.cell, origin: grid.origin, cells: now.cells! },
  };
}

/** 가구 id별 테두리 색을 정하는 최악 등급 */
export function levelsById(conflicts: Conflict[]): Record<string, "warning" | "blocked"> {
  const out: Record<string, "warning" | "blocked"> = {};
  for (const c of conflicts)
    for (const id of [c.source_id, c.target_id])
      if (out[id] !== "blocked") out[id] = c.level;
  return out;
}

