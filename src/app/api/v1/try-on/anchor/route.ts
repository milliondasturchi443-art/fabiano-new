import { NextResponse } from "next/server";
import sharp from "sharp";
import { prisma } from "@/lib/prisma";
import { assertSameOrigin, clientIp, jsonError } from "@/lib/request-guard";
import { rateLimit } from "@/lib/rate-limit";
import { anchorPrompt } from "@/features/virtual-try-on/prompt";
import { fashn, FashnError } from "@/features/virtual-try-on/fashn";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Живая примерка, шаг 1: «опорный кадр». Кадр с камеры + фото вещи → FASHN v1.6 (специализированная модель
 * примерки, ~$0.075, ~5–10 с): меняет только одежду, лицо остаётся настоящим — Eden Live держит это лицо в видео.
 * FASHN работает в кадре 2:3, поэтому горизонтальный кадр дополняется полями до 2:3, а результат обрезается обратно.
 * Параллельно считается запасной FLUX.2 [klein] 9B edit (~5 с, ~$0.01) — на случай, если FASHN не успел. Фото у нас не сохраняются.
 */
/** Eden принимает образец data URI до ~45 КБ (поле до 60000 символов). */
const ANCHOR_MAX_BYTES = 43_000;

async function toSmallJpeg(img: sharp.Sharp, width: number, height: number): Promise<string> {
  for (const [w, q] of [[width, 80], [width, 68], [width, 56], [Math.round(width * 0.8), 60], [Math.round(width * 0.65), 60]] as const) {
    const buf = await img.clone().resize(w, Math.round((w * height) / width), { fit: "fill" }).jpeg({ quality: q, mozjpeg: true }).toBuffer();
    if (buf.length <= ANCHOR_MAX_BYTES) return `data:image/jpeg;base64,${buf.toString("base64")}`;
  }
  throw new Error("ANCHOR_TOO_BIG");
}

/** Кадр W×H → поля до 2:3 → FASHN → обратно W×H. */
async function fashnAnchor(falKey: string, frame: Buffer, garmentUri: string, categorySlug: string, width: number, height: number) {
  // Шире 2:3 — поля сверху/снизу, уже — по бокам
  let pw = width;
  let ph = height;
  if (width / height > 2 / 3) ph = Math.round(width * 1.5);
  else pw = Math.round((height * 2) / 3);
  const padTop = Math.floor((ph - height) / 2);
  const padLeft = Math.floor((pw - width) / 2);
  const padded = await sharp(frame)
    .resize(width, height, { fit: "fill" })
    .extend({ top: padTop, bottom: ph - height - padTop, left: padLeft, right: pw - width - padLeft, background: "#7f7f7f" })
    .jpeg({ quality: 92 })
    .toBuffer();
  const out = await fashn(falKey, {
    model: `data:image/jpeg;base64,${padded.toString("base64")}`,
    garment: garmentUri,
    categorySlug,
    mode: "performance",
    timeoutMs: 25_000,
  });
  const meta = await sharp(out.bytes).metadata();
  const k = (meta.width ?? pw) / pw;
  const box = {
    left: Math.max(0, Math.round(padLeft * k)),
    top: Math.max(0, Math.round(padTop * k)),
    width: Math.min(meta.width ?? pw, Math.round(width * k)),
    height: Math.min(meta.height ?? ph, Math.round(height * k)),
  };
  return toSmallJpeg(sharp(out.bytes).extract(box), width, height);
}
const EDIT_URL = "https://fal.run/fal-ai/flux-2/klein/9b/edit";
const MAX_BYTES = 4 * 1024 * 1024;
const OK_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

function asImage(v: FormDataEntryValue | null): File | null {
  return v instanceof File && v.size > 0 && v.size <= MAX_BYTES && OK_TYPES.has(v.type) ? v : null;
}
async function dataUri(f: File): Promise<string> {
  return `data:${f.type};base64,${Buffer.from(await f.arrayBuffer()).toString("base64")}`;
}

/** Запасной образец: FLUX.2 [klein] 9B edit — ссылка на картинку fal CDN. Ошибки: CREDITS / RATE_LIMITED / UPSTREAM_ERROR. */
async function fluxAnchor(falKey: string, frame: Buffer, garmentUri: string, prompt: string, width: number, height: number): Promise<string> {
  const res = await fetch(EDIT_URL, {
    method: "POST",
    headers: { Authorization: `Key ${falKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt,
      image_urls: [`data:image/jpeg;base64,${frame.toString("base64")}`, garmentUri],
      image_size: { width, height },
      num_images: 1,
      output_format: "jpeg",
    }),
    signal: AbortSignal.timeout(50_000),
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 400);
    console.error("[try-on anchor] fal", res.status, text);
    if (res.status === 402 || /balance|credit|locked|quota/i.test(text)) throw new Error("CREDITS");
    if (res.status === 429) throw new Error("RATE_LIMITED");
    throw new Error("UPSTREAM_ERROR");
  }
  const data = (await res.json()) as { images?: { url?: string }[] };
  const url = data.images?.[0]?.url;
  if (!url || !/^https:\/\//.test(url)) throw new Error("UPSTREAM_ERROR");
  return url;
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

  const garmentUri = await dataUri(garment);
  const frameBuf = Buffer.from(await frame.arrayBuffer());
  // FASHN (лицо не трогает) и FLUX.2 (быстрый запасной) — параллельно: берём FASHN, если он успел
  const fluxP = fluxAnchor(falKey, frameBuf, garmentUri, anchorPrompt(product.category.slug, color, product.tryOnPrompt), width, height);
  fluxP.catch(() => {});
  try {
    const url = await fashnAnchor(falKey, frameBuf, garmentUri, product.category.slug, width, height);
    return NextResponse.json({ url, model: "fashn" }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    const body = e instanceof FashnError ? e.body : "";
    console.warn("[try-on anchor] FASHN failed, using FLUX.2", e instanceof FashnError ? e.status : "", e instanceof Error ? e.message.slice(0, 200) : e);
    if (e instanceof FashnError && (e.status === 402 || /balance|credit|locked|quota/i.test(body))) return jsonError("CREDITS", 402);
  }
  try {
    const url = await fluxP;
    return NextResponse.json({ url, model: "flux" }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    const code = e instanceof Error ? e.message : "UPSTREAM_ERROR";
    console.error("[try-on anchor] FLUX.2 failed", code);
    if (code === "CREDITS") return jsonError("CREDITS", 402);
    if (code === "RATE_LIMITED") return jsonError("RATE_LIMITED", 429);
    return jsonError(e instanceof Error && e.name === "TimeoutError" ? "TIMEOUT" : "UPSTREAM_ERROR", 504);
  }
}
