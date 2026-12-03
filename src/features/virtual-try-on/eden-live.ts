/**
 * Живая примерка через fal.ai: Eden Live 14B (VAST), WebRTC через WMA-мост fal.
 *
 * 1. Кадр с камеры + фото вещи → /api/v1/try-on/anchor → FLUX.2 «надевает» вещь (≈5 с) → ссылка на картинку.
 * 2. fal.realtime.open(wma(...)) с камерой; запросы к fal идут через наш прокси /api/v1/try-on/live (ключ там).
 * 3. configure { prompt, image_url: образец } → модель рисует видео с камеры уже в этой вещи.
 */
import { LIVE_MODEL, LIVE_SIZE } from "./adapter";

/** Вещь для примерки: фото вещи + цвет + текст для видео (livePrompt). prompt/enhance — для Decart. */
export interface LiveGarment { prompt: string; image: Blob; enhance: boolean; color?: string | null; live?: string }

export interface LiveSession {
  set(state: LiveGarment): Promise<unknown> | unknown;
  disconnect(): Promise<unknown> | unknown;
}

export interface EdenOptions {
  stream: MediaStream;
  snapshot: () => Promise<Blob>;
  garment: LiveGarment;
  slug: string;
  onRemote: (stream: MediaStream) => void;
  /** Модель приняла образец и начала рисовать — можно показывать видео. */
  onLive: () => void;
  /** Ошибка уже идущей сессии. */
  onFail: (message: string) => void;
}

async function fetchAnchor(frame: Blob, garment: Blob, slug: string, colorCode: string | null): Promise<string> {
  const fd = new FormData();
  fd.set("frame", frame, "frame.jpg");
  fd.set("garment", garment, "garment.jpg");
  fd.set("slug", slug);
  fd.set("width", String(LIVE_SIZE.width));
  fd.set("height", String(LIVE_SIZE.height));
  if (colorCode) fd.set("color", colorCode);
  const res = await fetch("/api/v1/try-on/anchor", { method: "POST", body: fd, cache: "no-store" });
  const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
  if (!res.ok || !data.url) throw new Error(data.error ?? `HTTP_${res.status}`);
  return data.url;
}

const keyOf = (g: LiveGarment) => `${g.live ?? g.prompt}|${g.color ?? ""}|${g.image.size}`;

export async function openEdenTryOn(o: EdenOptions): Promise<LiveSession> {
  const [{ createFalClient }, { wma }] = await Promise.all([import("@fal-ai/client"), import("@fal-ai/client/realtime")]);
  const fal = createFalClient({ proxyUrl: "/api/v1/try-on/live" });

  let configured = false;
  let closed = false;
  let lastKey = keyOf(o.garment);
  let resolveConfigured: () => void = () => {};
  let rejectConfigured: (e: Error) => void = () => {};
  const configuredP = new Promise<void>((res, rej) => { resolveConfigured = res; rejectConfigured = rej; });

  // Образец готовим параллельно с подключением: оба шага по несколько секунд
  const anchorP = o.snapshot().then((frame) => fetchAnchor(frame, o.garment.image, o.slug, o.garment.color ?? null));

  const session = fal.realtime.open(wma(LIVE_MODEL), {
    receive: ["video"],
    localStream: o.stream,
    // Сервер модели может «просыпаться» 1–2 минуты (fal отвечает 504, прокси повторяет запрос)
    negotiationTimeoutMs: 150_000,
    onMedia: o.onRemote,
    onData: (raw: unknown) => {
      let m: { type?: string; error?: string; message?: string } = {};
      try { m = typeof raw === "string" ? JSON.parse(raw) : (raw as typeof m); } catch { return; }
      if (m.type === "configured" && !configured) { configured = true; resolveConfigured(); o.onLive(); }
      if (m.type === "error") {
        const msg = m.error ?? m.message ?? "LIVE_ERROR";
        if (!configured) rejectConfigured(new Error(msg)); else if (!closed) o.onFail(msg);
      }
    },
    onError: (e: unknown) => {
      const msg = e instanceof Error ? e.message : typeof e === "object" ? JSON.stringify(e) : String(e);
      if (!configured) rejectConfigured(new Error(msg)); else if (!closed) o.onFail(msg);
    },
  });

  try {
    const [imageUrl] = await Promise.all([anchorP, session.ready]);
    if (closed) throw new Error("closed");
    session.send({ type: "configure", prompt: o.garment.live ?? o.garment.prompt, image_url: imageUrl, enable_prompt_expansion: false });
    await Promise.race([
      configuredP,
      new Promise((_, rej) => setTimeout(() => rej(new Error("LIVE_TIMEOUT")), 60_000)),
    ]);
  } catch (e) {
    closed = true;
    await session.close().catch(() => {});
    throw e;
  }

  return {
    async set(g) {
      const key = keyOf(g);
      if (closed || key === lastKey) return;
      lastKey = key;
      // Другой цвет/вещь: новый образец из текущего кадра и перезапуск генерации без переподключения
      const url = await fetchAnchor(await o.snapshot(), g.image, o.slug, g.color ?? null);
      if (!closed) session.send({ type: "reset", image_url: url, prompt: g.live ?? g.prompt });
    },
    disconnect() {
      closed = true;
      return session.close();
    },
  };
}
