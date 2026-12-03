import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { assertSameOrigin, clientIp, jsonError } from "@/lib/request-guard";
import { rateLimit } from "@/lib/rate-limit";
import { TRYITON_MAX_SECONDS } from "@/features/virtual-try-on/adapter";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Живая примерка через TryItOn (tryiton.now, под капотом Decart Lucy VTON).
 * Сервер с TRYITON_API_KEY готовит вещь (POST /live/garments, бесплатно, кэшируется по картинке) и открывает сеанс
 * (POST /live/sessions). Ответ целиком уходит в браузер: в нём только ключи этого сеанса, не наш API-ключ.
 * Дальше браузер (пакет tryiton-live) сам шлёт камеру по WebRTC и платит кредитами: 1 кредит = 2 с видео.
 */
const API = "https://tryiton.now/api/v1";
const MAX_BYTES = 4 * 1024 * 1024;
const OK_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

type Upstream = { ok?: boolean; error?: { name?: string; message?: string }; garment?: { id?: string } };

async function call(path: string, key: string, body: unknown) {
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
  });
  const data = (await res.json().catch(() => ({}))) as Upstream & Record<string, unknown>;
  return { res, data };
}

function fail(where: string, status: number, data: Upstream) {
  const name = data.error?.name ?? "";
  console.error(`[try-on tryiton] ${where}`, status, name, data.error?.message?.slice(0, 300) ?? "");
  if (status === 403) return jsonError("NOT_CONFIGURED", 503);
  if (name === "OutOfCredits") return jsonError("CREDITS", 402);
  if (name === "LiveTryonBusy" || name === "LiveTryonUnavailable" || status === 503) return jsonError("BUSY", 503, { detail: name });
  if (status === 429) return jsonError("RATE_LIMITED", 429);
  return jsonError("UPSTREAM_ERROR", 502, { detail: name });
}

export async function POST(req: Request) {
  const blocked = assertSameOrigin(req);
  if (blocked) return blocked;
  const key = process.env.TRYITON_API_KEY;
  if (!key) return jsonError("NOT_CONFIGURED", 503);
  const settings = await prisma.storeSettings.findUnique({ where: { id: "default" }, select: { tryOnProvider: true } });
  if (settings?.tryOnProvider !== "tryiton") return jsonError("DISABLED", 503);

  const ip = clientIp(req);
  if (!rateLimit(`tryon-tryiton:${ip}`, 20, 3600).ok || !rateLimit("tryon-tryiton:global", 200, 3600).ok) return jsonError("RATE_LIMITED", 429);

  let form: FormData;
  try { form = await req.formData(); } catch { return jsonError("BAD_REQUEST", 400); }
  const g = form.get("garment");
  const garment = g instanceof File && g.size > 0 && g.size <= MAX_BYTES && OK_TYPES.has(g.type) ? g : null;
  const slug = String(form.get("slug") ?? "").slice(0, 200);
  if (!garment || !slug) return jsonError("BAD_REQUEST", 400);

  const product = await prisma.product.findUnique({ where: { slug }, select: { status: true } });
  if (!product || product.status !== "ACTIVE") return jsonError("NOT_FOUND", 404);

  // Один поток на браузер: новый запуск у того же покупателя закрывает его прошлый сеанс (не висит и не тратит кредиты)
  const rawUid = String(form.get("uid") ?? "");
  const uid = /^[A-Za-z0-9._\-@:]{8,100}$/.test(rawUid) ? rawUid : `ip-${createHash("sha256").update(ip).digest("hex").slice(0, 24)}`;
  const origin = req.headers.get("origin") ?? new URL((process.env.APP_URL || process.env.RENDER_EXTERNAL_URL) ?? "http://localhost:3000").origin;

  try {
    const image = `data:${garment.type};base64,${Buffer.from(await garment.arrayBuffer()).toString("base64")}`;
    const prep = await call("/live/garments", key, { garment_image: image });
    const garmentId = prep.data.garment?.id;
    if (!prep.res.ok || !garmentId) return fail("garments", prep.res.status, prep.data);

    const body = { garment_id: garmentId, max_seconds: TRYITON_MAX_SECONDS, end_user_id: uid, allowed_origin: origin };
    let start = await call("/live/sessions", key, body);
    // 409 LiveSessionActive: прошлый сеанс этого покупателя ещё закрывается — документация советует повторить один раз
    if (start.res.status === 409) {
      await new Promise((r) => setTimeout(r, 1500));
      start = await call("/live/sessions", key, body);
    }
    if (!start.res.ok || !start.data.ok) return fail("sessions", start.res.status, start.data);
    return NextResponse.json(start.data, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[try-on tryiton] failed", e instanceof Error ? e.message : e);
    return jsonError(e instanceof Error && e.name === "TimeoutError" ? "TIMEOUT" : "UPSTREAM_ERROR", 504);
  }
}
