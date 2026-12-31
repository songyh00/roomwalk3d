import { describe, expect, it } from "vitest";
import presets from "@shared/furniture_presets.json";
import sample from "@shared/samples/oneroom_6py.json";
import tworoom from "@shared/samples/tworoom_messy.json";
import { analyze, findConflicts, josa } from "../lib/analysis";
import { bounds, doorSector, entrancePoint, furniturePoly, inAnyRoom, verticalFov } from "../lib/geometry";
import { moveAvatar, obstaclePolys, turnToward } from "../lib/movement";
import { optimize } from "../lib/optimizer";
import { insideRoom, migrate } from "../lib/rules";
import { canPlace, resizeFurniture, snapFurniture } from "../lib/snap";
import type { Furniture, Preset, Scene, Vec2 } from "../lib/types";
import { validateScene } from "../lib/validate";

const load = () => structuredClone(sample) as unknown as Scene;
const P = presets as unknown as Preset[];
const make = (type: string, center: Vec2, yaw = 0, over: Partial<Furniture> = {}): Furniture => {
  const p = P.find((p) => p.type === type)!;
  return { id: "new", type: p.type, label: p.label, center, yaw, room_id: "room_main", size: { ...p.size }, mirrored: false, fixed: false, locked: false, clearances: p.clearances, source: "user", ...over };
};
const bare = () => { const s = load(); s.furniture = []; return s; };

/** 4m x 3m 방을 폭 gap만 남기고 가로막는다 */
function corridor(gap: number): Scene {
  const s = bare();
  s.walls = [
    { id: "t", start: [-0.05, -0.05], end: [4.05, -0.05], thickness: 0.1 },
    { id: "r", start: [4.05, -0.05], end: [4.05, 3.05], thickness: 0.1 },
    { id: "b", start: [-0.05, 3.05], end: [4.05, 3.05], thickness: 0.1 },
    { id: "l", start: [-0.05, -0.05], end: [-0.05, 3.05], thickness: 0.1 },
  ];
  s.openings = [{ id: "e", type: "hinged_door", wall_id: "l", offset: 1, width: 0.9, height: 2, hinge: "start", swing_side: "left", max_angle: 90, is_entrance: true }];
  s.rooms = [{ id: "room_main", name: "방", type: "main", polygon: [[0, 0], [4, 0], [4, 3], [0, 3]] }];
  s.scale.area_m2 = 12;
  s.furniture = [make("hanger", [2, (3 - gap) / 2], 0, { size: { w: 0.4, d: 3 - gap, h: 1 }, clearances: [] })];
  return s;
}

describe("스키마", () => {
  it("샘플이 통과한다", () => expect(validateScene(load())).toEqual([]));
  it("모든 프리셋을 넣은 Scene이 통과한다", () => {
    const s = bare();
    s.furniture = P.map((p, i) => make(p.type, [1, 1], 0, { id: `f${i}` }));
    expect(P).toHaveLength(7);
    expect(validateScene(s)).toEqual([]);
  });
  it("잘못된 참조와 형식을 잡는다", () => {
    const a = load(); a.openings[0].wall_id = "nope";
    expect(validateScene(a).join()).toContain("nope");
    const b = load() as any; delete b.openings[1].hinge;
    expect(validateScene(b).length).toBeGreaterThan(0);
  });
});

describe("동선", () => {
  it("빈 직사각형 방은 모서리만 빼고 거의 전부 이동 가능하다", () => {
    const s = corridor(1); s.furniture = [];
    const a = analyze(s).passable_area_m2;
    // 원이 닿지 못하는 네 모서리 = (4 - π)r²
    expect(a).toBeCloseTo(12 - (4 - Math.PI) * 0.225 ** 2, 1);
  });
  it("40cm 틈은 막히고 50cm 틈은 통과한다 (반경 22.5cm)", () => {
    const narrow = analyze(corridor(0.4)), wide = analyze(corridor(0.5));
    expect(narrow.conflicts.some((c) => c.type === "path_blocked" && c.source_id === "new")).toBe(true);
    expect(narrow.isolated_area_m2).toBeGreaterThan(4);
    expect(wide.conflicts.some((c) => c.type === "path_blocked")).toBe(false);
  });
  it("샘플 배치는 막힌 곳이 없다", () => {
    const a = analyze(load());
    expect(a.conflicts.filter((c) => c.level === "blocked")).toEqual([]);
    expect(a.unreachable_ids).toEqual([]);
  });
});

describe("간섭", () => {
  it("욕실문 앞 냉장고를 잡아낸다", () => {
    const s = load(); s.furniture.push(make("fridge", [1.9, 4.6]));
    const c = findConflicts(s).find((c) => c.type === "door_swing")!;
    expect(c).toMatchObject({ source_id: "door_bath", target_id: "new", level: "blocked" });
  });
  it("욕실문은 욕실 밖, 현관문은 집 밖으로 열린다", () => {
    const s = load(), [, entrance, bath] = s.openings;
    expect(Math.max(...doorSector(s, bath)!.map((p) => p[0]))).toBeCloseTo(2.3);
    expect(Math.min(...doorSector(s, entrance)!.map((p) => p[1]))).toBeGreaterThan(5.5);
  });
  it("의자 뒤 60cm: 부족하면 불가, 10cm 미만 여유면 주의, 충분하면 통과", () => {
    const at = (behind: number) => {
      const s = corridor(1);
      s.furniture = [make("desk_chair", [2, 0.3]), make("hanger", [2, 0.6 + behind + 0.225], 0, { id: "h", clearances: [] })];
      return findConflicts(s).find((c) => c.clearance_id === "chair")?.level;
    };
    expect([at(0.5), at(0.65), at(0.75)]).toEqual(["blocked", "warning", undefined]);
  });
  it("구석에 밀착한 냉장고는 옆 벽 때문에 경고하지 않는다", () => {
    for (const mirrored of [false, true]) {
      const s = corridor(1); s.furniture = [make("fridge", [0.275, 0.3], 0, { mirrored })];
      expect(findConflicts(s)).toEqual([]);
    }
  });
  it("yaw 90이면 앞면이 왼쪽(-x)을 향한다", () => {
    const s = corridor(1); // 오른쪽 벽을 등진 책상, 왼쪽에 장애물
    s.furniture = [make("desk_chair", [3.7, 1.5], 90), make("hanger", [3.0, 1.5], 0, { id: "h", clearances: [] })];
    expect(findConflicts(s).some((c) => c.clearance_id === "chair" && c.level === "blocked")).toBe(true);
  });
});

it("조사를 받침에 맞춘다", () => {
  expect([josa("책상", "이", "가"), josa("냉장고", "이", "가"), josa("변기(옵션)", "이", "가")]).toEqual(["책상이", "냉장고가", "변기(옵션)가"]);
});

describe("스냅", () => {
  it("벽 근처나 벽 너머를 가리켜도 벽에 밀착한다", () => {
    const s = bare(), bed = make("bed_single", [0, 0]);
    expect(snapFurniture(s, bed, [0.6, 1.1])).toEqual([0.5, 1]);
    expect(snapFurniture(s, bed, [-3, -3])).toEqual([0.5, 1]);
    expect(snapFurniture(s, bed, [9, -3])).toEqual([3.1, 1]);
  });
  it("회전하면 폭과 깊이가 바뀐 채로 밀착한다", () =>
    expect(snapFurniture(bare(), make("bed_single", [0, 0], 90), [0.9, 0.4])).toEqual([1, 0.5]));
  it("벽에서 멀면 모서리가 격자에 맞는다", () => {
    const s = bare(); s.settings.grid_snap = 0.1;
    const [x, y] = snapFurniture(s, make("fridge", [0, 0]), [1.83, 1.77]);
    expect((x - 0.275) * 10).toBeCloseTo(Math.round((x - 0.275) * 10), 5);
    expect((y - 0.3) * 10).toBeCloseTo(Math.round((y - 0.3) * 10), 5);
  });
  it("어디를 가리켜도 빈 방에서는 놓을 수 있거나 거부된다: 벽을 뚫고 놓이지 않는다", () => {
    const s = bare();
    let ok = 0, all = 0;
    for (const p of P) for (const yaw of [0, 90]) for (let x = -0.5; x < 4; x += 0.13) for (let y = -0.5; y < 6; y += 0.13) {
      const it0 = make(p.type, [0, 0], yaw); it0.center = snapFurniture(s, it0, [x, y]); all++;
      if (!canPlace(s, it0)) continue;
      ok++;
      expect(furniturePoly(it0, -0.01).every((q) => inAnyRoom(s, q))).toBe(true);
    }
    expect(ok / all).toBeGreaterThan(0.8);
  });
  it("가구끼리 겹치면 놓을 수 없다", () => expect(canPlace(load(), make("fridge", [0.5, 1]))).toBe(false));
});

describe("이동·카메라", () => {
  it("무작위로 걸어도 벽과 가구를 통과하지 않는다", () => {
    const s = load(), polys = obstaclePolys(s), b = bounds(s);
    let p = entrancePoint(s), seed = 1, visitedBath = false;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    let dir = 0;
    for (let i = 0; i < 40000; i++) {
      if (i % 25 === 0) dir = rnd() * Math.PI * 2;
      p = moveAvatar(s, polys, p, [Math.cos(dir) * 0.07, Math.sin(dir) * 0.07]);
      visitedBath ||= p[0] < 1.3 && p[1] > 3.9;
      expect(p[0] > b.minX && p[0] < b.maxX && p[1] > b.minY && p[1] < b.maxY).toBe(true);
    }
    expect(visitedBath).toBe(true);
  });
  it("수평 65°는 16:9에서 수직 약 39°", () => expect(verticalFov(65, 16 / 9)).toBeCloseTo(39.4, 1));
});

describe("방 지정·치수", () => {
  const two = () => structuredClone(tworoom) as unknown as Scene;
  it("v1.1 파일을 v1.2로 올리고 room_id를 채운다", () => {
    const old = load() as any; old.version = "1.1";
    old.furniture.forEach((f: any) => { delete f.room_id; delete f.locked; }); old.rooms.forEach((r: any) => delete r.name);
    expect(validateScene(old).length).toBeGreaterThan(0);
    const s = migrate(old) as Scene;
    expect(validateScene(s)).toEqual([]);
    expect(s.furniture.find((f) => f.id === "toilet")!.room_id).toBe("room_bath");
  });
  it("없는 방을 지정하면 거부하고, 지정한 방 밖이면 불가로 표시한다", () => {
    const s = two(); expect(validateScene(s)).toEqual([]);
    expect(findConflicts(s).some((c) => c.type === "wrong_room" && c.source_id === "desk")).toBe(true);
    s.furniture[3].room_id = "nope"; expect(validateScene(s).join()).toContain("nope");
  });
  it("벽에 붙은 면을 유지하며 크기를 바꾼다", () => {
    const s = load(), bed = s.furniture.find((f) => f.id === "bed")!;
    expect(resizeFurniture(s, bed, { w: 0.9, d: 1.9, h: 0.5 }).center).toEqual([0.45, 0.95]);
    const desk = s.furniture.find((f) => f.id === "desk")!; // 오른쪽 벽에 등을 붙인 책상
    expect(resizeFurniture(s, desk, { ...desk.size, d: 0.8 }).center[0]).toBeCloseTo(3.2);
  });
  it("높이가 창턱을 넘으면 창 가림, 천장을 넘으면 불가", () => {
    const s = load(), bed = s.furniture.find((f) => f.id === "bed")!;
    bed.size.h = 1.8; expect(findConflicts(s).some((c) => c.type === "window")).toBe(true);
    bed.size.h = 2.4; expect(findConflicts(s).some((c) => c.type === "too_tall")).toBe(true);
  });
});

describe("최적화", () => {
  const two = () => structuredClone(tworoom) as unknown as Scene;
  const sound = (s: Scene, r: ReturnType<typeof optimize>) => {
    expect(r.status).toBe("ok");
    for (const p of r.proposals) {
      const next = { ...s, furniture: p.furniture };
      expect(analyze(next).conflicts.filter((c) => c.level === "blocked")).toEqual([]);
      expect(validateScene(next)).toEqual([]);
      expect(p.furniture.map((f) => f.id)).toEqual(s.furniture.map((f) => f.id));
      for (const f of p.furniture) {
        const was = s.furniture.find((x) => x.id === f.id)!;
        expect(insideRoom(f, s.rooms.find((r) => r.id === was.room_id)!)).toBe(true);
        expect({ size: f.size, mirrored: f.mirrored }).toEqual({ size: was.size, mirrored: was.mirrored });
        if (was.fixed || was.locked) expect(f).toEqual(was);
      }
    }
  };
  it("투룸 수리: 2개만 옮겨 불가를 없앤다", () => {
    const s = two(), r = optimize(s, "repair"); sound(s, r);
    expect(r.minimal).toBe(true); expect(r.proposals[0].moves.map((m) => m.id).sort()).toEqual(["bed", "desk"]);
  });
  it("자동 배치: 모든 가구가 지정된 방에 있고 서로 다른 3안을 낸다", () => {
    for (const seed of [1, 2, 3]) { const s = two(), r = optimize(s, "auto", { seed }); sound(s, r); expect(r.proposals).toHaveLength(3); }
  }, 30000);
  it("원룸 수리: 문을 막은 냉장고 하나만 옮긴다", () => {
    const s = load(); s.furniture.push(make("fridge", [1.875, 4.4]));
    const r = optimize(s, "repair"); sound(s, r); expect(r.proposals.every((p) => p.moves.length === 1 && p.moves[0].id === "new")).toBe(true);
  });
  it("문제가 없으면 손대지 않는다", () => expect(optimize(load(), "repair").status).toBe("not_needed"));
  it("너무 큰 가구는 이유를 알려준다", () => {
    const s = two(), b = s.furniture.find((f) => f.id === "bed")!; b.room_id = "bath"; b.size = { w: 1.8, d: 2, h: 0.5 };
    const r = optimize(s, "repair"); expect(r.status).toBe("infeasible"); expect(r.reasons.join()).toContain("화장실의 벽면에");
  });
  it("고정한 가구가 문제면 고정을 풀라고 알려준다", () => {
    const s = two(); s.furniture.find((f) => f.id === "bed")!.locked = true;
    const r = optimize(s, "repair"); expect(r.status).toBe("infeasible"); expect(r.reasons[0]).toContain("고정");
  });
});

describe("걷는 쪽으로 돌기", () => {
  it("가까운 쪽으로 돌아 목표에서 멈춘다", () => {
    expect(turnToward(3, -3, 0.016, 9)).toBeGreaterThan(3); // 180도를 넘어가는 쪽이 가깝다
    let a = 0; for (let i = 0; i < 120; i++) a = turnToward(a, Math.PI / 2, 1 / 60, 9);
    expect(a).toBeCloseTo(Math.PI / 2, 3);
    expect(turnToward(0, 2, 0.1, 9, 1)).toBeCloseTo(0.1); // 최고 속도를 넘지 않는다
  });
});
