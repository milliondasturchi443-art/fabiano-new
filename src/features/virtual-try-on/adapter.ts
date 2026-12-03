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
 * Тот же Decart Lucy, но через fal.ai (свой аккаунт и оплата, $0.02/с, ключ FAL_KEY).
 * Lucy 2.6 — WebRTC: камера уходит напрямую в Decart, fal только передаёт сигналы.
 */
export const FAL_TRY_ON_MODEL = "decart/lucy-2-6/realtime";

export async function fetchFalToken(): Promise<string> {
  const res = await fetch("/api/v1/try-on/fal-token", { method: "POST", cache: "no-store" });
  const text = await res.text();
  if (!res.ok) {
    let code = `HTTP_${res.status}`;
    try { const d = JSON.parse(text) as { code?: string; error?: string }; code = d.code ?? d.error ?? code; } catch { /* не JSON */ }
    throw new Error(code);
  }
  return text;
}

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
