/**
 * Живая примерка через fal.ai: Decart Lucy (WebRTC) + готовое расширение lucyRealtime из @fal-ai/client.
 * fal передаёт только сигналы WebRTC, видео камеры идёт напрямую в Decart и обратно.
 * Токен — короткоживущий, с нашего /api/v1/try-on/fal-token (FAL_KEY остаётся на сервере).
 */
import { FAL_TRY_ON_MODEL, fetchFalToken } from "./adapter";

export interface GarmentState { prompt: string; image: Blob; enhance: boolean }

export interface LiveSession {
  set(state: GarmentState): Promise<unknown> | unknown;
  disconnect(): Promise<unknown> | unknown;
}

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error("IMAGE_READ"));
    r.readAsDataURL(blob);
  });
}

async function toInput(g: GarmentState) {
  return { prompt: g.prompt, reference_image_url: await toDataUrl(g.image), enable_prompt_expansion: g.enhance };
}

const keyOf = (g: GarmentState) => `${g.prompt}|${g.image.size}`;

export async function openFalTryOn(opts: {
  stream: MediaStream;
  garment: GarmentState;
  onRemote: (stream: MediaStream) => void;
  /** Ошибка уже идущей сессии (ошибки подключения бросаются из самой функции). */
  onFail: (message: string) => void;
}): Promise<LiveSession> {
  const [{ fal }, { lucyRealtime }] = await Promise.all([import("@fal-ai/client"), import("@fal-ai/client/realtime/lucy")]);
  let live = false;
  let closed = false;
  let lastKey = keyOf(opts.garment);

  const handle = fal.realtime.open(lucyRealtime({ endpoints: [FAL_TRY_ON_MODEL] }), {
    endpointId: FAL_TRY_ON_MODEL,
    input: await toInput(opts.garment),
    localStream: opts.stream,
    tokenProvider: () => fetchFalToken(),
    tokenExpirationSeconds: 110,
    negotiationTimeoutMs: 30_000,
    onMedia: opts.onRemote,
    onError: (e) => {
      if (live && !closed) opts.onFail(e instanceof Error ? e.message : typeof e === "object" ? JSON.stringify(e) : String(e));
    },
  });

  try {
    await handle.ready;
  } catch (e) {
    closed = true;
    await handle.close().catch(() => {});
    throw e;
  }
  live = true;

  return {
    async set(g) {
      const key = keyOf(g);
      if (closed || key === lastKey) return;
      lastKey = key;
      handle.send(await toInput(g));
    },
    disconnect() {
      closed = true;
      return handle.close();
    },
  };
}
