"use client";

import { createPortal } from "react-dom";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { fetchTryOnToken, isTryOnSupported, LIVE_SIZE, TRY_ON_MAX_SECONDS, TRY_ON_MODEL, TRYITON_MAX_SECONDS } from "@/features/virtual-try-on/adapter";
import { livePrompt, tryOnPrompt } from "@/features/virtual-try-on/prompt";
import { openFittedCamera, type FittedCamera } from "@/features/virtual-try-on/camera";
import { openEdenTryOn } from "@/features/virtual-try-on/eden-live";
import { reportClientError } from "@/lib/client-error";

/** Минимальный контракт @decartai/sdk, который мы используем (см. docs.platform.decart.ai). */
interface RealtimeModel { fps?: number; width?: number; height?: number }
interface RealtimeSession {
  set(state: { prompt?: string; image?: Blob; enhance?: boolean }): Promise<unknown> | unknown;
  disconnect(): Promise<unknown> | unknown;
  on?(event: string, cb: (arg: unknown) => void): void;
}
interface DecartSdk {
  models: { realtime(id: string): RealtimeModel };
  createDecartClient(opts: { apiKey: string }): {
    realtime: {
      connect(stream: MediaStream, opts: { model: RealtimeModel; onRemoteStream: (s: MediaStream) => void }): Promise<RealtimeSession>;
    };
  };
}

type Phase = "closed" | "intro" | "connecting" | "live" | "error";
type ErrKey = "camera" | "limit" | "unavailable" | "unsupported" | "credits" | "generic";

interface Props {
  productName: string;
  /** Нужен для живой примерки через fal (образец собирается на сервере по товару). */
  productSlug?: string;
  imageUrl: string;
  categorySlug: string;
  colorCode: string | null;
  customPrompt?: string | null;
  /** Если живой режим не подключился — предложить примерку по фото. */
  onPhotoFallback?: () => void;
  /**
   * "decart" — Decart Lucy напрямую (DECART_API_KEY), "fal" — Eden Live через fal.ai (FAL_KEY),
   * "tryiton" — Decart Lucy VTON через TryItOn (TRYITON_API_KEY).
   */
  engine?: "decart" | "fal" | "tryiton";
}

/** Постоянный id браузера для TryItOn: новый запуск закрывает прошлый сеанс этого же покупателя. */
function tryOnUid(): string {
  try {
    let id = localStorage.getItem("fb-tryon-uid");
    if (!id) { id = `u-${crypto.randomUUID()}`; localStorage.setItem("fb-tryon-uid", id); }
    return id;
  } catch {
    return "";
  }
}

export function TryOnButton({ productName, productSlug, imageUrl, categorySlug, colorCode, customPrompt, onPhotoFallback, engine = "decart" }: Props) {
  const t = useTranslations("product");
  const [phase, setPhase] = useState<Phase>("closed");
  const [err, setErr] = useState<ErrKey>("generic");
  const [detail, setDetail] = useState("");
  const maxSeconds = engine === "tryiton" ? TRYITON_MAX_SECONDS : TRY_ON_MAX_SECONDS;
  const [left, setLeft] = useState(maxSeconds);
  const [slow, setSlow] = useState(false);

  const videoRef = useRef<HTMLVideoElement>(null);
  const camRef = useRef<FittedCamera | null>(null);
  const [frame, setFrame] = useState({ w: 3, h: 4 });
  const sessionRef = useRef<RealtimeSession | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const runRef = useRef(0); // отменяет устаревший запуск, если окно закрыли во время подключения

  const garment = useCallback(async () => {
    const src = await fetch(imageUrl).then((r) => {
      if (!r.ok) throw new Error(`IMAGE_${r.status}`);
      return r.blob();
    });
    // Как в примере Decart: JPEG на белом фоне, не больше 1024px (WebP модель может не принять)
    const bmp = await createImageBitmap(src);
    const k = Math.max(512 / Math.min(bmp.width, bmp.height), Math.min(1, 1024 / Math.max(bmp.width, bmp.height)));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k) || 512;
    c.height = Math.round(bmp.height * k) || 512;
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    const image = await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("IMAGE_ENCODE"))), "image/jpeg", 0.9));
    // Своё описание от админа отправляем как есть; автоматическое — Decart дополнительно уточняет (enhance)
    return {
      prompt: tryOnPrompt(categorySlug, colorCode, customPrompt),
      image,
      enhance: !customPrompt,
      color: colorCode,
      live: livePrompt(categorySlug, colorCode, customPrompt),
    };
  }, [imageUrl, categorySlug, colorCode, customPrompt]);

  const stop = useCallback(async () => {
    runRef.current++;
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
    const s = sessionRef.current;
    sessionRef.current = null;
    try { await s?.disconnect(); } catch { /* сессия уже закрыта */ }
    camRef.current?.stop();
    camRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  const close = useCallback(() => {
    void stop();
    setPhase("closed");
  }, [stop]);

  const start = useCallback(async () => {
    if (!isTryOnSupported()) { setErr("unsupported"); setPhase("error"); return; }
    const run = ++runRef.current;
    setPhase("connecting");
    setLeft(maxSeconds);
    try {
      const cam = await openFittedCamera(engine === "fal" ? LIVE_SIZE : undefined);
      if (run !== runRef.current) { cam.stop(); return; }
      camRef.current = cam;
      setFrame({ w: cam.width, h: cam.height });
      const stream = cam.stream;
      const onRemoteStream = (remote: MediaStream) => {
        if (run !== runRef.current) return;
        if (videoRef.current) {
          videoRef.current.srcObject = remote;
          void videoRef.current.play().catch(() => {});
        }
        setPhase("live");
      };
      const onSessionError = (m: string) => {
        if (run !== runRef.current) return;
        reportClientError(Object.assign(new Error(`try-on session: ${m}`.slice(0, 500)), { digest: "try-on" }));
        void stop();
        setDetail(m.slice(0, 160));
        setErr(/credit|balance|quota|locked/i.test(m) ? (onPhotoFallback ? "credits" : "unavailable") : "generic");
        setPhase("error");
      };

      if (engine === "fal") {
        const g = await garment();
        if (run !== runRef.current) return;
        const session = await openEdenTryOn({
          stream,
          snapshot: (q) => cam.snapshot(q),
          garment: g,
          slug: productSlug ?? "",
          // Видео показываем только после «configured», иначе мелькнёт кадр без вещи
          onRemote: (remote) => {
            if (run !== runRef.current || !videoRef.current) return;
            videoRef.current.srcObject = remote;
            void videoRef.current.play().catch(() => {});
          },
          onLive: () => { if (run === runRef.current) setPhase("live"); },
          onFail: onSessionError,
        });
        if (run !== runRef.current) { try { await session.disconnect(); } catch {} return; }
        sessionRef.current = session;
      } else if (engine === "tryiton") {
        const g = await garment();
        if (run !== runRef.current) return;
        const fd = new FormData();
        fd.set("garment", g.image, "garment.jpg");
        fd.set("slug", productSlug ?? "");
        fd.set("uid", tryOnUid());
        const [res, sdk] = await Promise.all([
          fetch("/api/v1/try-on/tryiton", { method: "POST", body: fd, cache: "no-store" }),
          import("tryiton-live"),
        ]);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(`${data.error ?? `HTTP_${res.status}`}${data.detail ? `:${data.detail}` : ""}`);
        if (run !== runRef.current) return;
        let up = false;
        const live = await sdk.connectLiveTryOn(data, {
          camera: stream,
          connectTimeoutMs: 30_000,
          onStream: (remote) => {
            if (run !== runRef.current || !videoRef.current) return;
            videoRef.current.srcObject = remote;
            void videoRef.current.play().catch(() => {});
          },
          // Сеанс закончился сам (время, кредиты, вкладку свернули, обрыв) — после подключения
          onEnd: ({ reason, error }) => {
            if (!up || run !== runRef.current || reason === "user") return;
            if (error) onSessionError(`${reason}: ${error.message}`);
            else { void stop(); setPhase("intro"); }
          },
        });
        if (run !== runRef.current) { void live.end("user"); return; }
        up = true;
        sessionRef.current = { set: () => undefined, disconnect: () => live.end("user") };
        setPhase("live");
      } else {
        const sdk = (await import("@decartai/sdk")) as unknown as DecartSdk;
        const model = sdk.models.realtime(TRY_ON_MODEL);
        const apiKey = await fetchTryOnToken();
        if (run !== runRef.current) return;
        const client = sdk.createDecartClient({ apiKey });
        const session = await client.realtime.connect(stream, {
          model,
          onRemoteStream,
        });
        if (run !== runRef.current) { try { await session.disconnect(); } catch {} return; }
        sessionRef.current = session;
        session.on?.("error", (err) => {
          onSessionError(err instanceof Error ? err.message : typeof err === "object" ? JSON.stringify(err) : String(err));
        });
        session.on?.("connectionChange", (state) => {
          if (run !== runRef.current) return;
          if (state === "disconnected" && sessionRef.current) { void stop(); setPhase("intro"); }
        });
        await session.set(await garment());
      }

      timerRef.current = setInterval(() => {
        setLeft((n) => {
          if (n <= 1) { void stop(); setPhase("intro"); return 0; }
          return n - 1;
        });
      }, 1000);
    } catch (e) {
      if (run !== runRef.current) return;
      await stop();
      const name = e instanceof Error ? `${e.name}:${e.message}` : String(e);
      setDetail(name.slice(0, 160));
      setErr(
        /NotAllowed|Permission|NotFound|NotReadable|Overconstrained/i.test(name) ? "camera"
          : /RATE_LIMITED|429/.test(name) ? "limit"
          : /NOT_CONFIGURED|DISABLED|503/.test(name) ? "unavailable"
          : /credit|balance|quota|locked|CREDITS|402|Stale connect/i.test(name) ? (onPhotoFallback ? "credits" : "unavailable")
          // fal/TryItOn: модель не подключилась (занято, обрыв) — сразу предлагаем примерку по фото
          : engine !== "decart" && onPhotoFallback ? "credits"
          : "generic",
      );
      setPhase("error");
      reportClientError(Object.assign(new Error(`try-on: ${name}`.slice(0, 500)), { digest: "try-on" }));
    }
  }, [garment, stop, engine, onPhotoFallback, productSlug, maxSeconds]);

  // Долгое подключение (сервер модели просыпается) — показываем подсказку через 15 с
  useEffect(() => {
    if (phase !== "connecting") { setSlow(false); return; }
    const id = setTimeout(() => setSlow(true), 15_000);
    return () => clearTimeout(id);
  }, [phase]);

  // Смена цвета во время примерки — без переподключения
  useEffect(() => {
    if (phase !== "live" || !sessionRef.current) return;
    garment().then((g) => sessionRef.current?.set(g)).catch(() => {});
  }, [garment, phase]);

  // Esc, блокировка прокрутки, очистка при уходе со страницы
  useEffect(() => {
    if (phase === "closed") return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [phase, close]);
  useEffect(() => () => { void stop(); }, [stop]);

  return (
    <>
      <button
        type="button"
        onClick={() => setPhase("intro")}
        className="relative flex h-[58px] w-full items-center justify-center gap-3 overflow-hidden border border-gold/60 bg-[radial-gradient(ellipse_at_center,rgb(122_26_45/0.85),rgb(40_6_12/0.9))] font-caps text-[0.72rem] uppercase tracking-[0.3em] text-champagne transition hover:border-gold"
      >
        <span className="absolute inset-0 -translate-x-full animate-[shine_3.4s_infinite] bg-[linear-gradient(110deg,transparent_30%,rgb(234_210_164/0.18)_50%,transparent_70%)]" aria-hidden />
        <span className="h-2 w-2 animate-[live-pulse_1.6s_infinite] rounded-full bg-[#ff5a6e] shadow-[0_0_10px_#ff5a6e]" aria-hidden />
        {t("tryOn")}
      </button>

      {/* Портал в body: иначе шапка сайта перекрывает окно (другой контекст наложения) */}
      {phase !== "closed" && typeof document !== "undefined" && createPortal(
        <div role="dialog" aria-modal="true" aria-label={t("tryOn")} className="fixed inset-0 z-[200] flex items-center justify-center bg-black/85 p-0 backdrop-blur-sm sm:p-6">
          <div className={`relative flex h-full w-full flex-col ${phase === "live" && frame.w > frame.h ? "max-w-[880px]" : "max-w-[520px]"} overflow-hidden border-gold/30 bg-canvas sm:h-auto sm:max-h-[92vh] sm:border`}>
            <div className="flex items-center justify-between border-b border-line px-5 py-3">
              <div className="min-w-0">
                <p className="caps text-[0.62rem] text-gold">{t("tryOn")}</p>
                <p className="truncate font-serif text-lg">{productName}</p>
              </div>
              <button type="button" onClick={close} aria-label={t("tryOnUi.close")} className="grid h-10 w-10 place-items-center text-muted transition hover:text-gold">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M6 6l12 12M18 6L6 18" /></svg>
              </button>
            </div>

            <div className="relative min-h-0 flex-1 bg-black sm:flex-none sm:[aspect-ratio:var(--ar)] sm:max-h-[calc(92vh-230px)]" style={{ "--ar": phase === "live" ? `${frame.w} / ${frame.h}` : "3 / 4" } as React.CSSProperties}>
              {/* object-contain: кадр модели показываем целиком, без растягивания; зеркально — как в зеркале */}
              <video ref={videoRef} playsInline muted autoPlay className={`h-full w-full -scale-x-100 object-contain ${phase === "live" ? "opacity-100" : "opacity-0"}`} />

              {phase === "live" && (
                <div className="absolute left-3 top-3 flex items-center gap-2 bg-black/60 px-3 py-1.5 text-xs text-champagne">
                  <span className="h-2 w-2 animate-[live-pulse_1.6s_infinite] rounded-full bg-[#ff5a6e]" aria-hidden />
                  LIVE · {t("tryOnUi.secondsLeft", { n: left })}
                </div>
              )}

              {phase !== "live" && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-5 p-8 text-center">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={imageUrl} alt="" className="h-36 w-28 rounded-t-full border border-gold/30 object-cover" />
                  {phase === "intro" && (
                    <>
                      <p className="max-w-xs text-sm leading-relaxed text-ink/85">{t("tryOnUi.intro")}</p>
                      <ul className="space-y-1 text-xs text-muted">
                        <li>{t("tryOnUi.tip1")}</li>
                        <li>{t("tryOnUi.tip2")}</li>
                      </ul>
                    </>
                  )}
                  {phase === "connecting" && (
                    <>
                      <span className="h-9 w-9 animate-spin rounded-full border-2 border-gold/25 border-t-gold" aria-hidden />
                      <p className="text-sm text-champagne" aria-live="polite">{t("tryOnUi.connecting")}</p>
                      {slow && <p className="max-w-xs text-xs text-muted">{t("tryOnUi.connectingSlow")}</p>}
                    </>
                  )}
                  {phase === "error" && (
                    <div role="alert" className="max-w-xs">
                      <p className="text-sm text-danger">{t(`tryOnUi.err.${err}`)}</p>
                      {detail && err !== "credits" && <p className="mt-2 break-words text-[0.65rem] text-muted">{detail}</p>}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="space-y-3 border-t border-line p-5">
              {phase === "error" && onPhotoFallback && (
                <button type="button" onClick={() => { close(); onPhotoFallback(); }} className="btn btn-primary w-full">{t("tryOnUi.photoFallback")}</button>
              )}
              {phase === "live" ? (
                <button type="button" onClick={() => { void stop(); setPhase("intro"); }} className="btn btn-outline w-full">{t("tryOnUi.stop")}</button>
              ) : (
                <button type="button" onClick={start} disabled={phase === "connecting"} className={`btn ${phase === "error" && onPhotoFallback ? "btn-outline" : "btn-primary"} w-full disabled:opacity-50`}>
                  {phase === "error" ? t("tryOnUi.retry") : t("tryOnUi.start")}
                </button>
              )}
              <p className="text-center text-[0.7rem] leading-relaxed text-muted">{t("tryOnUi.privacy")}</p>
            </div>
          </div>
        </div>
      , document.body)}
    </>
  );
}
