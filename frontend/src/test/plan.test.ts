import { afterEach, describe, expect, it, vi } from "vitest";
import tworoom from "@shared/samples/tworoom_messy.json";
import sample from "@shared/samples/oneroom_6py.json";
import example from "@shared/samples/plan_example.json";
import { analyze } from "../lib/analysis";
import { doorSector, entrancePoint, inAnyRoom } from "../lib/geometry";
import { metricsOf } from "../lib/optimizer";
import { getHealth, isDoor, nearestDoor, openingMid, parsePlan, withEntrance, type PlanResult } from "../lib/plan";
import type { Scene } from "../lib/types";
import { validateScene } from "../lib/validate";
import { avatar, useStore } from "../store/useStore";

const two = () => structuredClone(tworoom) as unknown as Scene;
/** 1px = 1cm, 원점이 그림의 (100, 50)에 있는 응답 */
const result = (scene = structuredClone(sample) as unknown as Scene): PlanResult => {
  scene.scale.m_per_px = 0.01;
  return { scene, warnings: ["바깥으로 난 문이 2개입니다. 현관이 맞는지 확인하세요", "다른 경고"], report: { origin_px: [100, 50], image_size: [600, 700], room_coverage: 1, wall_coverage: 1, broken_room: 0, outside_room: 0 } };
};
const file = new File(["x"], "plan.png", { type: "image/png" });
const server = (...replies: [number, unknown][]) => {
  const sent: Record<string, FormDataEntryValue>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_: string, init?: RequestInit) => {
    if (init?.body) sent.push(Object.fromEntries((init.body as FormData).entries()));
    const [status, body] = replies.shift()!;
    return new Response(body === undefined ? "" : JSON.stringify(body), { status });
  }));
  return sent;
};
const go = (scale: Parameters<typeof parsePlan>[1]) => parsePlan(file, scale, new AbortController().signal);
afterEach(() => vi.unstubAllGlobals());

it("가구가 없는 도면도 빈 공간 지름을 잰다", () => {
  const s = two(); s.furniture = [];
  expect(metricsOf(s, analyze(s)).openDiameter).toBeGreaterThan(1);
});

describe("분석 서버", () => {
  it("상태를 구분한다", async () => {
    server([200, { status: "ok", device: "cuda" }], [200, { status: "ok", device: "cpu" }], [200, { status: "model_unavailable", device: null }], [500, undefined]);
    expect([await getHealth(), await getHealth(), await getHealth(), await getHealth()]).toEqual(["cuda", "cpu", "no_model", "offline"]);
  });
  it("면적은 그대로 보내고, 비워 두면 보내지 않는다", async () => {
    const sent = server([200, result()], [200, result()]);
    await go({ kind: "area", m2: 19.8 }); await go({ kind: "none" });
    expect(sent[0].area_m2).toBe("19.8"); expect(Object.keys(sent[1])).toEqual(["file"]);
  });
  it("가로·세로는 인식한 범위의 두 점과 길이로 바꿔 보낸다", async () => {
    const s = result().scene, xs = s.rooms.flatMap((r) => r.polygon.map((p) => p[0])), W = Math.max(...xs) - Math.min(...xs), left = 100 + Math.min(...xs) * 100;
    const sent = server([200, result()], [200, result()], [200, result()], [200, result()]);
    await go({ kind: "size", w: 4 });
    expect(Number(sent[1].ref_x1)).toBeCloseTo(left); expect(Number(sent[1].ref_x2)).toBeCloseTo(left + W * 100);
    expect(sent[1].ref_y1).toBe(sent[1].ref_y2); expect(sent[1].ref_length_m).toBe("4"); expect(sent[1].area_m2).toBeUndefined();
    const r = await go({ kind: "size", w: 4, h: 3 }); // 샘플은 세로로 길다
    expect(sent[3].ref_length_m).toBe("5"); expect(r.warnings[0]).toContain("비율");
  });
  it("오류를 사용자가 읽을 문장으로 바꾼다", async () => {
    server([422, { detail: "닫힌 방을 찾지 못했습니다" }], [422, { detail: [{ msg: "x" }] }], [502, undefined]);
    await expect(go({ kind: "none" })).rejects.toThrow("닫힌 방을 찾지 못했습니다");
    await expect(go({ kind: "none" })).rejects.toThrow("입력한 값");
    await expect(go({ kind: "none" })).rejects.toThrow("연결할 수 없습니다");
  });
});

describe("현관 지정", () => {
  const other = (s: Scene) => s.openings.find((o) => isDoor(o) && !o.is_entrance)!;
  it("누른 곳에서 가까운 문만 고른다", () => {
    const s = two(), d = other(s), [x, y] = openingMid(s, d);
    expect(nearestDoor(s, [x + 0.1, y + 0.1])?.id).toBe(d.id); expect(nearestDoor(s, [x + 50, y])).toBeNull();
  });
  it("현관은 하나이고 가구와 스키마는 그대로다", () => {
    const s = two(), n = withEntrance(s, other(s).id);
    expect(n.openings.filter((o) => o.is_entrance).map((o) => o.id)).toEqual([other(s).id]);
    expect(validateScene(n)).toEqual([]); expect(n.furniture).toBe(s.furniture); expect(() => analyze(n)).not.toThrow();
    expect(withEntrance(s, s.openings.find((o) => o.type === "window")!.id)).toBe(s);
  });
  it("외벽 문은 바깥으로 열리고, 서버가 임시로 넣은 현관은 사라진다", () => {
    const s = two(), e = s.openings.find((o) => o.is_entrance)!;
    e.is_entrance = false;
    e.swing_side = "left"; const a = withEntrance(s, e.id);
    e.swing_side = "right"; const b = withEntrance(s, e.id);
    for (const n of [a, b]) {
      const sector = doorSector(n, n.openings.find((o) => o.id === e.id)!)!, c = sector.reduce((m, p) => [m[0] + p[0] / sector.length, m[1] + p[1] / sector.length], [0, 0]);
      expect(inAnyRoom(n, [c[0], c[1]])).toBe(false);
    }
    const t = two(); Object.assign(t.openings.find((o) => o.is_entrance)!, { confidence: 0 });
    expect(withEntrance(t, other(t).id).openings).toHaveLength(t.openings.length - 1);
  });
});

describe("저장소", () => {
  it("도면을 열고 현관을 바꾸면 아바타와 경고가 따라온다", () => {
    const s = useStore.getState();
    expect(s.loadPlan(result(two()), "blob:a")).toBe(true);
    expect(useStore.getState().planOpen).toBe(true); expect(useStore.getState().imported?.warnings).toHaveLength(2);
    const before = useStore.getState().scene, d = before.openings.find((o) => isDoor(o) && !o.is_entrance)!;
    s.setEntrance(d.id);
    const now = useStore.getState();
    expect(avatar.pos).toEqual(entrancePoint(now.scene)); expect(now.scene.furniture).toEqual(before.furniture);
    expect(now.imported?.warnings).toEqual(["다른 경고"]);
  });
  it("추천안을 보는 중에는 현관을 바꾸지 않는다", () => {
    useStore.getState().loadScene(two());
    const { scene } = useStore.getState();
    useStore.setState({ preview: { original: scene.furniture, index: 0 } });
    useStore.getState().setEntrance(scene.openings.find((o) => isDoor(o) && !o.is_entrance)!.id);
    expect(useStore.getState().scene).toBe(scene);
    useStore.setState({ preview: null });
  });
  it("샘플을 열면 올린 그림을 놓아준다", () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    useStore.getState().loadPlan(result(), "blob:b"); useStore.getState().loadSample(0);
    expect(revoke).toHaveBeenCalledWith("blob:b"); expect(useStore.getState().imported).toBeNull(); expect(useStore.getState().planOpen).toBe(false);
    revoke.mockRestore();
  });
});

describe("예시 도면", () => {
  it("서버 없이 열리고 현관을 바꿀 수 있다", () => {
    expect(useStore.getState().loadPlan(structuredClone(example) as unknown as PlanResult, "example.webp")).toBe(true);
    const s = useStore.getState(), other = s.scene.openings.find((o) => isDoor(o) && !o.is_entrance)!;
    expect(s.planOpen && s.imported?.image).toBe("example.webp");
    s.setEntrance(other.id);
    expect(useStore.getState().scene.openings.find((o) => o.is_entrance)?.id).toBe(other.id);
  });
});
