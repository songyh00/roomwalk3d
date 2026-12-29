import { useEffect, useRef, useState } from "react";
import type { Metrics } from "../lib/optimizer";
import { metricsOf } from "../lib/optimizer";
import { PY } from "../lib/plan";
import { SIZE_LIMITS } from "../lib/rules";
import { cancelSolve, solve } from "../store/solve";
import { PRESETS, SAMPLES, useStore } from "../store/useStore";
import { PlanPanel } from "./PlanPanel";
import { PlanUpload } from "./PlanUpload";

const HEIGHTS = [{ label: "여성", h: 1.62 }, { label: "남성", h: 1.74 }];
/** 버튼에 포커스가 남아 있으면 Space 등이 다시 눌리므로 바로 푼다 */
const click = (fn: () => void) => (e: React.MouseEvent<HTMLButtonElement>) => { e.currentTarget.blur(); fn(); };

function Stats() {
  const a = useStore((s) => s.analysis), scene = useStore((s) => s.scene), area = useStore((s) => s.scene.scale.area_m2), ms = useStore((s) => s.analysisMs);
  if (!a) return <section className="panel stats">분석 중…</section>;
  const blocked = a.conflicts.filter((c) => c.level === "blocked").length, m = metricsOf(scene, a);
  return (
    <section className="panel stats" aria-live="polite">
      <div className="big"><strong>{(a.passable_area_m2 / PY).toFixed(1)}평</strong><span>{Math.round(a.passable_ratio * 100)}%</span></div>
      <p>전용 {(area / PY).toFixed(1)}평 중 걸어 다닐 수 있는 면적</p>
      <div className="bar"><i style={{ width: `${Math.min(100, a.passable_ratio * 100)}%` }} /></div>
      <dl><dt>가장 좁은 통로</dt><dd>{!scene.furniture.some((f) => !f.fixed) ? "가구 없음" : m.minWidth >= 1.2 ? "120cm 이상" : m.minWidth ? pct(m.minWidth) : "막힘"}</dd><dt>빈 공간 지름{scene.rooms.length > 2 ? " (방 평균)" : ""}</dt><dd>{m.openDiameter.toFixed(1)}m</dd></dl>
      <h2 className={blocked ? "bad" : a.conflicts.length ? "warn" : "good"}>
        {blocked ? `불가 ${blocked}건` : a.conflicts.length ? `주의 ${a.conflicts.length}건` : "간섭 없음"}
      </h2>
      <ul>{a.conflicts.map((c, i) => <li key={i} className={c.level}>{c.message}</li>)}</ul>
      <small>분석 {ms.toFixed(0)}ms</small>
    </section>
  );
}

/** cm 입력칸. Enter나 포커스 이동으로 확정하고, 위아래 화살표는 1cm씩(Shift 10cm) 바로 반영한다. */
function CmInput({ label, value, limits, onCommit }: { label: string; value: number; limits: readonly [number, number]; onCommit: (m: number) => void }) {
  const cm = Math.round(value * 100), [text, setText] = useState(String(cm)), [min, max] = limits.map((v) => Math.round(v * 100));
  useEffect(() => setText(String(cm)), [cm]);
  const commit = (raw: number) => {
    if (!Number.isFinite(raw) || raw <= 0) return setText(String(cm));
    const v = Math.min(max, Math.max(min, Math.round(raw)));
    if (v !== Math.round(raw)) useStore.getState().say(`${label}는 ${min}~${max}cm까지 입력할 수 있습니다`);
    setText(String(v));
    if (v !== cm) onCommit(v / 100);
  };
  return (
    <label className="cm">
      <span>{label}</span>
      <button aria-label={`${label} 5cm 줄이기`} onClick={click(() => commit(cm - 5))}>−</button>
      <input inputMode="numeric" value={text} onChange={(e) => setText(e.target.value)} onFocus={(e) => e.target.select()} onBlur={() => commit(Number(text))}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); commit((Number(text) || cm) + (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 10 : 1)); }
        }} />
      <button aria-label={`${label} 5cm 늘리기`} onClick={click(() => commit(cm + 5))}>+</button>
      <i>cm</i>
    </label>
  );
}

function FurnitureEditor() {
  const f = useStore((s) => s.carried?.item ?? s.scene.furniture.find((f) => f.id === s.selectedId));
  const rooms = useStore((s) => s.scene.rooms), preview = useStore((s) => s.preview);
  const { resize, rotate, flip, remove, assignRoom, toggleLock } = useStore.getState();
  if (!f || preview) return null;
  const p = PRESETS.find((p) => p.type === f.type);
  return (
    <section className="panel editor">
      <h2>{f.label}</h2>
      {f.fixed || !p ? <p>기존 옵션이라 옮길 수 없습니다.</p> : (
        <>
          {rooms.length > 1 && (
            <label className="room"><span>방</span>
              <select value={f.room_id} onChange={(e) => { assignRoom(f.id, e.target.value); e.target.blur(); }}>
                {rooms.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </label>
          )}
          {([["w", "가로"], ["d", "깊이"], ["h", "높이"]] as const).map(([k, label]) => (
            <CmInput key={`${f.id}-${k}`} label={label} value={f.size[k]} limits={SIZE_LIMITS[k]} onCommit={(m) => resize(f.id, { [k]: m })} />
          ))}
          <button className="link" onClick={click(() => resize(f.id, p.size))}>기본 치수로 되돌리기</button>
          <div className="row">
            <button onClick={click(rotate)}>회전 <kbd>R</kbd></button>
            <button onClick={click(flip)}>반전 <kbd>F</kbd></button>
            <button onClick={click(remove)}>삭제 <kbd>X</kbd></button>
          </div>
          <label className="check"><input type="checkbox" checked={f.locked} onChange={(e) => { toggleLock(f.id); e.target.blur(); }} /> 자동 배치에서 이 자리에 고정</label>
        </>
      )}
    </section>
  );
}

const pct = (m: number) => `${Math.round(m * 100)}cm`;
function Solver() {
  const { solving, outcome, preview, analysis, undoFurniture } = useStore();
  const { showProposal, applyProposal, closeProposals, undoApply } = useStore.getState();
  const blocked = analysis?.conflicts.some((c) => c.level === "blocked");
  if (solving) return (
    <section className="panel solver"><h2>{solving === "repair" ? "적게 옮기는 방법을 찾는 중…" : "배치를 비교하는 중…"}</h2><div className="bar busy"><i /></div>
      <button onClick={click(cancelSolve)}>취소</button></section>
  );
  if (preview && outcome) {
    const b = outcome.before, rows = [
      ["불가", (m: Metrics) => `${m.blocked}건`], ["주의", (m: Metrics) => `${m.warnings}건`],
      ["가장 좁은 통로", (m: Metrics) => (m.minWidth ? pct(m.minWidth) : "막힘")], ["빈 공간 지름", (m: Metrics) => `${m.openDiameter.toFixed(1)}m`],
      ["이동 가능", (m: Metrics) => `${(m.passable / PY).toFixed(1)}평`],
    ] as const;
    const now = outcome.proposals[Math.max(0, preview.index)];
    return (
      <section className="panel solver">
        <h2>{outcome.mode === "repair" ? `${now.moves.length}개만 옮기면 됩니다` : "추천 배치"}</h2>
        <div className="seg tabs">
          <button aria-pressed={preview.index < 0} onClick={click(() => showProposal(-1))}>배치 전</button>
          {outcome.proposals.map((_, i) => <button key={i} aria-pressed={preview.index === i} onClick={click(() => showProposal(i))}>{i + 1}안</button>)}
        </div>
        <table><thead><tr><th /><th>전</th><th>{Math.max(0, preview.index) + 1}안</th></tr></thead>
          <tbody>{rows.map(([label, f]) => <tr key={label}><th>{label}</th><td>{f(b)}</td><td>{f(now.metrics)}</td></tr>)}</tbody></table>
        <ul>{now.moves.map((m) => <li key={m.id}>{m.label}: {m.distance > 0.005 ? pct(m.distance) + " 이동" : ""}{m.distance > 0.005 && m.rotated ? ", " : ""}{m.rotated ? "회전" : ""}</li>)}</ul>
        {outcome.mode === "repair" && outcome.minimal && <p>벽면 후보 {outcome.stats.candidates}곳에서 더 적게 옮기는 방법은 없었습니다.</p>}
        <div className="row"><button className="primary" onClick={click(applyProposal)}>적용</button><button onClick={click(closeProposals)}>닫기 <kbd>Esc</kbd></button></div>
        <small>{(outcome.stats.ms / 1000).toFixed(1)}초, 배치 {outcome.stats.evaluations.toLocaleString()}개 비교</small>
      </section>
    );
  }
  return (
    <section className="panel solver">
      <div className="stack">
        <button className={blocked ? "primary" : ""} onClick={click(() => solve("repair"))}>최소 이동으로 고치기</button>
        <button onClick={click(() => solve("auto"))}>전체 자동 배치</button>
        {undoFurniture && <button onClick={click(undoApply)}>적용 전으로 되돌리기 <kbd>Ctrl+Z</kbd></button>}
      </div>
      {outcome && <div className="reasons">{outcome.reasons.map((r) => <p key={r}>{r}</p>)}</div>}
    </section>
  );
}

function Toolbar() {
  const { view, wideLens, showHeatmap, scene, planOpen } = useStore();
  const { setView, toggle, toggleGrid, setHeight, loadScene, loadSample, say, cancel, setPanel } = useStore.getState();
  const file = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const cm = Math.round(scene.avatar.height * 100);
  useEffect(() => setText(String(cm)), [cm]);
  const commit = () => { const n = Number(text); if (n >= 120 && n <= 220) setHeight(n / 100); else setText(String(cm)); };
  const save = () => {
    cancel(); // 들고 있던 가구가 빠진 채 저장되지 않게
    const url = URL.createObjectURL(new Blob([JSON.stringify(useStore.getState().scene, null, 2)], { type: "application/json" }));
    Object.assign(document.createElement("a"), { href: url, download: "scene.json" }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const open = async (f?: File) => {
    if (!f) return;
    try { loadScene(JSON.parse(await f.text())); } catch { say("JSON 형식이 아닙니다"); }
  };
  return (
    <header className="toolbar">
      <h1>RoomWalk 3D <span>{scene.name}</span></h1>
      <div className="seg">
        <button aria-pressed={view === "orbit"} onClick={click(() => setView("orbit"))}>조감도</button>
        <button aria-pressed={view === "first"} onClick={click(() => setView("first"))}>1인칭</button>
      </div>
      {view === "first" && (
        <div className="seg">
          <button aria-pressed={!wideLens} onClick={click(() => wideLens && toggle("wideLens"))}>사람 시야 65°</button>
          <button aria-pressed={wideLens} onClick={click(() => !wideLens && toggle("wideLens"))}>매물 광각 95°</button>
        </div>
      )}
      <div className="seg">
        {HEIGHTS.map((p) => <button key={p.h} aria-pressed={cm === Math.round(p.h * 100)} onClick={click(() => setHeight(p.h))}>{p.label} {p.h * 100}</button>)}
        <label className="height">내 키 <input inputMode="numeric" value={text} onChange={(e) => setText(e.target.value)} onBlur={commit}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} /> cm</label>
      </div>
      <button aria-pressed={showHeatmap} onClick={click(() => toggle("showHeatmap"))}>히트맵</button>
      <button onClick={click(toggleGrid)}>격자 {Math.round(scene.settings.grid_snap * 100)}cm</button>
      <span className="spacer" />
      <button className="primary" onClick={click(() => setPanel("uploadOpen", true))}>도면 업로드</button>
      <button aria-pressed={planOpen} onClick={click(() => setPanel("planOpen", !planOpen))}>2D 보정</button>
      <button onClick={click(() => file.current?.click())}>열기</button>
      <button onClick={click(save)}>저장</button>
      {SAMPLES.map((x, i) => <button key={x.label} onClick={click(() => loadSample(i))}>{x.label}</button>)}
      <input ref={file} type="file" accept=".json,application/json" hidden onChange={(e) => { void open(e.target.files?.[0]); e.target.value = ""; }} />
    </header>
  );
}

function Hotbar() {
  const carried = useStore((s) => s.carried), view = useStore((s) => s.view);
  return (
    <footer>
      <p className="hint">
        {carried ? "클릭해서 놓기 · R 회전 · F 좌우 반전 · Esc 취소"
          : view === "first" ? "화면을 클릭한 뒤 마우스로 둘러보기 · WASD 이동 · 클릭으로 가구 집기 · V 조감도"
          : "가구를 드래그해 옮기기 · 빈 곳을 드래그해 회전 · WASD 이동 · V 1인칭"}
      </p>
      <div className="hotbar">
        {PRESETS.map((p, i) => (
          <button key={p.type} aria-pressed={!!carried && !carried.original && carried.item.type === p.type} onClick={click(() => useStore.getState().pickPreset(p))}>
            <kbd>{i + 1}</kbd>
            <svg viewBox="-1.05 -1.05 2.1 2.1" aria-hidden><rect x={-p.size.w / 2} y={-p.size.d / 2} width={p.size.w} height={p.size.d} rx={0.05} /></svg>
            <b>{p.label}</b>
            <small>{Math.round(p.size.w * 100)}×{Math.round(p.size.d * 100)}</small>
          </button>
        ))}
      </div>
    </footer>
  );
}

function Toast() {
  const toast = useStore((s) => s.toast), [show, setShow] = useState(false);
  useEffect(() => {
    if (!toast) return;
    setShow(true);
    const t = setTimeout(() => setShow(false), 2600);
    return () => clearTimeout(t);
  }, [toast]);
  return show && toast ? <div className="toast" role="alert">{toast.text}</div> : null;
}

export function Hud() {
  const view = useStore((s) => s.view), planOpen = useStore((s) => s.planOpen);
  return (
    <div className={planOpen ? "hud with-plan" : "hud"}>
      <Toolbar />
      <div className="work">
        <aside><Stats /><Solver /><FurnitureEditor /></aside>
        {planOpen && <PlanPanel />}
        <Hotbar />
      </div>
      {view === "first" && <div className="crosshair" />}
      <Toast />
      <PlanUpload />
    </div>
  );
}
