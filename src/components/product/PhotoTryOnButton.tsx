"use client";

import { createPortal } from "react-dom";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { reportClientError } from "@/lib/client-error";

/**
 * Примерка по фото (Decart Lucy Image 2): покупатель делает снимок или загружает фото,
 * сервер /api/v1/try-on/photo возвращает это же фото с надетой вещью (~5–15 с).
 */

type Phase = "closed" | "intro" | "camera" | "processing" | "result" | "error";
type ErrKey = "camera" | "limit" | "unavailable" | "credits" | "photo" | "timeout" | "generic";

interface Props {
  productName: string;
  productSlug: string;
  imageUrl: string;
  colorCode: string | null;
  /** Без своей кнопки: окно открывается извне (запасной вариант для живой примерки). */
  hideTrigger?: boolean;
  openSignal?: number;
}

/** Любой источник → JPEG не больше max px по длинной стороне, на белом фоне. */
async function toJpeg(src: CanvasImageSource & { width?: number; height?: number }, w: number, h: number, max: number, mirror = false): Promise<Blob> {
  const k = Math.min(1, max / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(h * k));
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, c.width, c.height);
  if (mirror) { ctx.translate(c.width, 0); ctx.scale(-1, 1); }
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("IMAGE_ENCODE"))), "image/jpeg", 0.9));
}

async function blobToJpeg(blob: Blob, max: number): Promise<Blob> {
  try {
    const bmp = await createImageBitmap(blob, { imageOrientation: "from-image" } as ImageBitmapOptions);
    try { return await toJpeg(bmp, bmp.width, bmp.height, max); } finally { bmp.close?.(); }
  } catch {
    // Старый Safari: через <img> (он сам учитывает поворот из EXIF)
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return await toJpeg(img, img.naturalWidth, img.naturalHeight, max);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

export function PhotoTryOnButton({ productName, productSlug, imageUrl, colorCode, hideTrigger, openSignal }: Props) {
  const t = useTranslations("product");
  const [phase, setPhase] = useState<Phase>("closed");
  const [err, setErr] = useState<ErrKey>("generic");
  const [personUrl, setPersonUrl] = useState<string | null>(null);
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [showBefore, setShowBefore] = useState(false);
  const [count, setCount] = useState(0);

  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const runRef = useRef(0);
  const urlsRef = useRef<string[]>([]);

  const keepUrl = (b: Blob) => {
    const u = URL.createObjectURL(b);
    urlsRef.current.push(u);
    return u;
  };

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((tr) => tr.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  const fail = useCallback((key: ErrKey, e?: unknown) => {
    stopCamera();
    setErr(key);
    setPhase("error");
    if (e) reportClientError(Object.assign(new Error(`photo try-on: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500)), { digest: "try-on" }));
  }, [stopCamera]);

  const close = useCallback(() => {
    runRef.current++;
    stopCamera();
    setPhase("closed");
  }, [stopCamera]);

  /** Отправка фото покупателя на примерку. */
  const runTryOn = useCallback(async (person: Blob) => {
    const run = ++runRef.current;
    setPersonUrl(keepUrl(person));
    setResultUrl(null);
    setShowBefore(false);
    setPhase("processing");
    try {
      const src = await fetch(imageUrl).then((r) => {
        if (!r.ok) throw new Error(`IMAGE_${r.status}`);
        return r.blob();
      });
      const garment = await blobToJpeg(src, 1024);
      const fd = new FormData();
      fd.set("person", person, "person.jpg");
      fd.set("garment", garment, "garment.jpg");
      fd.set("slug", productSlug);
      if (colorCode) fd.set("color", colorCode);
      const res = await fetch("/api/v1/try-on/photo", { method: "POST", body: fd, cache: "no-store" });
      if (run !== runRef.current) return;
      if (!res.ok) {
        const code = ((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP_${res.status}`;
        fail(
          code === "RATE_LIMITED" ? "limit"
            : code === "CREDITS" ? "credits"
            : code === "NOT_CONFIGURED" || code === "DISABLED" ? "unavailable"
            : code === "BAD_REQUEST" ? "photo"
            : code === "TIMEOUT" ? "timeout"
            : "generic",
          code === "RATE_LIMITED" ? undefined : new Error(code),
        );
        return;
      }
      setResultUrl(keepUrl(await res.blob()));
      setPhase("result");
    } catch (e) {
      if (run === runRef.current) fail("generic", e);
    }
  }, [imageUrl, productSlug, colorCode, fail]);

  const openCamera = useCallback(async () => {
    const run = ++runRef.current;
    setPhase("camera");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: "user", width: { ideal: 1920 }, height: { ideal: 1080 } },
      });
      if (run !== runRef.current) { stream.getTracks().forEach((tr) => tr.stop()); return; }
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
    } catch (e) {
      if (run === runRef.current) fail("camera", e);
    }
  }, [fail]);

  /** Снимок через 3 секунды — чтобы успеть отойти и встать в полный рост. */
  const shoot = useCallback(() => {
    const run = runRef.current;
    let n = 3;
    setCount(n);
    const tick = setInterval(async () => {
      if (run !== runRef.current) { clearInterval(tick); setCount(0); return; }
      n -= 1;
      setCount(n);
      if (n > 0) return;
      clearInterval(tick);
      const v = videoRef.current;
      if (!v || !v.videoWidth) { fail("camera"); return; }
      try {
        // как в зеркале на экране, так и на фото
        const shot = await toJpeg(v, v.videoWidth, v.videoHeight, 1280, true);
        stopCamera();
        void runTryOn(shot);
      } catch (e) {
        fail("generic", e);
      }
    }, 1000);
  }, [fail, runTryOn, stopCamera]);

  const onFile = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    if (!f.type.startsWith("image/") || f.size > 25 * 1024 * 1024) { fail("photo"); return; }
    try {
      void runTryOn(await blobToJpeg(f, 1280));
    } catch (er) {
      fail("photo", er);
    }
  }, [fail, runTryOn]);

  // Esc, блокировка прокрутки
  useEffect(() => {
    if (phase === "closed") return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [phase, close]);
  useEffect(() => () => {
    runRef.current++;
    stopCamera();
    urlsRef.current.forEach((u) => URL.revokeObjectURL(u));
  }, [stopCamera]);

  useEffect(() => { if (openSignal) setPhase("intro"); }, [openSignal]);

  const shown = phase === "result" && resultUrl ? (showBefore ? personUrl : resultUrl) : null;

  return (
    <>
      {!hideTrigger && <button
        type="button"
        onClick={() => setPhase("intro")}
        className="relative flex h-[58px] w-full items-center justify-center gap-3 overflow-hidden border border-gold/60 bg-[radial-gradient(ellipse_at_center,rgb(122_26_45/0.85),rgb(40_6_12/0.9))] font-caps text-[0.72rem] uppercase tracking-[0.3em] text-champagne transition hover:border-gold"
      >
        <span className="absolute inset-0 -translate-x-full animate-[shine_3.4s_infinite] bg-[linear-gradient(110deg,transparent_30%,rgb(234_210_164/0.18)_50%,transparent_70%)]" aria-hidden />
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden><path d="M9 3 6 5 3 6l1 5h2v10h12V11h2l1-5-3-1-3-2a3 3 0 0 1-6 0Z" /></svg>
        {t("photoTry.button")}
      </button>}

      <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={onFile} />

      {/* Портал в body: иначе шапка сайта перекрывает окно (другой контекст наложения) */}
      {phase !== "closed" && typeof document !== "undefined" && createPortal(
        <div role="dialog" aria-modal="true" aria-label={t("photoTry.button")} className="fixed inset-0 z-[200] flex items-center justify-center bg-black/85 p-0 backdrop-blur-sm sm:p-6">
          <div className="relative flex h-full w-full max-w-[520px] flex-col overflow-hidden border-gold/30 bg-canvas sm:h-auto sm:max-h-[94vh] sm:border">
            <div className="flex items-center justify-between border-b border-line px-5 py-3">
              <div className="min-w-0">
                <p className="caps text-[0.62rem] text-gold">{t("photoTry.button")}</p>
                <p className="truncate font-serif text-lg">{productName}</p>
              </div>
              <button type="button" onClick={close} aria-label={t("tryOnUi.close")} className="grid h-10 w-10 place-items-center text-muted transition hover:text-gold">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M6 6l12 12M18 6L6 18" /></svg>
              </button>
            </div>

            <div className="relative min-h-0 flex-1 bg-black sm:flex-none sm:aspect-[3/4] sm:max-h-[calc(94vh-280px)]">
              {/* Камера — зеркально, как в зеркале */}
              <video ref={videoRef} playsInline muted autoPlay className={`absolute inset-0 h-full w-full -scale-x-100 object-cover ${phase === "camera" ? "opacity-100" : "opacity-0"}`} />
              {phase === "camera" && (
                <>
                  <div className="pointer-events-none absolute inset-x-[18%] bottom-[4%] top-[6%] rounded-t-[45%] border border-dashed border-champagne/40" aria-hidden />
                  {count > 0 && <span className="absolute inset-0 grid place-items-center font-serif text-8xl text-champagne drop-shadow-lg" aria-live="assertive">{count}</span>}
                </>
              )}

              {(phase === "processing" || phase === "result") && (shown ?? personUrl) && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={(shown ?? personUrl)!} alt={phase === "result" ? t("photoTry.resultAlt") : ""} className={`absolute inset-0 h-full w-full object-contain ${phase === "processing" ? "opacity-40 blur-[2px]" : ""}`} />
              )}

              {phase === "processing" && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 p-8 text-center">
                  <span className="h-10 w-10 animate-spin rounded-full border-2 border-gold/25 border-t-gold" aria-hidden />
                  <p className="text-sm text-champagne" aria-live="polite">{t("photoTry.processing")}</p>
                </div>
              )}

              {phase === "result" && (
                <button
                  type="button"
                  onPointerDown={() => setShowBefore(true)}
                  onPointerUp={() => setShowBefore(false)}
                  onPointerLeave={() => setShowBefore(false)}
                  className="absolute left-3 top-3 bg-black/60 px-3 py-1.5 text-xs text-champagne"
                >
                  {showBefore ? t("photoTry.before") : t("photoTry.holdBefore")}
                </button>
              )}

              {(phase === "intro" || phase === "error") && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-5 p-8 text-center">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={imageUrl} alt="" className="h-36 w-28 rounded-t-full border border-gold/30 object-cover" />
                  {phase === "intro" ? (
                    <>
                      <p className="max-w-xs text-sm leading-relaxed text-ink/85">{t("photoTry.intro")}</p>
                      <ul className="space-y-1 text-xs text-muted">
                        <li>{t("photoTry.tip1")}</li>
                        <li>{t("photoTry.tip2")}</li>
                      </ul>
                    </>
                  ) : (
                    <p role="alert" className="max-w-xs text-sm text-danger">{t(`photoTry.err.${err}`)}</p>
                  )}
                </div>
              )}
            </div>

            <div className="space-y-3 border-t border-line p-5">
              {phase === "camera" ? (
                <div className="grid grid-cols-[1fr_auto] gap-3">
                  <button type="button" onClick={shoot} disabled={count > 0} className="btn btn-primary w-full disabled:opacity-50">{t("photoTry.shoot")}</button>
                  <button type="button" onClick={() => { runRef.current++; stopCamera(); setPhase("intro"); }} className="btn btn-outline">{t("photoTry.back")}</button>
                </div>
              ) : phase === "result" ? (
                <div className="grid grid-cols-2 gap-3">
                  <button type="button" onClick={() => setPhase("intro")} className="btn btn-outline w-full">{t("photoTry.again")}</button>
                  {resultUrl && <a href={resultUrl} download={`fabiano-${productSlug}.png`} className="btn btn-primary w-full text-center">{t("photoTry.save")}</a>}
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  <button type="button" onClick={openCamera} disabled={phase === "processing"} className="btn btn-primary w-full disabled:opacity-50">{t("photoTry.camera")}</button>
                  <button type="button" onClick={() => fileRef.current?.click()} disabled={phase === "processing"} className="btn btn-outline w-full disabled:opacity-50">{t("photoTry.upload")}</button>
                </div>
              )}
              <p className="text-center text-[0.7rem] leading-relaxed text-muted">{t("photoTry.privacy")}</p>
            </div>
          </div>
        </div>
      , document.body)}
    </>
  );
}
