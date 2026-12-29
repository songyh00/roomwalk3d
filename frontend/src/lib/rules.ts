import { add, furniturePoly, inAnyRoom, pointInPoly, signedGap, wallFrame } from "./geometry";
import type { Furniture, FurnitureType, Room, Scene, Vec2 } from "./types";

/** 생활 규칙 상수. 근거가 되는 표준이 아니라 경험칙이므로 필요하면 조정한다. */
export const RULES = {
  entranceDepth: 0.9, // 현관 안쪽에 비워 둘 깊이
  frontSpace: 0.5, // 가구 앞면과 벽 사이 최소 거리(자동 배치 전용)
  windowDepth: 0.5, // 키 큰 가구가 이 안에 있으면 창을 가린다고 본다
};
export const SIZE_LIMITS = { w: [0.2, 3], d: [0.2, 3], h: [0.2, 2.6] } as const;
/** 옆면을 벽에 붙여도 되는 가구. 나머지는 등만 붙인다. */
export const SIDE_TO_WALL: FurnitureType[] = ["bed_single", "bed_super_single", "desk_chair"];
export const isBed = (f: Furniture) => f.type === "bed_single" || f.type === "bed_super_single";

export const roomAt = (scene: Scene, p: Vec2): Room | undefined => scene.rooms.find((r) => pointInPoly(p, r.polygon));

/** 가구 전체가 방 폴리곤 안에 있는지. 도면 인식 오차를 고려해 3cm까지 봐준다. */
export function insideRoom(f: Furniture, room: Room, tolerance = 0.03): boolean {
  const poly = furniturePoly(f, -tolerance);
  if (!poly.every((p) => pointInPoly(p, room.polygon))) return false;
  return room.polygon.every((a, i, all) => signedGap([a, all[(i + 1) % all.length]], poly) >= -1e-6);
}

/** 벽의 안쪽(방 쪽)으로 depth만큼 뻗은 사각형 */
function inwardZone(scene: Scene, wallId: string, from: number, to: number, depth: number): Vec2[] | null {
  const w = scene.walls.find((w) => w.id === wallId);
  if (!w || to <= from) return null;
  const { u, left } = wallFrame(w), mid = add(w.start, u, (from + to) / 2), t = w.thickness / 2;
  const side = [1, -1].find((k) => inAnyRoom(scene, add(mid, left, k * (t + 0.1))));
  if (!side) return null;
  const a = add(add(w.start, u, from), left, side * t), b = add(add(w.start, u, to), left, side * t);
  return [a, b, add(b, left, side * depth), add(a, left, side * depth)];
}

export function entranceZone(scene: Scene): Vec2[] | null {
  const o = scene.openings.find((o) => o.is_entrance);
  return o ? inwardZone(scene, o.wall_id, o.offset, o.offset + o.width, RULES.entranceDepth) : null;
}

export function windowZones(scene: Scene): { id: string; sill: number; poly: Vec2[] }[] {
  return scene.openings.filter((o) => o.type === "window").flatMap((o) => {
    const poly = inwardZone(scene, o.wall_id, o.offset + 0.05, o.offset + o.width - 0.05, RULES.windowDepth);
    return poly ? [{ id: o.id, sill: o.sill_height ?? 0, poly }] : [];
  });
}

/** v1.1 파일을 v1.2로 올린다. room_id는 가구 중심이 놓인 방으로 채운다. */
export function migrate(data: any): any {
  if (data?.version !== "1.1" || !Array.isArray(data.rooms) || !Array.isArray(data.furniture)) return data;
  const NAMES: Record<string, string> = { main: "방", bathroom: "화장실", kitchen: "주방", entrance: "현관", balcony: "발코니", other: "공간" };
  const rooms: Room[] = data.rooms.map((r: any) => ({ ...r, name: r.name ?? NAMES[r.type] ?? r.id }));
  return {
    ...data, version: "1.2", rooms,
    furniture: data.furniture.map((f: any) => ({
      ...f, locked: f.locked ?? (f.fixed || f.type === "washer_drum"),
      room_id: f.room_id ?? (Array.isArray(f.center) && rooms.find((r) => pointInPoly(f.center, r.polygon))?.id) ?? rooms[0]?.id,
    })),
  };
}
