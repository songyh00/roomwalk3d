import { analyze } from "../lib/analysis";
import type { Scene } from "../lib/types";

const ctx = self as unknown as { onmessage: (e: MessageEvent<Scene>) => void; postMessage: (m: unknown, t: Transferable[]) => void };
ctx.onmessage = (e) => {
  const t0 = performance.now();
  const analysis = analyze(e.data);
  ctx.postMessage({ analysis, ms: performance.now() - t0 }, [analysis.grid.cells.buffer as ArrayBuffer]);
};
