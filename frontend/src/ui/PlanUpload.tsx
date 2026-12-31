import { useEffect, useRef, useState } from "react";
import example from "@shared/samples/plan_example.json";
import exampleImage from "@shared/samples/plan_example.webp";
import { getHealth, parsePlan, PY, type Health, type PlanResult, type Scale } from "../lib/plan";
import { useStore } from "../store/useStore";

const TYPES = ["image/png", "image/jpeg", "image/webp", "image/bmp"], MAX_MB = 20;
const HEALTH: Record<Health, [string, string]> = {
  checking: ["", "분석 서버 확인 중…"], cuda: ["good", "분석 서버 연결됨 (GPU)"], cpu: ["good", "분석 서버 연결됨 (CPU, 조금 느립니다)"],
  no_model: ["warn", "서버는 켜졌지만 인식 모델이 없습니다"], offline: ["bad", "분석 서버에 연결할 수 없습니다"],
};
/** 빈칸은 undefined, 잘못된 값은 NaN */
const number = (t: string) => (t.trim() ? Number(t.trim().replace(",", ".")) : undefined);

export function PlanUpload() {
  const open = useStore((s) => s.uploadOpen), hasFurniture = useStore((s) => s.scene.furniture.length > 0);
  const dialog = useRef<HTMLDialogElement>(null), input = useRef<HTMLInputElement>(null), job = useRef<AbortController | null>(null);
  const [file, setFile] = useState<File | null>(null), [thumb, setThumb] = useState<string | null>(null), [over, setOver] = useState(false);
  const [mode, setMode] = useState<"area" | "size">("area"), [unit, setUnit] = useState<"㎡" | "평">("㎡");
  const [area, setArea] = useState(""), [w, setW] = useState(""), [h, setH] = useState("");
  const [health, setHealth] = useState<Health>("checking"), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);

  const close = () => { job.current?.abort(); useStore.getState().setPanel("uploadOpen", false); };
  const choose = (f?: File | null) => {
    if (!f || job.current) return;
    if (!TYPES.includes(f.type)) return setError("PNG, JPG, WEBP, BMP 그림만 올릴 수 있습니다");
    if (f.size > MAX_MB * 1024 * 1024) return setError(`파일이 너무 큽니다(${MAX_MB}MB까지)`);
    setError(null);
    setFile(f);
  };

  useEffect(() => { if (open) dialog.current?.showModal(); else { dialog.current?.close(); setError(null); setOver(false); } }, [open]);
  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setThumb(url);
    return () => { setThumb(null); URL.revokeObjectURL(url); };
  }, [file]);
  // 창이 열려 있는 동안 5초마다 확인해, 서버를 켜면 바로 쓸 수 있게 한다
  useEffect(() => {
    if (!open) return;
    const stop = new AbortController();
    let timer = 0;
    const poll = async () => {
      const now = await getHealth(stop.signal);
      if (stop.signal.aborted) return;
      setHealth(now);
      timer = window.setTimeout(poll, 5000);
    };
    setHealth("checking");
    void poll();
    return () => { stop.abort(); clearTimeout(timer); };
  }, [open]);
  // 화면 어디에 놓아도 받는다. 막지 않으면 브라우저가 그림 파일로 이동해 작업이 사라진다
  const chooseRef = useRef(choose);
  chooseRef.current = choose;
  useEffect(() => {
    const files = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
    const drag = (e: DragEvent) => { if (files(e)) { e.preventDefault(); setOver(true); } };
    const leave = (e: DragEvent) => { if (!e.relatedTarget) setOver(false); };
    const drop = (e: DragEvent) => {
      if (!files(e)) return;
      e.preventDefault();
      setOver(false);
      useStore.getState().setPanel("uploadOpen", true);
      chooseRef.current(e.dataTransfer?.files[0]);
    };
    window.addEventListener("dragover", drag); window.addEventListener("dragleave", leave); window.addEventListener("drop", drop);
    return () => { window.removeEventListener("dragover", drag); window.removeEventListener("dragleave", leave); window.removeEventListener("drop", drop); };
  }, []);

  /** 미리 인식해 둔 도면. 서버가 없는 웹 데모에서도 인식 결과와 도면 보정을 볼 수 있다 */
  const openExample = () => {
    if (useStore.getState().loadPlan(structuredClone(example) as unknown as PlanResult, exampleImage)) useStore.getState().setPanel("uploadOpen", false);
  };

  /** 입력이 잘못됐으면 안내 문장 */
  const readScale = (): Scale | string => {
    if (mode === "area") {
      const v = number(area);
      if (v === undefined) return { kind: "none" };
      const m2 = unit === "평" ? v * PY : v;
      return m2 >= 3 && m2 <= 1000 ? { kind: "area", m2 } : "전용면적은 3~1000㎡(약 1~300평) 사이로 입력해 주세요";
    }
    const a = number(w), b = number(h);
    if (a === undefined && b === undefined) return { kind: "none" };
    return [a, b].every((v) => v === undefined || (v >= 1 && v <= 50)) ? { kind: "size", w: a, h: b } : "가로와 세로는 1~50m 사이로 입력해 주세요";
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file || job.current) return;
    const scale = readScale();
    if (typeof scale === "string") return setError(scale);
    const mine = (job.current = new AbortController());
    setBusy(true);
    setError(null);
    try {
      const result = await parsePlan(file, scale, mine.signal);
      if (mine.signal.aborted) return;
      const image = URL.createObjectURL(file); // 저장소가 다음 도면을 열 때 해제한다
      if (useStore.getState().loadPlan(result, image)) { setFile(null); useStore.getState().setPanel("uploadOpen", false); }
      else { URL.revokeObjectURL(image); setError("인식 결과가 올바르지 않아 열 수 없습니다"); }
    } catch (e) {
      if (!mine.signal.aborted) setError((e as Error).message);
    } finally {
      job.current = null;
      setBusy(false);
    }
  };

  const field = (label: string, value: string, set: (v: string) => void, suffix: React.ReactNode) => (
    <label className="field"><span>{label}</span><input inputMode="decimal" value={value} disabled={busy} onChange={(e) => set(e.target.value)} />{suffix}</label>
  );
  const [tone, status] = HEALTH[health];
  return (
    <dialog ref={dialog} className="upload" aria-labelledby="upload-title" onCancel={(e) => { e.preventDefault(); close(); }} onClose={() => { if (useStore.getState().uploadOpen) close(); }}>
      <form onSubmit={submit} noValidate>
        <div className="head"><h2 id="upload-title">도면 업로드</h2><button type="button" aria-label="닫기" onClick={close}>✕</button></div>
        <p className={`server ${tone}`} role="status">{status}</p>
        {health === "offline" && (
          <div className="example">
            <p>내 도면을 인식하려면 분석 서버를 실행해야 합니다. 미리 인식해 둔 예시는 바로 볼 수 있습니다.</p>
            <button type="button" className="primary" onClick={openExample}>예시 도면 열기</button>
            <small>예시 도면: CubiCasa5K (CC BY-NC 4.0)</small>
          </div>
        )}
        <button type="button" className={over ? "drop over" : "drop"} disabled={busy} onClick={() => input.current?.click()}>
          {thumb ? <><img src={thumb} alt="" /><span>{file?.name}</span><small>눌러서 다른 그림 고르기</small></>
            : <><b>평면도 그림을 끌어다 놓거나 눌러서 고르세요</b><small>PNG, JPG, WEBP, BMP · {MAX_MB}MB까지 · 한 층만 있는 도면</small></>}
        </button>
        <input ref={input} type="file" accept={TYPES.join()} hidden onChange={(e) => { choose(e.target.files?.[0]); e.target.value = ""; }} />
        <fieldset disabled={busy}>
          <legend>실제 크기</legend>
          <div className="seg">
            <button type="button" aria-pressed={mode === "area"} onClick={() => setMode("area")}>전용면적</button>
            <button type="button" aria-pressed={mode === "size"} onClick={() => setMode("size")}>실측 가로·세로</button>
          </div>
          {mode === "area" ? (
            <>
              {field("전용면적", area, setArea, <span className="seg">{(["㎡", "평"] as const).map((u) => <button type="button" key={u} aria-pressed={unit === u} onClick={() => setUnit(u)}>{u}</button>)}</span>)}
              <small>공급면적이 아닌 전용면적입니다. 비워 두면 문 폭을 80cm로 보고 크기를 추정합니다.</small>
            </>
          ) : (
            <>
              <div className="pair">{field("가로", w, setW, <i>m</i>)}{field("세로", h, setH, <i>m</i>)}</div>
              <small>그림에 보이는 방향 기준, 바깥벽을 뺀 집 안쪽 전체 치수입니다. 하나만 입력해도 됩니다.</small>
            </>
          )}
        </fieldset>
        {error && <p className="bad" role="alert">{error}</p>}
        {busy && <div role="status"><p>벽과 문을 찾는 중…</p><div className="bar busy"><i /></div></div>}
        {hasFurniture && !busy && <small>새 도면을 열면 지금 배치한 가구는 사라집니다. 필요하면 먼저 저장하세요.</small>}
        <div className="row">
          <button type="submit" className="primary" disabled={!file || busy || health === "offline"}>{busy ? "분석 중…" : "3D로 만들기"}</button>
          <button type="button" onClick={close}>취소</button>
        </div>
      </form>
    </dialog>
  );
}
