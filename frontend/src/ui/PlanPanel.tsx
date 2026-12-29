import { useRef } from "react";
import { bounds, wallSegmentPoly, wallFrame } from "../lib/geometry";
import { isDoor, nearestDoor, openingMid } from "../lib/plan";
import type { Vec2 } from "../lib/types";
import { useStore } from "../store/useStore";

const points = (p: Vec2[]) => p.map((v) => v.join()).join(" ");

/** 2D 보정: 원본 그림 위에 인식 결과를 겹쳐 보여 주고, 문을 눌러 현관을 정한다. 샘플처럼 그림이 없으면 도면만 그린다. */
export function PlanPanel() {
  const scene = useStore((s) => s.scene), imported = useStore((s) => s.imported);
  const { setEntrance, dismissWarnings, setPanel, say } = useStore.getState();
  const svg = useRef<SVGSVGElement>(null);
  const k = scene.scale.m_per_px, b = bounds(scene), pad = 0.6;
  // viewBox의 단위는 m. 그림이 있으면 그림 전체, 없으면 방 전체를 담는다
  const [x, y, w, h] = imported && k
    ? [-imported.report.origin_px[0] * k, -imported.report.origin_px[1] * k, imported.report.image_size[0] * k, imported.report.image_size[1] * k]
    : [b.minX - pad, b.minY - pad, b.maxX - b.minX + 2 * pad, b.maxY - b.minY + 2 * pad];
  const unit = Math.max(w, h) / 100; // 도면 크기와 상관없이 같은 크기로 보이는 글자와 표시
  const doors = scene.openings.filter(isDoor);

  const pick = (e: React.MouseEvent) => {
    const m = svg.current?.getScreenCTM();
    if (!m) return;
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
    const door = nearestDoor(scene, [p.x, p.y], Math.max(0.6, 5 * unit));
    if (door) setEntrance(door.id); else say("문 표시를 눌러 주세요");
  };

  return (
    <section className="panel plan" aria-label="2D 보정">
      <div className="head"><h2>2D 보정</h2><button aria-label="2D 보정 닫기" onClick={() => setPanel("planOpen", false)}>✕</button></div>
      {!!imported?.warnings.length && (
        <div className="notice" role="alert">
          <strong>확인이 필요합니다 ({imported.warnings.length})</strong>
          <ul>{imported.warnings.map((t) => <li key={t}>{t}</li>)}</ul>
          <button onClick={dismissWarnings}>확인했습니다</button>
        </div>
      )}
      <p>{doors.length ? "실제 현관인 문을 눌러 주세요. 동선은 현관에서 시작합니다." : "인식된 문이 없어 현관을 바꿀 수 없습니다."}</p>
      <div className="sheet" style={{ aspectRatio: `${w} / ${h}`, maxWidth: `calc(52vh * ${w / h})` }}>
        {imported && <img src={imported.image} alt="올린 평면도" draggable={false} />}
        <svg ref={svg} viewBox={`${x} ${y} ${w} ${h}`} onClick={pick}>
          {scene.rooms.map((r) => <polygon key={r.id} points={points(r.polygon)} className={imported ? "room-fill over" : "room-fill"} />)}
          {scene.walls.map((v) => <polygon key={v.id} points={points(wallSegmentPoly(v, 0, wallFrame(v).length))} className="wall" />)}
          {scene.openings.map((o) => {
            const v = scene.walls.find((v) => v.id === o.wall_id)!;
            const line = <polygon points={points(wallSegmentPoly(v, o.offset, o.offset + o.width))} className={o.type === "window" ? "window" : "gap"} />;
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
        </svg>
      </div>
      <ul className="legend"><li className="entrance">현관</li><li className="other">다른 문</li><li className="glass">창</li></ul>
    </section>
  );
}
