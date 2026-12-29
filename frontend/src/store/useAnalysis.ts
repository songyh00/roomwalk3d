import { useEffect } from "react";
import type { Analysis, Scene } from "../lib/types";
import AnalysisWorker from "../workers/analysis.worker?worker";
import { liveScene, useStore } from "./useStore";

/** Scene이 바뀔 때마다 Worker에 분석을 맡긴다. 계산 중에 쌓인 변경은 마지막 것만 보낸다. */
export function useAnalysis() {
  useEffect(() => {
    const worker = new AnalysisWorker();
    let busy = false, pending: Scene | null = null;
    const send = (scene: Scene) => {
      if (busy) { pending = scene; return; }
      busy = true;
      worker.postMessage(scene);
    };
    worker.onmessage = (e: MessageEvent<{ analysis: Analysis; ms: number }>) => {
      busy = false;
      useStore.getState().setAnalysis(e.data.analysis, e.data.ms);
      if (pending) { const next = pending; pending = null; send(next); }
    };
    worker.onerror = (e) => { busy = false; useStore.getState().say(`분석 오류: ${e.message}`); };
    send(liveScene(useStore.getState()));
    const stop = useStore.subscribe((s, prev) => {
      if (s.scene !== prev.scene || s.carried !== prev.carried) send(liveScene(s));
    });
    return () => { stop(); worker.terminate(); };
  }, []);
}
