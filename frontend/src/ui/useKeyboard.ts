import { useEffect } from "react";
import { PRESETS, useStore, VIEWS } from "../store/useStore";

/** 누르고 있는 키. e.key가 아니라 e.code를 써서 한글 입력 상태에서도 동작한다. */
export const keys = new Set<string>();

export function useKeyboard() {
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return; // 업로드 창 뒤의 화면이 움직이지 않게
      const t = e.target as HTMLElement;
      if (t instanceof HTMLInputElement && t.type !== "range" && t.type !== "file") return;
      if (t instanceof HTMLSelectElement) return;
      if ((e.ctrlKey || e.metaKey) && e.code === "KeyZ") { e.preventDefault(); const s = useStore.getState(); if (s.undoFurniture) s.undoApply(); else s.undoPlan(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.code.startsWith("Arrow")) {
        if (t instanceof HTMLInputElement && t.type === "range") return; // 슬라이더 값 조절에 쓴다
        e.preventDefault(); // 걷는 동안 패널이 스크롤되지 않게
      }
      keys.add(e.code);
      if (e.repeat) return;
      const s = useStore.getState();
      const slot = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
      if (slot && PRESETS[Number(slot[1]) - 1]) s.pickPreset(PRESETS[Number(slot[1]) - 1]);
      else if (e.code === "KeyR") s.rotate();
      else if (e.code === "KeyF") s.flip();
      else if (e.code === "KeyX" || e.code === "Delete" || e.code === "Backspace") s.remove();
      else if (e.code === "Escape" && s.preview) s.closeProposals();
      else if (e.code === "Escape") { s.cancel(); useStore.getState().select(null); }
      else if (e.code === "KeyV") s.setView(VIEWS[(VIEWS.findIndex((v) => v.view === s.view) + 1) % VIEWS.length].view);
      else if (e.code === "KeyL") s.toggle("wideLens");
      else if (e.code === "KeyH") s.toggle("showHeatmap");
      else if (e.code === "KeyG") s.toggleGrid();
    };
    const up = (e: KeyboardEvent) => keys.delete(e.code);
    const clear = () => keys.clear();
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", clear);
    };
  }, []);
}
