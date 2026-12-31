import { useEffect, useRef, useState } from "react";
import { addOpening, addRoom, addWall, deleteOpening, deleteWall, editOpening, editRoom, excludeRoom, OPENING_TYPES, ROOM_TYPES, sectionAt, snapWall, type Edit } from "../lib/edit";
import { bounds, wallSegmentPoly, wallFrame } from "../lib/geometry";
import { isDoor, nearestDoor, openingMid } from "../lib/plan";
import type { Opening, Room, Scene, Vec2, Wall } from "../lib/types";
import { useStore } from "../store/useStore";
import { click, CmInput } from "./controls";

type Tool = "select" | "wall" | "door" | "window" | "room";
type Picked = { kind: "opening" | "room"; id: string } | { kind: "wall"; id: string; t: number };
const TOOLS: { tool: Tool; label: string; hint: string }[] = [
  { tool: "select", label: "고르기", hint: "고칠 방, 벽, 문, 창을 눌러 주세요." },
  { tool: "wall", label: "벽 그리기", hint: "빠진 벽을 따라 드래그하세요. 방을 가로지르면 둘로 나뉩니다." },
  { tool: "door", label: "문 추가", hint: "문이 있어야 할 벽을 눌러 주세요." },
  { tool: "window", label: "창 추가", hint: "창이 있어야 할 벽을 눌러 주세요." },
  { tool: "room", label: "방 추가", hint: "벽으로 막혔는데 방으로 칠해지지 않은 곳을 눌러 주세요." },
];
const points = (p: Vec2[]) => p.map((v) => v.join()).join(" ");
const middle = (p: Vec2[]): Vec2 => { const xs = p.map((v) => v[0]), ys = p.map((v) => v[1]); return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2]; };
const along = (w: Wall, p: Vec2) => { const { u, length } = wallFrame(w); return Math.min(length, Math.max(0, (p[0] - w.start[0]) * u[0] + (p[1] - w.start[1]) * u[1])); };
/** 누른 곳에서 가장 가까운 벽 */
function nearestWall(scene: Scene, p: Vec2, reach: number): { wall: Wall; t: number } | null {
  const all = scene.walls.map((wall) => { const t = along(wall, p), { u } = wallFrame(wall); return { wall, t, d: Math.hypot(wall.start[0] + u[0] * t - p[0], wall.start[1] + u[1] * t - p[1]) - wall.thickness / 2 }; });
  const best = all.reduce((a, b) => (b.d < a.d ? b : a));
  return best.d <= reach ? best : null;
}

function RoomFix({ room, run }: { room: Room; run: (e: (s: Scene) => Edit) => boolean }) {
  const [name, setName] = useState(room.name);
  useEffect(() => setName(room.name), [room.id, room.name]);
  const rename = () => { if (name.trim() === room.name) return; if (!run((s) => editRoom(s, room.id, { name: name.trim() }))) setName(room.name); };
  return (
    <div className="fix">
      <strong>방</strong>
      <label className="line"><span>이름</span><input value={name} maxLength={20} onChange={(e) => setName(e.target.value)} onBlur={rename} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} /></label>
      <label className="line"><span>종류</span>
        <select value={room.type} onChange={(e) => {
          const type = e.target.value as Room["type"], label = ROOM_TYPES.find((t) => t.type === type)!.name;
          run((s) => editRoom(s, room.id, { type, name: label }));
        }}>{ROOM_TYPES.map((t) => <option key={t.type} value={t.type}>{t.name}</option>)}</select>
      </label>
      <button className="danger" onClick={click(() => run((s) => excludeRoom(s, room.id)))}>우리 집이 아님 (제외)</button>
      <small>엘리베이터홀이나 계단처럼 함께 쓰는 공간을 뺍니다.</small>
    </div>
  );
}

function OpeningFix({ o, run }: { o: Opening; run: (e: (s: Scene) => Edit) => boolean }) {
  const setEntrance = useStore((s) => s.setEntrance);
  return (
    <div className="fix">
      <strong>{o.is_entrance ? "현관" : o.type === "window" ? "창" : "문"}</strong>
      <label className="line"><span>종류</span>
        <select value={o.type} onChange={(e) => run((s) => editOpening(s, o.id, { type: e.target.value as Opening["type"] }))}>{OPENING_TYPES.map((t) => <option key={t.type} value={t.type}>{t.name}</option>)}</select>
      </label>
      <CmInput label="위치" value={o.offset + o.width / 2} limits={[0, 99]} onCommit={(m) => run((s) => editOpening(s, o.id, { center: m }))} />
      <CmInput label="폭" value={o.width} limits={[0.3, 6]} onCommit={(m) => run((s) => editOpening(s, o.id, { width: m }))} />
      <div className="row">
        {o.type === "hinged_door" && <><button onClick={click(() => run((s) => editOpening(s, o.id, { swing: true })))}>여는 쪽 바꾸기</button>
          <button onClick={click(() => run((s) => editOpening(s, o.id, { hinge: true })))}>경첩 바꾸기</button></>}
        {isDoor(o) && !o.is_entrance && <button onClick={click(() => setEntrance(o.id))}>현관으로 지정</button>}
        {!o.is_entrance && <button className="danger" onClick={click(() => run((s) => deleteOpening(s, o.id)))}>삭제</button>}
      </div>
    </div>
  );
}

/** 도면 보정: 원본 그림 위에 인식 결과를 겹쳐 보여 주고, 현관을 정하거나 잘못 읽은 구조를 고친다. 샘플처럼 그림이 없으면 도면만 그린다. */
export function PlanPanel() {
  const scene = useStore((s) => s.scene), imported = useStore((s) => s.imported), undoCount = useStore((s) => s.planUndo.length), editing = useStore((s) => s.planEditing);
  const { setEntrance, dismissWarnings, setPanel, say, editPlan, undoPlan } = useStore.getState();
  const svg = useRef<SVGSVGElement>(null);
  const [tool, setTool] = useState<Tool>("select"), [picked, setPicked] = useState<Picked | null>(null), [draft, setDraft] = useState<[Vec2, Vec2] | null>(null);
  const k = scene.scale.m_per_px, b = bounds(scene), pad = 0.6;
  // viewBox의 단위는 m. 그림이 있으면 그림 전체, 없으면 방 전체를 담는다
  const [x, y, w, h] = imported && k
    ? [-imported.report.origin_px[0] * k, -imported.report.origin_px[1] * k, imported.report.image_size[0] * k, imported.report.image_size[1] * k]
    : [b.minX - pad, b.minY - pad, b.maxX - b.minX + 2 * pad, b.maxY - b.minY + 2 * pad];
  const unit = Math.max(w, h) / 100; // 도면 크기와 상관없이 같은 크기로 보이는 글자와 표시
  const doors = scene.openings.filter(isDoor), choosing = editing && tool === "select";
  const room = picked?.kind === "room" ? scene.rooms.find((r) => r.id === picked.id) : undefined, opening = picked?.kind === "opening" ? scene.openings.find((o) => o.id === picked.id) : undefined;
  const wall = picked?.kind === "wall" ? scene.walls.find((v) => v.id === picked.id) : undefined, part = wall && picked?.kind === "wall" ? sectionAt(scene, wall, Math.min(picked.t, wallFrame(wall).length)) : undefined;

  const run = (edit: (s: Scene) => Edit) => editPlan(edit);
  const start = (t: Tool) => { setTool(t); setPicked(null); setDraft(null); };
  const at = (e: { clientX: number; clientY: number }): Vec2 | null => {
    const m = svg.current?.getScreenCTM();
    if (!m) return null;
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
    return [p.x, p.y];
  };
  const pick = (e: React.MouseEvent) => {
    const p = at(e);
    if (!p || (editing && tool === "wall")) return;
    if (!editing) {
      const door = nearestDoor(scene, p, Math.max(0.6, 5 * unit));
      if (door) setEntrance(door.id); else say("문 표시를 눌러 주세요");
      return;
    }
    const near = nearestWall(scene, p, 1.6 * unit);
    if (tool === "room") { if (run((s) => addRoom(s, p))) start("select"); return; }
    if (tool === "door" || tool === "window") {
      if (!near) return say("벽을 눌러 주세요");
      if (run((s) => addOpening(s, near.wall.id, near.t, tool === "door" ? "hinged_door" : "window"))) { const list = useStore.getState().scene.openings; start("select"); setPicked({ kind: "opening", id: list[list.length - 1].id }); }
      return;
    }
    const hit = near && scene.openings.find((o) => o.wall_id === near.wall.id && near.t >= o.offset - unit && near.t <= o.offset + o.width + unit);
    const inside = scene.rooms.find((r) => svg.current?.querySelector(`[data-room="${r.id}"]`)?.contains(e.target as Node));
    setPicked(hit ? { kind: "opening", id: hit.id } : near ? { kind: "wall", id: near.wall.id, t: near.t } : inside ? { kind: "room", id: inside.id } : null);
  };
  const drawing = editing && tool === "wall";
  const down = (e: React.PointerEvent) => { const p = drawing && e.button === 0 ? at(e) : null; if (p) { e.currentTarget.setPointerCapture(e.pointerId); setDraft([p, p]); } };
  const move = (e: React.PointerEvent) => { const p = draft && at(e); if (draft && p) setDraft([draft[0], p]); };
  const up = () => { if (!draft) return; const [a, c] = draft; setDraft(null); if (Math.hypot(a[0] - c[0], a[1] - c[1]) > unit) run((s) => addWall(s, a, c)); };
  const line = draft && Math.hypot(draft[0][0] - draft[1][0], draft[0][1] - draft[1][1]) > unit ? snapWall(scene, draft[0], draft[1]) : null;
  /** 키보드로도 고를 수 있게 한다 */
  const target = (label: string, p: Picked) => (choosing ? { tabIndex: 0, role: "button", "aria-label": label, onKeyDown: (e: React.KeyboardEvent) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setPicked(p); } } } : {});
  const cls = (name: string, on?: boolean) => `${name}${choosing ? " pickable" : ""}${on ? " chosen" : ""}`;

  return (
    <section className={editing ? "panel plan editing" : "panel plan"} aria-label="도면 보정">
      <div className="head"><h2>도면 보정</h2><button aria-label="도면 보정 닫기" onClick={() => setPanel("planOpen", false)}>✕</button></div>
      <div className="tabs2">
        <button aria-pressed={!editing} onClick={click(() => { setPanel("planEditing", false); start("select"); })}>현관 지정</button>
        <button aria-pressed={editing} onClick={click(() => setPanel("planEditing", true))}>구조 수정</button>
      </div>
      {!!imported?.warnings.length && (
        <div className="notice" role="alert">
          <strong>확인이 필요합니다 ({imported.warnings.length})</strong>
          <ul>{imported.warnings.map((t) => <li key={t}>{t}</li>)}</ul>
          <button onClick={dismissWarnings}>확인했습니다</button>
        </div>
      )}
      {editing && (
        <div className="tools">
          {TOOLS.map((t) => <button key={t.tool} aria-pressed={tool === t.tool} onClick={click(() => start(t.tool))}>{t.label}</button>)}
          <button className="undo" disabled={!undoCount} onClick={click(() => { undoPlan(); setPicked(null); })}>되돌리기</button>
        </div>
      )}
      <p>{editing ? TOOLS.find((t) => t.tool === tool)!.hint : doors.length ? "실제 현관인 문을 눌러 주세요. 동선은 현관에서 시작합니다." : "인식된 문이 없습니다. '구조 수정'에서 문을 추가해 주세요."}</p>
      <div className={drawing ? "sheet drawing" : "sheet"} style={{ aspectRatio: `${w} / ${h}`, maxWidth: `calc(${editing ? 46 : 52}vh * ${w / h})` }}>
        {imported && <img src={imported.image} alt="올린 평면도" draggable={false} />}
        <svg ref={svg} viewBox={`${x} ${y} ${w} ${h}`} onClick={pick} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => setDraft(null)}>
          {scene.rooms.map((r) => <polygon key={r.id} data-room={r.id} points={points(r.polygon)} className={cls(imported ? "room-fill over" : "room-fill", r === room)} {...target(`방 ${r.name}`, { kind: "room", id: r.id })} />)}
          {scene.walls.map((v, i) => <polygon key={v.id} points={points(wallSegmentPoly(v, 0, wallFrame(v).length))} className={cls("wall")} {...target(`벽 ${i + 1}`, { kind: "wall", id: v.id, t: wallFrame(v).length / 2 })} />)}
          {wall && part && <polygon points={points(wallSegmentPoly(wall, part.from, part.to))} className="chosen-mark" />}
          {scene.openings.map((o) => {
            const v = scene.walls.find((v) => v.id === o.wall_id)!, shape = points(wallSegmentPoly(v, o.offset, o.offset + o.width));
            if (editing) return <polygon key={o.id} points={shape} className={cls(o.is_entrance ? "gap way-in" : o.type === "window" ? "window" : "gap")} {...target(o.is_entrance ? "현관" : o.type === "window" ? "창" : "문", { kind: "opening", id: o.id })} />;
            const line = <polygon points={shape} className={o.type === "window" ? "window" : "gap"} />;
            if (!isDoor(o)) return <g key={o.id}>{line}</g>;
            const [cx, cy] = openingMid(scene, o), n = doors.indexOf(o) + 1, name = o.is_entrance ? "현관" : `문 ${n}`;
            return (
              <g key={o.id} className={o.is_entrance ? "door entrance" : "door"} role="button" tabIndex={0} aria-pressed={!!o.is_entrance}
                aria-label={o.is_entrance ? "현재 현관" : `문 ${n}을 현관으로 지정`}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setEntrance(o.id); } }}>
                {line}
                <circle cx={cx} cy={cy} r={(o.is_entrance ? 5 : 3.6) * unit} />
                <text x={cx} y={cy} fontSize={(o.is_entrance ? 3.6 : 3.4) * unit}>{o.is_entrance ? name : n}</text>
              </g>
            );
          })}
          {opening && <polygon points={points(wallSegmentPoly(scene.walls.find((v) => v.id === opening.wall_id)!, opening.offset, opening.offset + opening.width))} className="chosen-mark" />}
          {editing && scene.rooms.map((r) => { const [cx, cy] = middle(r.polygon); return <text key={r.id} className="name" x={cx} y={cy} fontSize={2.8 * unit} strokeWidth={0.8 * unit}>{r.name}</text>; })}
          {line && <polygon className="draft" points={points(wallSegmentPoly({ id: "draft", ...line, thickness: 0.1 }, 0, Math.hypot(line.end[0] - line.start[0], line.end[1] - line.start[1]) || 0.01))} />}
        </svg>
      </div>
      {editing && room && <RoomFix room={room} run={run} />}
      {editing && opening && <OpeningFix o={opening} run={run} />}
      {editing && wall && part && (
        <div className="fix">
          <strong>벽 {Math.round((part.to - part.from) * 100)}cm</strong>
          <button className="danger" disabled={!part.left !== !part.right} onClick={click(() => { if (picked?.kind === "wall" && run((s) => deleteWall(s, wall.id, picked.t))) setPicked(null); })}>이 벽 지우기</button>
          <small>{!part.left !== !part.right ? "바깥벽은 지울 수 없습니다. 집이 아닌 공간이면 그 방을 눌러 제외하세요." : part.left && part.right && part.left !== part.right ? "양쪽 방이 하나로 합쳐집니다." : "방 모양은 그대로이고 벽만 사라집니다."}</small>
        </div>
      )}
      <ul className="legend"><li className="entrance">현관</li><li className="other">다른 문</li><li className="glass">창</li></ul>
    </section>
  );
}
