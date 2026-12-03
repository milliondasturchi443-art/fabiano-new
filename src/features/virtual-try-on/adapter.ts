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
/** TryItOn: 1 кредит = 2 с; 20 с = 10 кредитов — тариф Plus (50 кредитов) даёт ~5 показов. */
export const TRYITON_MAX_SECONDS = 20;

/**
 * Живая примерка через fal.ai без Decart: Eden Live 14B (VAST) — видео в реальном времени по образцу,
 * $0.01/с (старшая модель; 5B заметно искажала лицо). Образец — кадр с камеры, на который FLUX.2 заранее «надел» вещь (/api/v1/try-on/anchor).
 */
export const LIVE_MODEL = "vast/eden-live-14b-video";
/** Eden Live 14B принимает кадр ровно 832×480 (16 к/с). */
export const LIVE_SIZE = { width: 832, height: 480 } as const;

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
