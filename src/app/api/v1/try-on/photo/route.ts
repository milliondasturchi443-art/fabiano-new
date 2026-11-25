import { prisma } from "@/lib/prisma";
import { assertSameOrigin, clientIp, jsonError } from "@/lib/request-guard";
import { rateLimit } from "@/lib/rate-limit";
import { tryOnPrompt } from "@/features/virtual-try-on/prompt";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Примерка по фото — Decart Lucy Image 2 (тот же DECART_API_KEY, ~$0.01 за картинку 480p).
 * Браузер присылает фото покупателя и фото вещи (JPEG), текст задания собирается здесь
 * по товару из БД — чужой промпт через наш ключ отправить нельзя. Фото нигде не сохраняются.
 */
const DECART_URL = "https://api.decart.ai/v1/generate/lucy-image-2";
const MAX_BYTES = 6 * 1024 * 1024;
const OK_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

function asImage(v: FormDataEntryValue | null): File | null {
  return v instanceof File && v.size > 0 && v.size <= MAX_BYTES && OK_TYPES.has(v.type) ? v : null;
}

export async function POST(req: Request) {
  const blocked = assertSameOrigin(req);
  if (blocked) return blocked;
  const apiKey = process.env.DECART_API_KEY;
  if (!apiKey) return jsonError("NOT_CONFIGURED", 503);
  const settings = await prisma.storeSettings.findUnique({ where: { id: "default" }, select: { tryOnProvider: true } });
  if (settings?.tryOnProvider === "off") return jsonError("DISABLED", 503);

  const ip = clientIp(req);
  if (!rateLimit(`tryon-photo:h:${ip}`, 8, 3600).ok || !rateLimit(`tryon-photo:d:${ip}`, 20, 86400).ok) return jsonError("RATE_LIMITED", 429);
  if (!rateLimit("tryon-photo:global", 500, 86400).ok) return jsonError("RATE_LIMITED", 429);

  let form: FormData;
  try { form = await req.formData(); } catch { return jsonError("BAD_REQUEST", 400); }
  const person = asImage(form.get("person"));
  const garment = asImage(form.get("garment"));
  const slug = String(form.get("slug") ?? "").slice(0, 200);
  const color = String(form.get("color") ?? "").slice(0, 40) || null;
  if (!person || !garment || !slug) return jsonError("BAD_REQUEST", 400);

  const product = await prisma.product.findUnique({
    where: { slug },
    select: { status: true, tryOnPrompt: true, category: { select: { slug: true } } },
  });
  if (!product || product.status !== "ACTIVE") return jsonError("NOT_FOUND", 404);

  const custom = product.tryOnPrompt?.trim() || null;
  const body = new FormData();
  body.set("prompt", tryOnPrompt(product.category.slug, color, custom));
  body.set("data", person, "person.jpg");
  body.set("reference_image", garment, "garment.jpg");
  body.set("resolution", "480p"); // $0.01 вместо $0.02 — на экране телефона разница почти не видна
  body.set("enhance_prompt", custom ? "false" : "true");

  try {
    const res = await fetch(DECART_URL, { method: "POST", headers: { "x-api-key": apiKey }, body, signal: AbortSignal.timeout(55_000) });
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 400);
      console.error("[try-on photo] decart", res.status, text);
      if (res.status === 402 || /credit|balance|insufficient|quota/i.test(text)) return jsonError("CREDITS", 402);
      if (res.status === 429) return jsonError("RATE_LIMITED", 429);
      return jsonError("UPSTREAM_ERROR", 502);
    }
    const png = await res.arrayBuffer();
    return new Response(png, { headers: { "Content-Type": res.headers.get("content-type") || "image/png", "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[try-on photo] failed", e instanceof Error ? e.message : e);
    return jsonError(e instanceof Error && e.name === "TimeoutError" ? "TIMEOUT" : "UPSTREAM_ERROR", 504);
  }
}
