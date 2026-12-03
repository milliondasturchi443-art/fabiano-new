import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { assertSameOrigin, clientIp, jsonError } from "@/lib/request-guard";
import { rateLimit } from "@/lib/rate-limit";
import { anchorPrompt } from "@/features/virtual-try-on/prompt";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Живая примерка, шаг 1: «опорный кадр». Кадр с камеры + фото вещи → FLUX.2 [klein] 9B edit (fal.ai, ~5 с,
 * ~$0.01) надевает вещь на человека, не трогая лицо, позу и фон. Ссылку на картинку (fal CDN) браузер
 * отдаёт Eden Live как образец, и дальше видео идёт уже в этой вещи. Фото не сохраняются у нас.
 */
const EDIT_URL = "https://fal.run/fal-ai/flux-2/klein/9b/edit";
const MAX_BYTES = 4 * 1024 * 1024;
const OK_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

function asImage(v: FormDataEntryValue | null): File | null {
  return v instanceof File && v.size > 0 && v.size <= MAX_BYTES && OK_TYPES.has(v.type) ? v : null;
}
async function dataUri(f: File): Promise<string> {
  return `data:${f.type};base64,${Buffer.from(await f.arrayBuffer()).toString("base64")}`;
}

export async function POST(req: Request) {
  const blocked = assertSameOrigin(req);
  if (blocked) return blocked;
  const falKey = process.env.FAL_KEY;
  if (!falKey) return jsonError("NOT_CONFIGURED", 503);
  const settings = await prisma.storeSettings.findUnique({ where: { id: "default" }, select: { tryOnProvider: true } });
  if (settings?.tryOnProvider !== "fal") return jsonError("DISABLED", 503);

  const ip = clientIp(req);
  if (!rateLimit(`tryon-anchor:${ip}`, 30, 3600).ok || !rateLimit("tryon-anchor:global", 300, 3600).ok) return jsonError("RATE_LIMITED", 429);

  let form: FormData;
  try { form = await req.formData(); } catch { return jsonError("BAD_REQUEST", 400); }
  const frame = asImage(form.get("frame"));
  const garment = asImage(form.get("garment"));
  const slug = String(form.get("slug") ?? "").slice(0, 200);
  const color = String(form.get("color") ?? "").slice(0, 40) || null;
  const width = Math.min(1600, Math.max(256, Number(form.get("width")) || 1280));
  const height = Math.min(1600, Math.max(256, Number(form.get("height")) || 704));
  if (!frame || !garment || !slug) return jsonError("BAD_REQUEST", 400);

  const product = await prisma.product.findUnique({
    where: { slug },
    select: { status: true, tryOnPrompt: true, category: { select: { slug: true } } },
  });
  if (!product || product.status !== "ACTIVE") return jsonError("NOT_FOUND", 404);

  try {
    const res = await fetch(EDIT_URL, {
      method: "POST",
      headers: { Authorization: `Key ${falKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: anchorPrompt(product.category.slug, color, product.tryOnPrompt),
        image_urls: [await dataUri(frame), await dataUri(garment)],
        image_size: { width, height },
        num_images: 1,
        output_format: "jpeg",
      }),
      signal: AbortSignal.timeout(50_000),
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 400);
      console.error("[try-on anchor] fal", res.status, text);
      if (res.status === 402 || /balance|credit|locked|quota/i.test(text)) return jsonError("CREDITS", 402);
      if (res.status === 429) return jsonError("RATE_LIMITED", 429);
      return jsonError("UPSTREAM_ERROR", 502);
    }
    const data = (await res.json()) as { images?: { url?: string }[] };
    const url = data.images?.[0]?.url;
    if (!url || !/^https:\/\//.test(url)) return jsonError("UPSTREAM_ERROR", 502);
    return NextResponse.json({ url }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[try-on anchor] failed", e instanceof Error ? e.message : e);
    return jsonError(e instanceof Error && e.name === "TimeoutError" ? "TIMEOUT" : "UPSTREAM_ERROR", 504);
  }
}
