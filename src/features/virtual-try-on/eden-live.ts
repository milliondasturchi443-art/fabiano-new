/**
 * Живая примерка через fal.ai: Eden Live 14B (VAST), WebRTC через WMA-мост fal.
 *
 * 1. Кадр с камеры + фото вещи → /api/v1/try-on/anchor → FASHN «надевает» вещь (лицо не трогает) → образец.
 * 2. fal.realtime.open(wma(...)) с камерой; запросы к fal идут через наш прокси /api/v1/try-on/live (ключ там).
 * 3. Сразу configure { живой кадр как есть } — иначе Eden 14B сам выбирает стиль (например, аниме).
 * 4. Образец готов → reset { image_url: образец } → «reset_applied» → показываем видео уже в этой вещи.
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
  snapshot: (quality?: number) => Promise<Blob>;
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

/** Кадр с камеры как data URI до ~43 КБ (лимит Eden для image_url). */
async function frameUri(snapshot: (quality?: number) => Promise<Blob>): Promise<string> {
  for (const q of [0.7, 0.55, 0.42, 0.3]) {
    const b = await snapshot(q);
    if (b.size <= 43_000) {
      return await new Promise<string>((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(String(r.result));
        r.onerror = () => rej(r.error ?? new Error("FRAME_READ"));
        r.readAsDataURL(b);
      });
    }
  }
  throw new Error("FRAME_TOO_BIG");
}

/** Пока вещь «надевается»: Eden сразу рисует человека как есть (иначе 14B сам выбирает стиль, например аниме). */
const BASE_PROMPT = "Photorealistic webcam video of the same real person, same face, same hair, same clothes, same background, natural lighting.";

function deadline<T>(p: Promise<T>, ms: number, code: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(code)), ms))]);
}

export async function openEdenTryOn(o: EdenOptions): Promise<LiveSession> {
  const [{ createFalClient }, { wma }] = await Promise.all([import("@fal-ai/client"), import("@fal-ai/client/realtime")]);
  const fal = createFalClient({ proxyUrl: "/api/v1/try-on/live" });

  let live = false;
  let closed = false;
  let lastKey = keyOf(o.garment);
  // Ждём два ответа модели: «configured» (принят живой кадр) и «reset_applied» (надета вещь)
  const waiters: Record<"configured" | "reset_applied", { res: () => void; rej: (e: Error) => void } | null> = { configured: null, reset_applied: null };
  const waitFor = (type: "configured" | "reset_applied") => new Promise<void>((res, rej) => { waiters[type] = { res, rej }; });
  const configuredP = waitFor("configured");
  let pendingError: Error | null = null;
  const failAll = (e: Error) => {
    pendingError = e;
    waiters.configured?.rej(e);
    waiters.reset_applied?.rej(e);
  };

  // Образец с вещью и живой кадр готовим параллельно с подключением
  const anchorP = o.snapshot().then((frame) => fetchAnchor(frame, o.garment.image, o.slug, o.garment.color ?? null));
  anchorP.catch(() => {});
  const baseP = frameUri(o.snapshot);
  baseP.catch(() => {});

  const session = fal.realtime.open(wma(LIVE_MODEL), {
    receive: ["video"],
    localStream: o.stream,
    // Сервер модели может «просыпаться» 1–2 минуты (fal отвечает 504, прокси повторяет запрос)
    negotiationTimeoutMs: 150_000,
    onMedia: o.onRemote,
    onData: (raw: unknown) => {
      let m: { type?: string; error?: string; message?: string } = {};
      try { m = typeof raw === "string" ? JSON.parse(raw) : (raw as typeof m); } catch { return; }
      if (m.type === "configured" || m.type === "reset_applied") { waiters[m.type]?.res(); return; }
      if (m.type === "error") {
        const msg = m.error ?? m.message ?? "LIVE_ERROR";
        // Модель успела настроиться сама — не страшно: наш образец всё равно придёт через reset
        if (/already configured/i.test(msg)) { waiters.configured?.res(); return; }
        if (!live) failAll(new Error(msg)); else if (!closed) o.onFail(msg);
      }
    },
    onError: (e: unknown) => {
      const msg = e instanceof Error ? e.message : typeof e === "object" ? JSON.stringify(e) : String(e);
      if (!live) failAll(new Error(msg)); else if (!closed) o.onFail(msg);
    },
  });

  try {
    await session.ready;
    if (closed) throw new Error("closed");
    // 1) Сразу — живой кадр как есть, чтобы модель не выбрала стиль сама
    session.send({ type: "configure", prompt: BASE_PROMPT, image_url: await baseP, enable_prompt_expansion: false });
    await deadline(configuredP, 60_000, "LIVE_TIMEOUT");
    // 2) Как только готов образец с вещью — перезапуск генерации уже в ней
    const imageUrl = await anchorP;
    if (closed) throw new Error("closed");
    if (pendingError) throw pendingError;
    const appliedP = waitFor("reset_applied");
    session.send({ type: "reset", image_url: imageUrl, prompt: o.garment.live ?? o.garment.prompt });
    // Если модель не подтвердила — всё равно показываем: reset уже отправлен
    await deadline(appliedP, 20_000, "RESET_TIMEOUT").catch((e: Error) => { if (e.message !== "RESET_TIMEOUT") throw e; });
    live = true;
    o.onLive();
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
