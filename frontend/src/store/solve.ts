import type { Mode, Outcome } from "../lib/optimizer";
import OptimizerWorker from "../workers/optimizer.worker?worker";
import { useStore } from "./useStore";

let stop: (() => void) | null = null;

/** 최적화를 별도 Worker에서 돌린다. 히트맵 Worker와 분리해 화면 갱신을 막지 않는다. */
export function solve(mode: Mode) {
  stop?.();
  const s = useStore.getState();
  s.cancel(); // 들고 있던 가구를 제자리에 두고 시작
  if (useStore.getState().preview) s.closeProposals();
  const scene = useStore.getState().scene, worker = new OptimizerWorker();
  // 계산 중에 배치가 바뀌면 결과가 낡으므로 버린다
  const unwatch = useStore.subscribe((n) => { if (n.scene !== scene || n.carried) stop?.(); });
  stop = () => { unwatch(); worker.terminate(); stop = null; useStore.getState().setSolving(null); };
  worker.onmessage = (e: MessageEvent<Outcome>) => { stop?.(); useStore.getState().setOutcome(e.data); };
  worker.onerror = (e) => { stop?.(); useStore.getState().say(`최적화 오류: ${e.message}`); };
  useStore.setState({ outcome: null });
  s.setSolving(mode);
  worker.postMessage({ scene, mode, options: { seed: Math.floor(Math.random() * 1e9) + 1 } });
}
export const cancelSolve = () => stop?.();
