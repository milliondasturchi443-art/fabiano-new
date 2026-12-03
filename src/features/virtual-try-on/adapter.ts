/**
 * Живая виртуальная примерка — Decart Lucy V-TON (realtime, WebRTC).
 *
 * Поток: браузер просит наш /api/v1/try-on/token → сервер с постоянным DECART_API_KEY
 * выпускает короткоживущий клиентский токен → браузер по WebRTC отправляет поток камеры
 * в Decart и получает обратно видео с надетой вещью. Видео нигде не сохраняется.
 *
 * Включение: DECART_API_KEY в env + «Jonli kiyib koʻrish» в админке + у товара есть фото.
 */

export const TRY_ON_MODEL = "lucy-vton-latest";
/** Ограничение длительности одной сессии (оплата посекундная: 60 с ≈ $1.20). */
export const TRY_ON_MAX_SECONDS = 60;

/**
 * Живая примерка через fal.ai без Decart: Eden Live 5B (VAST) — видео в реальном времени по образцу,
 * $0.0035/с. Образец — кадр с камеры, на который FLUX.2 заранее «надел» вещь (/api/v1/try-on/anchor).
 */
export const LIVE_MODEL = "vast/eden-live-5b-video";
/** Eden Live принимает кадр ровно 1280×704. */
export const LIVE_SIZE = { width: 1280, height: 704 } as const;

export function isTryOnSupported(): boolean {
  return typeof window !== "undefined"
    && typeof RTCPeerConnection !== "undefined"
    && Boolean(navigator.mediaDevices?.getUserMedia);
}

export async function fetchTryOnToken(): Promise<string> {
  const res = await fetch("/api/v1/try-on/token", { method: "POST", cache: "no-store" });
  const data = (await res.json().catch(() => ({}))) as { apiKey?: string; error?: string; code?: string };
  if (!res.ok || !data.apiKey) throw new Error(data.code ?? data.error ?? `HTTP_${res.status}`);
  return data.apiKey;
}
