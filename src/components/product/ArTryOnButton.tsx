"use client";

import { createPortal } from "react-dom";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { fitGarment, smooth, type ArSlot, type Placement, type Pt } from "@/features/virtual-try-on/ar-fit";
import { ArRenderer, buildGarmentModel, fitTop, PoseSmoother, type FitState, type GarmentModel, type P3 } from "@/features/virtual-try-on/ar-render";
import { SizeMeter, sizeFitFactor } from "@/features/virtual-try-on/ar-size";
import { reportClientError } from "@/lib/client-error";

/**
 * Бесплатная живая AR-примерка: Google MediaPipe находит плечи/бёдра прямо в браузере покупателя,
 * поверх видео рисуется вещь без фона. Ни сервера, ни оплаты за секунды — всё на телефоне.
 */

const MP = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10";
const POSE_FULL = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task";
const POSE_LITE = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";

interface PoseLandmarker {
  detectForVideo(video: HTMLVideoElement, ts: number): { landmarks: Pt[][]; worldLandmarks?: P3[][] };
}
interface VisionModule {
  FilesetResolver: { forVisionTasks(path: string): Promise<unknown> };
  PoseLandmarker: { createFromOptions(fs: unknown, o: Record<string, unknown>): Promise<PoseLandmarker> };
}

let landmarkerPromise: Promise<PoseLandmarker> | null = null;
function loadLandmarker(): Promise<PoseLandmarker> {
  landmarkerPromise ??= (async () => {
    const v = (await import(/* webpackIgnore: true */ `${MP}/vision_bundle.mjs`)) as VisionModule;
    const fs = await v.FilesetResolver.forVisionTasks(`${MP}/wasm`);
    // Точная модель на видеокарте; без GPU — облегчённая на процессоре
    const opts = (model: string, delegate: "GPU" | "CPU") => ({
      baseOptions: { modelAssetPath: model, delegate },
      runningMode: "VIDEO",
      numPoses: 1,
      minPoseDetectionConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
    try {
      return await v.PoseLandmarker.createFromOptions(fs, opts(POSE_FULL, "GPU"));
    } catch {
      return await v.PoseLandmarker.createFromOptions(fs, opts(POSE_LITE, "CPU"));
    }
  })().catch((e) => { landmarkerPromise = null; throw e; });
  return landmarkerPromise;
}

/** Готовая чистая вырезка вещи (нейросеть BiRefNet, сделана заранее) — public/ar/<slug>.png. */
async function loadPrepared(slug: string): Promise<HTMLImageElement | null> {
  const img = new Image();
  img.src = `/ar/${encodeURIComponent(slug)}.png`;
  try { await img.decode(); return img; } catch { return null; }
}

/** Картинка вещи: заранее вырезанная, готовая вырезка с сервера или вырезаем однотонный фон сами. */
async function loadGarment(slug: string, fallbackUrl: string): Promise<{ img: CanvasImageSource; aspect: number; w: number; h: number }> {
  const prepared = await loadPrepared(slug);
  if (prepared) return { img: prepared, aspect: prepared.naturalHeight / prepared.naturalWidth, w: prepared.naturalWidth, h: prepared.naturalHeight };
  let url = fallbackUrl;
  let cutout = false;
  try {
    const r = await fetch("/api/v1/try-on/ar-asset", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ slug }) });
    if (r.ok) {
      const j = (await r.json()) as { url?: string | null; cutout?: boolean };
      if (j.url) { url = j.url; cutout = Boolean(j.cutout); }
    }
  } catch { /* остаёмся на исходном фото */ }

  const img = new Image();
  img.crossOrigin = "anonymous";
  img.src = url;
  await img.decode();
  if (cutout) return { img, aspect: img.naturalHeight / img.naturalWidth, w: img.naturalWidth, h: img.naturalHeight };

  // Запасной путь: заливка от краёв по цвету углов → прозрачность, затем обрезка по содержимому
  const k = Math.min(1, 800 / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * k), h = Math.round(img.naturalHeight * k);
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0, w, h);
  const im = ctx.getImageData(0, 0, w, h);
  const d = im.data;
  const corner = [0, w - 1, (h - 1) * w, h * w - 1].map((i) => [d[i * 4]!, d[i * 4 + 1]!, d[i * 4 + 2]!]);
  const ref = [0, 1, 2].map((ch) => corner.reduce((s, p) => s + p[ch]!, 0) / 4);
  const near = (i: number) => Math.abs(d[i * 4]! - ref[0]!) + Math.abs(d[i * 4 + 1]! - ref[1]!) + Math.abs(d[i * 4 + 2]! - ref[2]!) < 70;
  const bg = new Uint8Array(w * h);
  const st: number[] = [];
  for (let x = 0; x < w; x++) st.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) st.push(y * w, y * w + w - 1);
  while (st.length) {
    const i = st.pop()!;
    if (bg[i] || !near(i)) continue;
    bg[i] = 1;
    const x = i % w;
    if (x > 0) st.push(i - 1);
    if (x < w - 1) st.push(i + 1);
    if (i >= w) st.push(i - w);
    if (i < w * h - w) st.push(i + w);
  }
  let x0 = w, y0 = h, x1 = 0, y1 = 0, kept = 0;
  for (let i = 0; i < w * h; i++) {
    if (bg[i]) { d[i * 4 + 3] = 0; continue; }
    kept++;
    const x = i % w, y = (i / w) | 0;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (kept < w * h * 0.04 || kept > w * h * 0.97) return { img, aspect: img.naturalHeight / img.naturalWidth, w: img.naturalWidth, h: img.naturalHeight };
  ctx.putImageData(im, 0, 0);
  const out = document.createElement("canvas");
  out.width = x1 - x0 + 1; out.height = y1 - y0 + 1;
  out.getContext("2d")!.drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return { img: out, aspect: out.height / out.width, w: out.width, h: out.height };
}

type Phase = "closed" | "intro" | "loading" | "live" | "error";
type ErrKey = "camera" | "unsupported" | "generic";

interface Props {
  productName: string;
  productSlug: string;
  imageUrl: string;
  slot: ArSlot;
  /** Открыть реалистичную AI-примерку по фото */
  onAiPhoto?: () => void;
  /** Размеры товара (по порядку) и выбранный на странице — выбор в примерке меняет посадку и сам размер на странице */
  sizes?: string[];
  size?: string | null;
  onSize?: (s: string) => void;
}

export function ArTryOnButton({ productName, productSlug, imageUrl, slot, onAiPhoto, sizes = [], size = null, onSize }: Props) {
  const t = useTranslations("product");
  const [phase, setPhase] = useState<Phase>("closed");
  const [err, setErr] = useState<ErrKey>("generic");
  const [step, setStep] = useState<"camera" | "model" | "garment">("camera");
  const [hint, setHint] = useState(false);
  const [shot, setShot] = useState<string | null>(null);
  const [rec, setRec] = useState<string | null>(null);
  // Выбранный размер и рекомендация читаются в цикле кадров — через ref, без перезапуска камеры
  const sizeK = useRef(1);
  useEffect(() => { sizeK.current = sizeFitFactor(sizes, size, rec); }, [sizes, size, rec]);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef(0);
  const runRef = useRef(0);
  const rendererRef = useRef<ArRenderer | null>(null);

  const stop = useCallback(() => {
    runRef.current++;
    cancelAnimationFrame(rafRef.current);
    rendererRef.current?.dispose();
    rendererRef.current = null;
    streamRef.current?.getTracks().forEach((tr) => tr.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  const close = useCallback(() => {
    stop();
    setPhase("closed");
    setShot((u) => { if (u) URL.revokeObjectURL(u); return null; });
  }, [stop]);

  const start = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia) { setErr("unsupported"); setPhase("error"); return; }
    const run = ++runRef.current;
    setPhase("loading");
    setHint(false);
    setRec(null);
    try {
      setStep("camera");
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      if (run !== runRef.current) { stream.getTracks().forEach((tr) => tr.stop()); return; }
      streamRef.current = stream;
      const video = videoRef.current!;
      video.srcObject = stream;
      await video.play().catch(() => {});
      if (!video.videoWidth) await new Promise<void>((r) => video.addEventListener("loadedmetadata", () => r(), { once: true }));

      setStep("model");
      const garmentJob = loadGarment(productSlug, imageUrl);
      const landmarker = await loadLandmarker();
      setStep("garment");
      const garment = await garmentJob;
      if (run !== runRef.current) return;

      const canvas = canvasRef.current!;
      const ctx = canvas.getContext("2d")!;
      let place: Placement | null = null;
      let lostSince = performance.now();
      let lastTs = 0;

      // Верх/платья — новая посадка сеткой в WebGL; низ или без WebGL — прежняя картинка целиком
      let renderer: ArRenderer | null = null;
      let model: GarmentModel | null = null;
      if (slot === "top" || slot === "outer" || slot === "dress") {
        try {
          renderer = new ArRenderer();
          model = buildGarmentModel(garment.img, garment.w, garment.h);
          renderer.setGarment(model);
          rendererRef.current = renderer;
        } catch (e) {
          renderer = null; model = null;
          reportClientError(Object.assign(new Error(`ar webgl: ${e instanceof Error ? e.message : e}`.slice(0, 300)), { digest: "try-on" }));
        }
      }
      const smoother = new PoseSmoother();
      const fitState: FitState = { sinY: 0 };
      const meter = new SizeMeter(sizes);
      let posBuf: Float32Array | undefined;
      setPhase("live");

      const loop = () => {
        if (run !== runRef.current) return;
        rafRef.current = requestAnimationFrame(loop);
        if (video.readyState < 2) return;
        const W = video.videoWidth, H = video.videoHeight;
        if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
        // Видео зеркально — как в зеркале
        ctx.save();
        ctx.translate(W, 0);
        ctx.scale(-1, 1);
        ctx.drawImage(video, 0, 0, W, H);
        ctx.restore();

        const ts = Math.max(performance.now(), lastTs + 1);
        lastTs = ts;
        let lm: Pt[] | undefined;
        let world: P3[] | undefined;
        try { const r = landmarker.detectForVideo(video, ts); lm = r.landmarks[0]; world = r.worldLandmarks?.[0]; } catch { /* пропускаем кадр */ }

        if (renderer && model) {
          const scr = lm ? smoother.apply(lm, ts).map((p) => ({ x: (1 - p.x) * W, y: p.y * H, visibility: p.visibility })) : null;
          const fit = scr ? fitTop(model, slot as "top" | "outer" | "dress", scr, posBuf, { w: W, h: H }, { world, size: sizeK.current, state: fitState }) : null;
          if (scr && fit) {
            const r = meter.add(scr, fitState.sinY);
            if (r) setRec((p) => (p === r ? p : r));
            posBuf = fit.pos;
            lostSince = performance.now();
            setHint(false);
            renderer.render(canvas, fit);
          } else {
            if (!lm) smoother.reset();
            if (performance.now() - lostSince > 700) setHint(true);
          }
          return;
        }

        let next: Placement | null = null;
        if (lm) next = fitGarment(slot, lm.map((p) => ({ x: (1 - p.x) * W, y: p.y * H, visibility: p.visibility })), garment.aspect);

        if (next) {
          place = smooth(place, next);
          lostSince = performance.now();
          setHint(false);
        } else if (performance.now() - lostSince > 700) {
          place = null;
          setHint(true);
        }
        if (place) {
          ctx.save();
          ctx.translate(place.cx, place.top);
          ctx.rotate(place.angle);
          ctx.drawImage(garment.img, -place.width / 2, 0, place.width, place.height);
          ctx.restore();
        }
      };
      loop();
    } catch (e) {
      if (run !== runRef.current) return;
      stop();
      const name = e instanceof Error ? `${e.name}:${e.message}` : String(e);
      setErr(/NotAllowed|Permission|NotFound|NotReadable|Overconstrained/i.test(name) ? "camera" : "generic");
      setPhase("error");
      reportClientError(Object.assign(new Error(`ar try-on: ${name}`.slice(0, 500)), { digest: "try-on" }));
    }
  }, [imageUrl, productSlug, slot, stop]);

  const snap = useCallback(() => {
    canvasRef.current?.toBlob((b) => {
      if (!b) return;
      setShot((u) => { if (u) URL.revokeObjectURL(u); return URL.createObjectURL(b); });
    }, "image/jpeg", 0.92);
  }, []);

  useEffect(() => {
    if (phase === "closed") return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [phase, close]);
  useEffect(() => () => stop(), [stop]);

  return (
    <>
      <button
        type="button"
        onClick={() => setPhase("intro")}
        className="relative flex h-[58px] w-full items-center justify-center gap-3 overflow-hidden border border-gold/60 bg-[radial-gradient(ellipse_at_center,rgb(122_26_45/0.85),rgb(40_6_12/0.9))] font-caps text-[0.72rem] uppercase tracking-[0.3em] text-champagne transition hover:border-gold"
      >
        <span className="absolute inset-0 -translate-x-full animate-[shine_3.4s_infinite] bg-[linear-gradient(110deg,transparent_30%,rgb(234_210_164/0.18)_50%,transparent_70%)]" aria-hidden />
        <span className="h-2 w-2 animate-[live-pulse_1.6s_infinite] rounded-full bg-[#ff5a6e] shadow-[0_0_10px_#ff5a6e]" aria-hidden />
        {t("arTry.button")}
      </button>

      {/* Портал в body: иначе шапка сайта перекрывает окно */}
      {phase !== "closed" && typeof document !== "undefined" && createPortal(
        <div role="dialog" aria-modal="true" aria-label={t("arTry.button")} className="fixed inset-0 z-[200] flex items-center justify-center bg-black/85 p-0 backdrop-blur-sm sm:p-3">
          <div className="relative flex h-full w-full max-w-[1240px] flex-col overflow-hidden border-gold/30 bg-canvas sm:h-auto sm:max-h-[97vh] sm:border">
            <div className="flex items-center justify-between border-b border-line px-5 py-3">
              <div className="min-w-0">
                <p className="caps text-[0.62rem] text-gold">{t("arTry.button")}</p>
                <p className="truncate font-serif text-lg">{productName}</p>
              </div>
              <button type="button" onClick={close} aria-label={t("tryOnUi.close")} className="grid h-10 w-10 place-items-center text-muted transition hover:text-gold">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M6 6l12 12M18 6L6 18" /></svg>
              </button>
            </div>

            <div className="relative min-h-0 flex-1 bg-black sm:flex-none sm:aspect-video sm:max-h-[calc(97vh-250px)]">
              <video ref={videoRef} playsInline muted autoPlay className="hidden" />
              <canvas ref={canvasRef} className={`absolute inset-0 h-full w-full object-contain ${phase === "live" ? "opacity-100" : "opacity-0"}`} />

              {phase === "live" && (
                <div className="absolute left-3 top-3 flex items-center gap-2 bg-black/60 px-3 py-1.5 text-xs text-champagne">
                  <span className="h-2 w-2 animate-[live-pulse_1.6s_infinite] rounded-full bg-[#ff5a6e]" aria-hidden />
                  LIVE
                </div>
              )}
              {phase === "live" && hint && (
                <p className="absolute inset-x-4 bottom-4 bg-black/70 px-4 py-3 text-center text-sm text-champagne" aria-live="polite">
                  {t(slot === "bottom" || slot === "shorts" ? "arTry.hintBottom" : "arTry.hintTop")}
                </p>
              )}
              {shot && phase === "live" && (
                <a href={shot} download={`fabiano-${productSlug}.jpg`} className="absolute right-3 top-3 block w-24 border border-gold/60 bg-black" title={t("photoTry.save")}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={shot} alt="" className="w-full" />
                  <span className="block bg-black/70 py-1 text-center text-[0.6rem] uppercase tracking-widest text-champagne">{t("photoTry.save")}</span>
                </a>
              )}

              {phase !== "live" && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-5 p-8 text-center">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={imageUrl} alt="" className="h-36 w-28 rounded-t-full border border-gold/30 object-cover" />
                  {phase === "intro" && (
                    <>
                      <p className="max-w-sm text-sm leading-relaxed text-ink/85">{t("arTry.intro")}</p>
                      <ul className="space-y-1 text-xs text-muted">
                        <li>{t("arTry.tip1")}</li>
                        <li>{t("arTry.tip2")}</li>
                      </ul>
                    </>
                  )}
                  {phase === "loading" && (
                    <>
                      <span className="h-9 w-9 animate-spin rounded-full border-2 border-gold/25 border-t-gold" aria-hidden />
                      <p className="max-w-xs text-sm text-champagne" aria-live="polite">{t(`arTry.step.${step}`)}</p>
                    </>
                  )}
                  {phase === "error" && <p role="alert" className="max-w-xs text-sm text-danger">{t(`arTry.err.${err}`)}</p>}
                </div>
              )}
            </div>

            <div className="space-y-3 border-t border-line px-5 py-4">
              {phase === "live" && sizes.length > 1 && (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <span className="caps mr-1 text-[0.62rem] text-muted">{t("arTry.size")}</span>
                  {sizes.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => onSize?.(s)}
                      className={`relative min-w-[2.75rem] border px-3 py-1.5 text-sm transition ${s === size ? "border-gold bg-gold/15 text-champagne" : "border-line text-ink/80 hover:border-gold/60"}`}
                    >
                      {s}
                      {s === rec && <span className="absolute -right-1.5 -top-1.5 h-2.5 w-2.5 rounded-full bg-gold" aria-hidden />}
                    </button>
                  ))}
                  <span className="ml-1 text-xs text-gold" aria-live="polite">{rec ? t("arTry.rec", { size: rec }) : t("arTry.recWait")}</span>
                </div>
              )}
              {phase === "live" ? (
                <div className="grid grid-cols-2 gap-3">
                  <button type="button" onClick={snap} className="btn btn-primary w-full">{t("arTry.snap")}</button>
                  <button type="button" onClick={() => { stop(); setPhase("intro"); }} className="btn btn-outline w-full">{t("tryOnUi.stop")}</button>
                </div>
              ) : (
                <button type="button" onClick={start} disabled={phase === "loading"} className="btn btn-primary w-full disabled:opacity-50">
                  {phase === "error" ? t("tryOnUi.retry") : t("tryOnUi.start")}
                </button>
              )}
              {onAiPhoto && (
                <button type="button" onClick={() => { close(); onAiPhoto(); }} className="block w-full text-center text-xs text-gold underline-offset-4 hover:underline">
                  {t("arTry.aiCta")}
                </button>
              )}
              <p className="text-center text-[0.7rem] leading-relaxed text-muted">{t("arTry.privacy")}</p>
            </div>
          </div>
        </div>
      , document.body)}
    </>
  );
}
