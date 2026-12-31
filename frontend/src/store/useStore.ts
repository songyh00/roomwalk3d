import { create } from "zustand";
import presets from "@shared/furniture_presets.json";
import sample from "@shared/samples/oneroom_6py.json";
import sampleTwo from "@shared/samples/tworoom_messy.json";
import type { Edit } from "../lib/edit";
import { entrancePoint, inAnyRoom } from "../lib/geometry";
import type { Mode, Outcome } from "../lib/optimizer";
import { withEntrance, type PlanReport, type PlanResult } from "../lib/plan";
import { migrate, roomAt, SIZE_LIMITS } from "../lib/rules";
import { canPlace, resizeFurniture, snapFurniture } from "../lib/snap";
import type { Analysis, Furniture, Preset, Scene, Size, Vec2 } from "../lib/types";
import { validateScene } from "../lib/validate";

export const PRESETS = presets as unknown as Preset[];
export const SAMPLES = [{ label: "6평 원룸", data: sample }, { label: "투룸(어질러짐)", data: sampleTwo }];
/** 조감도, 캐릭터 뒤를 따라가는 3인칭, 눈높이의 1인칭 */
export type ViewMode = "orbit" | "third" | "first";
export const VIEWS: { view: ViewMode; label: string }[] = [{ view: "orbit", label: "조감도" }, { view: "third", label: "3인칭" }, { view: "first", label: "1인칭" }];

/** 매 프레임 바뀌는 값은 React 상태 밖에 둔다 */
// heading은 보는 방향(카메라), facing은 몸이 향한 방향
export const avatar = { pos: [0, 0] as Vec2, heading: 0, facing: 0, pitch: 0, moving: false };

/** 들고 있는 블록. original이 있으면 기존 가구를 옮기는 중 */
export interface Carried { item: Furniture; original: Furniture | null; valid: boolean; grab: Vec2 }

/** 추천안을 보는 동안의 상태. original은 '배치 전' 가구 */
export interface Preview { original: Furniture[]; index: number }

/** 그림에서 인식한 도면. 보정 화면의 배경과 경고에 쓰며 Scene 파일에는 저장하지 않는다 */
export interface Imported { image: string; report: PlanReport; warnings: string[] }

/** 구조를 고치기 전 상태. 가구를 건드리지 않은 수정이면 되돌릴 때 지금 가구를 그대로 둔다 */
interface PlanUndo { scene: Scene; next: Scene }

interface State {
  planUndo: PlanUndo[];
  imported: Imported | null;
  uploadOpen: boolean;
  planOpen: boolean;
  /** 2D 보정에서 구조 수정 탭을 연 상태 */
  planEditing: boolean;
  solving: Mode | null;
  outcome: Outcome | null;
  preview: Preview | null;
  /** 마지막으로 적용한 추천 직전의 가구 */
  undoFurniture: Furniture[] | null;
  scene: Scene;
  sceneVersion: number;
  carried: Carried | null;
  selectedId: string | null;
  hoveredId: string | null;
  view: ViewMode;
  wideLens: boolean;
  showHeatmap: boolean;
  analysis: Analysis | null;
  analysisMs: number;
  toast: { text: string; n: number; info?: boolean } | null;

  loadScene(data: unknown): boolean;
  /** image는 원본 그림의 object URL. 다른 도면을 열면 해제한다 */
  loadPlan(result: PlanResult, image: string): boolean;
  setEntrance(openingId: string): void;
  dismissWarnings(): void;
  /** 벽·문·방을 고친다. 성공하면 true */
  editPlan(edit: (scene: Scene) => Edit): boolean;
  undoPlan(): void;
  setPanel(k: "uploadOpen" | "planOpen" | "planEditing", open: boolean): void;
  loadSample(i: number): void;
  setSolving(m: Mode | null): void;
  setOutcome(o: Outcome): void;
  /** -1이면 배치 전 모습 */
  showProposal(index: number): void;
  applyProposal(): void;
  closeProposals(): void;
  undoApply(): void;
  assignRoom(id: string, roomId: string): void;
  toggleLock(id: string): void;
  pickPreset(p: Preset): void;
  pickUp(id: string, grab: Vec2): void;
  moveCarried(raw: Vec2): void;
  drop(): boolean;
  cancel(): void;
  rotate(): void;
  flip(): void;
  remove(): void;
  resize(id: string, size: Partial<Size>): void;
  select(id: string | null): void;
  hover(id: string | null): void;
  setView(v: ViewMode): void;
  toggle(k: "wideLens" | "showHeatmap"): void;
  toggleGrid(): void;
  setHeight(h: number): void;
  setAnalysis(a: Analysis, ms: number): void;
  /** info면 오류가 아닌 안내로 보여 준다 */
  say(text: string, info?: boolean): void;
}

const newId = (scene: Scene, type: string) => {
  let n = 1;
  while (scene.furniture.some((f) => f.id === `${type}_${n}`)) n++;
  return `${type}_${n}`;
};
const resetAvatar = (scene: Scene) => { avatar.pos = entrancePoint(scene); avatar.heading = avatar.facing = 0; avatar.pitch = 0; };

export const useStore = create<State>()((set, get) => {
  /** 추천안을 보는 중에는 편집을 막는다 */
  const busy = () => { if (get().preview) get().say("추천안을 적용하거나 닫은 뒤 편집하세요"); return !!get().preview; };
  const setFurniture = (furniture: Furniture[]) => set((s) => ({ scene: { ...s.scene, furniture } }));
  const place = (item: Furniture, raw: Vec2) => {
    const { scene } = get();
    const next = { ...item, center: snapFurniture(scene, item, raw) };
    return { item: next, valid: canPlace(scene, next) };
  };
  /** 이미 놓인 가구를 바꾼다. 결과가 겹치면 되돌린다. */
  const edit = (id: string, change: (f: Furniture) => Furniture) => {
    const { scene } = get(), f = scene.furniture.find((f) => f.id === id);
    if (!f || f.fixed) return;
    const { item, valid } = place(change(f), f.center);
    if (valid) setFurniture(scene.furniture.map((x) => (x.id === id ? item : x)));
    else get().say("공간이 부족해 바꿀 수 없습니다");
  };
  const change = (fn: (f: Furniture) => Furniture) => {
    if (busy()) return;
    const { carried, selectedId } = get();
    if (carried) {
      const p = place(fn(carried.item), carried.item.center);
      set({ carried: { ...carried, ...p, grab: [0, 0] } });
    } else if (selectedId) edit(selectedId, fn);
  };

  const initial = sample as unknown as Scene;
  resetAvatar(initial);
  return {
    scene: initial, sceneVersion: 0, carried: null, selectedId: null, hoveredId: null, view: "orbit",
    wideLens: false, showHeatmap: true, analysis: null, analysisMs: 0, toast: null,
    solving: null, outcome: null, preview: null, undoFurniture: null, imported: null, uploadOpen: false, planOpen: false, planEditing: false, planUndo: [],

    loadScene(raw) {
      const data = migrate(raw);
      const errors = validateScene(data);
      if (errors.length) { get().say(`JSON을 열 수 없습니다: ${errors.slice(0, 2).join(" / ")}`); return false; }
      const scene = data as Scene;
      resetAvatar(scene);
      const old = get().imported;
      if (old) URL.revokeObjectURL(old.image);
      set((s) => ({ imported: null, planOpen: false, planEditing: false, planUndo: [], scene, sceneVersion: s.sceneVersion + 1, carried: null, selectedId: null, hoveredId: null, analysis: null, solving: null, outcome: null, preview: null, undoFurniture: null }));
      return true;
    },
    loadPlan({ scene, warnings, report }, image) {
      if (!get().loadScene(scene)) return false;
      set({ imported: { image, report, warnings }, planOpen: true });
      return true;
    },
    setEntrance(id) {
      if (busy()) return;
      get().cancel(); // 들고 있던 가구를 제자리에 두고 바꾼다
      const { scene, imported } = get(), next = withEntrance(scene, id);
      if (next === scene) return;
      resetAvatar(next);
      // 현관을 직접 정했으므로 현관을 확인하라는 경고는 끝났다
      set({ scene: next, outcome: null, planUndo: [...get().planUndo, { scene, next }].slice(-50), imported: imported && { ...imported, warnings: imported.warnings.filter((w) => !w.includes("현관")) } });
    },
    dismissWarnings() { const { imported } = get(); if (imported) set({ imported: { ...imported, warnings: [] } }); },
    editPlan(edit) {
      if (busy()) return false;
      get().cancel();
      const { scene } = get(), result = edit(scene);
      if ("error" in result) { get().say(result.error); return false; }
      const next = result.scene, was = scene.openings.find((o) => o.is_entrance)?.id, now = next.openings.find((o) => o.is_entrance)?.id;
      // 추천 적용 전 가구는 옛 벽에 맞춘 자리라 더는 쓸 수 없다
      set((s) => ({ scene: next, outcome: null, undoFurniture: null, selectedId: null, hoveredId: null, planUndo: [...s.planUndo, { scene, next }].slice(-50) }));
      if (was !== now || next.scale.m_per_px !== scene.scale.m_per_px || !inAnyRoom(next, avatar.pos)) resetAvatar(next);
      if (result.note) get().say(result.note, true);
      return true;
    },
    undoPlan() {
      if (busy()) return;
      get().cancel();
      const { planUndo, scene } = get(), last = planUndo[planUndo.length - 1];
      if (!last) return;
      const keep = last.scene.furniture === last.next.furniture && scene.furniture.every((f) => last.scene.rooms.some((r) => r.id === f.room_id));
      const back = keep ? { ...last.scene, furniture: scene.furniture } : last.scene;
      set({ scene: { ...back, avatar: scene.avatar, settings: scene.settings }, planUndo: planUndo.slice(0, -1), outcome: null, undoFurniture: null, selectedId: null, hoveredId: null });
      resetAvatar(back);
    },
    setPanel: (k, open) => set({ [k]: open } as Partial<State>),
    loadSample(i) { get().loadScene(structuredClone(SAMPLES[i].data)); },

    setSolving: (solving) => set({ solving }),
    setOutcome(outcome) {
      const { scene } = get();
      set({ solving: null, outcome, selectedId: null, preview: outcome.proposals.length ? { original: scene.furniture, index: 0 } : null });
      if (outcome.proposals.length) setFurniture(outcome.proposals[0].furniture);
    },
    showProposal(index) {
      const { preview, outcome } = get();
      if (!preview || !outcome) return;
      set({ preview: { ...preview, index } });
      setFurniture(index < 0 ? preview.original : outcome.proposals[index].furniture);
    },
    applyProposal() {
      const { preview } = get();
      if (preview) set({ undoFurniture: preview.original, preview: null, outcome: null });
    },
    closeProposals() {
      const { preview } = get();
      if (preview) setFurniture(preview.original);
      set({ preview: null, outcome: null });
    },
    undoApply() {
      const { undoFurniture, preview } = get();
      if (!undoFurniture || preview) return;
      get().cancel();
      setFurniture(undoFurniture);
      set({ undoFurniture: null, selectedId: null });
    },
    assignRoom(id, room_id) {
      if (busy()) return;
      const { carried, scene } = get();
      if (carried?.item.id === id) set({ carried: { ...carried, item: { ...carried.item, room_id } } });
      else setFurniture(scene.furniture.map((f) => (f.id === id && !f.fixed ? { ...f, room_id } : f)));
    },
    toggleLock(id) {
      if (busy()) return;
      setFurniture(get().scene.furniture.map((f) => (f.id === id && !f.fixed ? { ...f, locked: !f.locked } : f)));
    },

    pickPreset(p) {
      if (busy()) return;
      get().cancel();
      const { scene } = get();
      const item: Furniture = {
        id: newId(scene, p.type), type: p.type, label: p.label, room_id: scene.rooms[0].id, center: [0, 0], yaw: 0, size: { ...p.size },
        mirrored: false, fixed: false, locked: p.locked, clearances: structuredClone(p.clearances), source: "user",
      };
      const c = scene.rooms[0].polygon.reduce<Vec2>((a, q, _, all) => [a[0] + q[0] / all.length, a[1] + q[1] / all.length], [0, 0]);
      set({ carried: { ...place(item, c), original: null, grab: [0, 0] }, selectedId: null, hoveredId: null });
    },
    pickUp(id, grab) {
      if (busy()) return;
      const { scene } = get(), f = scene.furniture.find((f) => f.id === id);
      if (!f || f.fixed) return;
      setFurniture(scene.furniture.filter((x) => x.id !== id));
      set({ carried: { item: f, original: f, valid: true, grab }, selectedId: null, hoveredId: null });
    },
    moveCarried(raw) {
      const { carried } = get();
      if (!carried) return;
      const p = place(carried.item, [raw[0] + carried.grab[0], raw[1] + carried.grab[1]]);
      const [x, y] = carried.item.center;
      if (p.item.center[0] === x && p.item.center[1] === y && p.valid === carried.valid) return; // 칸이 바뀔 때만 갱신
      set({ carried: { ...carried, ...p } });
    },
    drop() {
      const { carried, scene } = get();
      if (!carried) return false;
      if (!carried.valid) { get().say("다른 가구나 벽과 겹쳐서 놓을 수 없습니다"); return false; }
      // 새 가구이거나 다른 방으로 옮겼으면 놓은 방을 지정한다. 같은 방 안에서 옮기면 지정은 그대로 둔다.
      const from = carried.original && roomAt(scene, carried.original.center), to = roomAt(scene, carried.item.center);
      const item = to && to !== from ? { ...carried.item, room_id: to.id } : carried.item;
      setFurniture([...scene.furniture, item]);
      set({ carried: null, selectedId: item.id });
      return true;
    },
    cancel() {
      const { carried, scene } = get();
      if (carried?.original) setFurniture([...scene.furniture, carried.original]);
      set({ carried: null, selectedId: carried?.original?.id ?? null });
    },
    rotate() { change((f) => ({ ...f, yaw: (f.yaw + 90) % 360 })); },
    flip() { change((f) => ({ ...f, mirrored: !f.mirrored })); },
    remove() {
      if (busy()) return;
      const { carried, selectedId, scene } = get();
      if (carried) set({ carried: null });
      else if (selectedId) {
        const f = scene.furniture.find((f) => f.id === selectedId);
        if (f?.fixed) return get().say("기존 옵션은 지울 수 없습니다");
        setFurniture(scene.furniture.filter((f) => f.id !== selectedId));
        set({ selectedId: null });
      }
    },
    resize(id, size) {
      if (busy()) return;
      const { carried, scene } = get(), clamp = (v: number, [a, b]: readonly [number, number]) => Math.min(b, Math.max(a, v));
      const next = (s: Size): Size => { const n = { ...s, ...size }; return { w: clamp(n.w, SIZE_LIMITS.w), d: clamp(n.d, SIZE_LIMITS.d), h: clamp(n.h, SIZE_LIMITS.h) }; };
      if (carried?.item.id === id) return change((f) => ({ ...f, size: next(f.size) }));
      const f = scene.furniture.find((f) => f.id === id);
      if (!f || f.fixed) return;
      const item = resizeFurniture(scene, f, next(f.size));
      setFurniture(scene.furniture.map((x) => (x.id === id ? item : x)));
      if (!canPlace(scene, item)) get().say("이 크기로는 지금 자리에서 겹칩니다. 옮기거나 '최소 이동으로 고치기'를 눌러 보세요");
    },
    select: (selectedId) => set({ selectedId }),
    hover(hoveredId) { if (get().hoveredId !== hoveredId) set({ hoveredId }); },
    setView: (view) => set({ view }),
    toggle: (k) => set((s) => ({ [k]: !s[k] }) as Partial<State>),
    toggleGrid() {
      set((s) => ({ scene: { ...s.scene, settings: { ...s.scene.settings, grid_snap: s.scene.settings.grid_snap === 0.05 ? 0.1 : 0.05 } } }));
    },
    setHeight: (h) => set((s) => ({ scene: { ...s.scene, avatar: { ...s.scene.avatar, height: h } } })),
    setAnalysis: (analysis, analysisMs) => set({ analysis, analysisMs }),
    say: (text, info) => set((s) => ({ toast: { text, info, n: (s.toast?.n ?? 0) + 1 } })),
  };
});

/** 저장 가능한 가구 + 들고 있는 블록. 분석과 렌더링은 이 Scene을 본다. */
export const liveScene = (s: { scene: Scene; carried: Carried | null }): Scene =>
  s.carried ? { ...s.scene, furniture: [...s.scene.furniture, s.carried.item] } : s.scene;
