import { prisma } from "@/lib/prisma";
import { assertSameOrigin, clientIp, jsonError } from "@/lib/request-guard";
import { rateLimit } from "@/lib/rate-limit";
import { LIVE_MODEL } from "@/features/virtual-try-on/adapter";

export const dynamic = "force-dynamic";

/**
 * Живая примерка, шаг 2: прокси для @fal-ai/client (proxyUrl) → WMA-мост fal (WebRTC-сигналы Eden Live).
 * Ключ FAL_KEY добавляется здесь и не уходит в браузер. Пропускаются только адреса WMA-моста и только
 * модель Eden Live — чужие модели через наш ключ запустить нельзя. Само видео идёт напрямую по WebRTC.
 */
const TARGET_HEADER = "x-fal-target-url";

function allowedTarget(raw: string | null): URL | null {
  if (!raw) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:") return null;
  if (u.hostname === "wma.fal.run" && /^\/(ice|session)(\/|$)/.test(u.pathname)) return u;
  if (u.hostname === "fal.run" && (u.pathname === `/${LIVE_MODEL}` || u.pathname.startsWith(`/${LIVE_MODEL}/`))) return u;
  return null;
}

async function handle(req: Request) {
  const blocked = assertSameOrigin(req);
  if (blocked) return blocked;
  const falKey = process.env.FAL_KEY;
  if (!falKey) return jsonError("NOT_CONFIGURED", 503);
  const target = allowedTarget(req.headers.get(TARGET_HEADER));
  if (!target) return jsonError("FORBIDDEN_TARGET", 403);

  const body = ["GET", "HEAD"].includes(req.method) ? undefined : await req.arrayBuffer();
  // Новый сеанс: только Eden Live, только когда режим включён в админке, с лимитами (оплата посекундная)
  if (target.hostname === "wma.fal.run" && target.pathname === "/session" && req.method === "POST") {
    let appId = "";
    try { appId = String((JSON.parse(new TextDecoder().decode(body)) as { app_id?: unknown }).app_id ?? ""); } catch { /* не JSON */ }
    if (appId !== LIVE_MODEL) return jsonError("FORBIDDEN_TARGET", 403);
    const settings = await prisma.storeSettings.findUnique({ where: { id: "default" }, select: { tryOnProvider: true } });
    if (settings?.tryOnProvider !== "fal") return jsonError("DISABLED", 503);
    const ip = clientIp(req);
    if (!rateLimit(`tryon-live:${ip}`, 15, 3600).ok || !rateLimit("tryon-live:global", 150, 3600).ok) return jsonError("RATE_LIMITED", 429);
  }

  const isSession = target.hostname === "wma.fal.run" && target.pathname === "/session" && req.method === "POST";
  const started = Date.now();
  try {
    let res: Response;
    let out: ArrayBuffer;
    for (let attempt = 1; ; attempt++) {
      res = await fetch(target, {
        method: req.method,
        headers: {
          Authorization: `Key ${falKey}`,
          "Content-Type": req.headers.get("content-type") || "application/json",
          Accept: req.headers.get("accept") || "application/json",
        },
        body,
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(90_000)]),
      });
      out = await res.arrayBuffer();
      // Нет свободного сервера модели (cold start) — fal отвечает 502/503/504; пробуем ещё, пока браузер ждёт
      const busy = [502, 503, 504].includes(res.status);
      if (!isSession || !busy || req.signal.aborted || Date.now() - started > 100_000) break;
      console.warn("[try-on live] no runner yet, retry", attempt, res.status);
      await new Promise((r) => setTimeout(r, 3000));
    }
    if (!res.ok) console.error("[try-on live] fal", req.method, target.pathname, res.status, new TextDecoder().decode(out).slice(0, 300));
    return new Response(out, { status: res.status, headers: { "Content-Type": res.headers.get("content-type") || "application/json", "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[try-on live] failed", target.pathname, e instanceof Error ? e.message : e);
    return jsonError("UPSTREAM_ERROR", 502);
  }
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const DELETE = handle;
