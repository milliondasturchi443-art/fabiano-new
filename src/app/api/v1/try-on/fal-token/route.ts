import { prisma } from "@/lib/prisma";
import { assertSameOrigin, clientIp, jsonError } from "@/lib/request-guard";
import { rateLimit } from "@/lib/rate-limit";
import { FAL_TRY_ON_MODEL } from "@/features/virtual-try-on/adapter";

export const dynamic = "force-dynamic";

/**
 * Короткоживущий токен fal.ai для живой примерки (Decart Lucy через fal, $0.02/с).
 * Постоянный FAL_KEY остаётся на сервере; токен годится только для одной модели и живёт 2 минуты.
 * Выдаётся, только когда в админке выбрана «Jonli video (fal.ai)».
 */
const TOKEN_SECONDS = 120;

export async function POST(req: Request) {
  const blocked = assertSameOrigin(req);
  if (blocked) return blocked;
  const falKey = process.env.FAL_KEY;
  if (!falKey) return jsonError("NOT_CONFIGURED", 503);
  const settings = await prisma.storeSettings.findUnique({ where: { id: "default" }, select: { tryOnProvider: true } });
  if (settings?.tryOnProvider !== "fal") return jsonError("DISABLED", 503);

  const ip = clientIp(req);
  if (!rateLimit(`tryon-fal:${ip}`, 15, 3600).ok || !rateLimit("tryon-fal:global", 120, 3600).ok) return jsonError("RATE_LIMITED", 429);

  // "decart/lucy-2-6/realtime" → alias "lucy-2-6" (так же делает getTemporaryAuthToken в @fal-ai/client)
  const alias = FAL_TRY_ON_MODEL.split("/")[1];
  try {
    const res = await fetch("https://rest.fal.ai/tokens/", {
      method: "POST",
      headers: { Authorization: `Key ${falKey}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ allowed_apps: [alias], token_expiration: TOKEN_SECONDS }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) {
      console.error("[try-on fal] token", res.status, text.slice(0, 300));
      if (res.status === 402 || /balance|credit|locked|quota/i.test(text)) return jsonError("CREDITS", 402);
      return jsonError("UPSTREAM_ERROR", 502);
    }
    let token: unknown = text;
    try { token = JSON.parse(text); } catch { /* уже строка */ }
    if (token && typeof token === "object" && "detail" in token) token = (token as { detail: unknown }).detail;
    if (typeof token !== "string" || !token) return jsonError("UPSTREAM_ERROR", 502);
    return new Response(token, { headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[try-on fal] token failed", e instanceof Error ? e.message : e);
    return jsonError("UPSTREAM_ERROR", 502);
  }
}
