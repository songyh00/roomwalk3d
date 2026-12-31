import { useEffect, useState } from "react";
import { useStore } from "../store/useStore";

/** 버튼에 포커스가 남아 있으면 Space 등이 다시 눌리므로 바로 푼다 */
export const click = (fn: () => void) => (e: React.MouseEvent<HTMLButtonElement>) => { e.currentTarget.blur(); fn(); };

/** cm 입력칸. Enter나 포커스 이동으로 확정하고, 위아래 화살표는 1cm씩(Shift 10cm) 바로 반영한다. */
export function CmInput({ label, value, limits, onCommit }: { label: string; value: number; limits: readonly [number, number]; onCommit: (m: number) => void }) {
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
