import { describe, expect, it } from "vitest";
import oneroom from "@shared/samples/oneroom_6py.json";
import example from "@shared/samples/plan_example.json";
import tworoom from "@shared/samples/tworoom_messy.json";
import { analyze } from "../lib/analysis";
import { addOpening, addRoom, addWall, area, deleteOpening, deleteWall, editOpening, editRoom, excludeRoom, sectionAt, type Edit } from "../lib/edit";
import { pointInPoly, wallFrame } from "../lib/geometry";
import { roomAt } from "../lib/rules";
import type { Scene, Vec2 } from "../lib/types";
import { validateScene } from "../lib/validate";

const two = () => structuredClone(tworoom) as unknown as Scene, plan = () => structuredClone(example.scene) as unknown as Scene;
const ok = (e: Edit): Scene => { if ("error" in e) throw new Error(e.error); expect(validateScene(e.scene)).toEqual([]); return e.scene; };
const fail = (e: Edit) => ("error" in e ? e.error : "성공함");
const size = (s: Scene, id: string) => area(s.rooms.find((r) => r.id === id)!.polygon), sum = (s: Scene) => s.rooms.reduce((t, r) => t + area(r.polygon), 0);

describe("벽", () => {
  it("긴 벽에서 누른 구간만 지우고 두 방을 합친다", () => {
    const s = two(), n = ok(deleteWall(s, "w_mid_h", 1)); // 안방과 거실 사이. 같은 벽이 작은방·화장실 사이도 막고 있다
    expect(n.rooms.map((r) => r.id).sort()).toEqual(["bath", "living", "small"]);
    expect(size(n, "living")).toBeCloseTo(size(s, "living") + size(s, "master") + 3.2 * 0.1, 1);
    expect(n.openings.some((o) => o.id === "door_master")).toBe(false);
    expect(n.openings.find((o) => o.id === "door_small")).toBeTruthy();
    expect(n.furniture.every((f) => f.room_id !== "master")).toBe(true);
    expect(n.furniture.find((f) => f.id === "desk")!.room_id).toBe("small"); // 다른 방에 두라고 지정한 가구는 그대로다
  });
  it("벽을 그으면 방이 나뉘고, 지우면 돌아온다", () => {
    const s = plan(), n = ok(addWall(s, [0.2, 2], [4.1, 2.05]));
    expect(n.rooms).toHaveLength(3);
    expect(sum(n)).toBeCloseTo(sum(s) - 4.34 * 0.1, 1);
    const w = n.walls.at(-1)!, back = ok(deleteWall(n, w.id, 2));
    expect(back.rooms).toHaveLength(2);
    expect(sum(back)).toBeCloseTo(sum(s), 2);
    expect(analyze(back).passable_area_m2).toBeCloseTo(analyze(s).passable_area_m2, 1);
  });
  it("방을 다 가르지 않는 벽은 장애물로만 남는다", () => {
    const s = plan(), n = ok(addWall(s, [0, 2], [2, 2]));
    expect(n.rooms).toHaveLength(2);
    expect(analyze(n).passable_area_m2).toBeLessThan(analyze(s).passable_area_m2);
  });
  it("바깥벽, 짧은 벽, 겹친 벽은 거절한다", () => {
    expect(fail(deleteWall(two(), "w_top", 1))).toContain("바깥벽");
    expect(fail(addWall(plan(), [2, 2], [2.1, 2]))).toContain("짧습니다");
    expect(fail(addWall(two(), [0.2, 3.25], [2.9, 3.25]))).toContain("이미 벽");
  });
});

describe("방", () => {
  /** 원룸 위쪽에 엘리베이터홀이 방으로 잘못 붙은 도면 */
  const hall = () => {
    const s = plan(), t = 0.2;
    s.rooms.push({ id: "hall", name: "공간", type: "other", polygon: [[0, -0.406], [4.34, -0.406], [4.34, -2.4], [0, -2.4]] });
    s.walls.push({ id: "h1", start: [-0.1, -2.5], end: [4.44, -2.5], thickness: t }, { id: "h2", start: [-0.1, -2.5], end: [-0.1, -0.203], thickness: t }, { id: "h3", start: [4.44, -2.5], end: [4.44, -0.203], thickness: t });
    s.openings.forEach((o) => { o.is_entrance = false; });
    s.openings.push({ id: "lift", type: "sliding_door", wall_id: "h1", offset: 1, width: 0.9, height: 2, is_entrance: true });
    return s;
  };
  it("공용 공간을 제외하면 벽이 정리되고 현관과 크기가 맞춰진다", () => {
    const s = hall(), e = excludeRoom(s, "hall"), n = ok(e);
    expect(n.rooms.map((r) => r.id)).toEqual(["room1", "room2"]);
    expect(n.walls.map((w) => w.id).sort()).toEqual(["w1", "w2", "w3", "w4", "w5", "w6"]);
    expect(n.openings.find((o) => o.is_entrance)!.id).toBe("door1");
    expect(sum(n)).toBeCloseTo(sum(s), 1); // 전용면적은 그대로이므로 남은 방이 커진다
    expect(n.scale.m_per_px!).toBeGreaterThan(s.scale.m_per_px!);
    expect("note" in e && e.note).toContain("26.1㎡");
    const w = n.walls.find((w) => w.id === "w1")!, k = n.scale.m_per_px! / s.scale.m_per_px!;
    expect(w.start[0] / k).toBeCloseTo(-0.111, 2); // 원본 그림과 겹친 자리는 그대로다
  });
  it("면적으로 정한 도면이 아니면 크기 대신 면적을 고친다", () => {
    const s = two(), n = ok(excludeRoom(s, "small"));
    expect(n.scale.area_m2).toBeLessThan(s.scale.area_m2);
    expect(size(n, "living")).toBeCloseTo(size(s, "living"), 5);
    expect(n.furniture.some((f) => f.id === "hanger")).toBe(false);
  });
  it("현관이 사라지거나 방이 없어지는 제외는 거절한다", () => {
    expect(fail(excludeRoom(structuredClone({ ...plan(), rooms: [plan().rooms[0]] }), "room1"))).toContain("하나뿐");
  });
  it("빠진 방을 채워 넣는다", () => {
    const s = plan(), lost = { ...s, rooms: s.rooms.filter((r) => r.id !== "room2") }, n = ok(addRoom(lost, [3, 5]));
    expect(n.rooms).toHaveLength(2);
    const [a, b] = n.rooms.map((r) => area(r.polygon)), [c, d] = s.rooms.map((r) => area(r.polygon));
    expect(b / a).toBeCloseTo(d / c, 1);
    expect(fail(addRoom(s, [-3, -3]))).toContain("막힌 공간");
    expect(fail(addRoom(s, [1, 1]))).toContain("이미 방");
  });
  it("이름과 종류를 바꾼다", () => {
    expect(ok(editRoom(plan(), "room1", { name: "거실", type: "living" })).rooms[0]).toMatchObject({ name: "거실", type: "living" });
    expect(fail(editRoom(plan(), "room1", { name: " " }))).toContain("이름");
  });
});

describe("문과 창", () => {
  it("창으로 잘못 읽은 유리문을 문으로 바꾸고 방향을 뒤집는다", () => {
    let s = ok(editOpening(plan(), "win1", { type: "hinged_door" }));
    const o = () => s.openings.find((o) => o.id === "win1")!, side = o().swing_side;
    expect(o()).not.toHaveProperty("sill_height");
    s = ok(editOpening(s, "win1", { swing: true })); expect(o().swing_side).not.toBe(side);
    s = ok(editOpening(s, "win1", { hinge: true })); expect(o().hinge).toBe("end");
    s = ok(editOpening(s, "win1", { type: "window" })); expect(o()).not.toHaveProperty("hinge");
  });
  it("위치와 폭은 옆 문과 벽 끝을 넘지 않는다", () => {
    const n = ok(editOpening(plan(), "win1", { width: 9 })), w = n.openings.find((o) => o.id === "win1")!, d = n.openings.find((o) => o.id === "door1")!;
    expect(w.offset).toBeGreaterThanOrEqual(d.offset + d.width - 1e-6);
    ok(editOpening(plan(), "win1", { center: -5 }));
  });
  it("문을 넣으면 막힌 방에 갈 수 있다", () => {
    const shut = ok(deleteOpening(plan(), "door3"));
    expect(analyze(shut).isolated_area_m2).toBeGreaterThan(2);
    expect(analyze(ok(addOpening(shut, "w6", 1, "hinged_door"))).isolated_area_m2).toBeLessThan(0.3);
  });
  it("현관은 지우거나 창으로 바꿀 수 없다", () => {
    expect(fail(deleteOpening(plan(), "door1"))).toContain("현관");
    expect(fail(editOpening(plan(), "door1", { type: "window" }))).toContain("현관");
  });
});

it("아무렇게나 고쳐도 올바른 도면만 나온다", () => {
  let seed = 7, done = 0;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647), pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
  for (const base of [two(), plan(), structuredClone(oneroom) as unknown as Scene]) for (let run = 0; run < 12; run++) {
    let s = base;
    for (let i = 0; i < 25; i++) {
      const p = (): Vec2 => [rnd() * 6, rnd() * 6], w = pick(s.walls), t = rnd() * wallFrame(w).length, o = pick(s.openings);
      const e = [() => addWall(s, p(), p()), () => deleteWall(s, w.id, t), () => excludeRoom(s, pick(s.rooms).id), () => addRoom(s, p()), () => addOpening(s, w.id, t, pick(["window", "hinged_door", "sliding_door", "passage"])),
        () => editOpening(s, o.id, { type: pick(["window", "hinged_door", "passage"]) }), () => editOpening(s, o.id, { center: t, width: rnd() * 2 }), () => deleteOpening(s, o.id)][Math.floor(rnd() * 8)]();
      if ("error" in e) { expect(e.error).toMatch(/[다요]$/); continue; }
      s = e.scene; done++;
      expect(validateScene(s)).toEqual([]);
      for (const r of s.rooms) for (let k = 0; k < 6; k++) { const q = p(); if (pointInPoly(q, r.polygon)) expect(s.rooms.filter((x) => pointInPoly(q, x.polygon))).toHaveLength(1); }
      for (const f of s.furniture) expect(s.rooms.some((r) => r.id === f.room_id)).toBe(true);
      expect(sectionAt(s, s.walls[0], 0.5)).toBeTruthy();
    }
    expect(roomAt(s, s.rooms[0].polygon[0]) ?? true).toBeTruthy();
  }
  expect(done).toBeGreaterThan(200);
});
