import { NextResponse } from "next/server";
import sharp from "sharp";
import { prisma } from "@/lib/prisma";
import { mediaUrl } from "@/lib/media";
import { assertSameOrigin, clientIp, jsonError } from "@/lib/request-guard";
import { rateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Вещь без фона для бесплатной AR-примерки.
 * Один раз на товар: Decart Lucy Image 2 перерисовывает вещь «плоско, спереди, на белом фоне» (~$0.02),
 * sharp делает белый фон прозрачным и обрезает края, PNG сохраняется в MediaFile → Product.arImageKey.
 * Дальше AR работает в браузере покупателя бесплатно. Без ключа/кредитов — { url: null }, и браузер
 * сам вырезает фон из исходного фото (хорошо выходит только на однотонном фоне).
 */
const DECART_URL = "https://api.decart.ai/v1/generate/lucy-image-2";
const ITEM: Record<string, string> = {
  "t-shirts": "t-shirt", tops: "top", shirts: "shirt", hoodies: "hoodie", sweatshirts: "sweatshirt",
  jackets: "jacket", dresses: "dress", pants: "trousers", jeans: "jeans", shorts: "shorts", skirts: "skirt",
};
const pending = new Map<string, Promise<string | null>>();

export async function POST(req: Request) {
  const blocked = assertSameOrigin(req);
  if (blocked) return blocked;
  const ip = clientIp(req);
  if (!rateLimit(`ar-asset:${ip}`, 60, 3600).ok) return jsonError("RATE_LIMITED", 429);

  const { slug } = (await req.json().catch(() => ({}))) as { slug?: string };
  if (!slug || typeof slug !== "string" || slug.length > 200) return jsonError("BAD_REQUEST", 400);

  const product = await prisma.product.findUnique({
    where: { slug },
    select: {
      id: true, status: true, arImageKey: true,
      category: { select: { slug: true } },
      images: { orderBy: { sortOrder: "asc" }, select: { storageKey: true, isTryOnAsset: true } },
    },
  });
  if (!product || product.status !== "ACTIVE") return jsonError("NOT_FOUND", 404);
  if (product.arImageKey) return NextResponse.json({ url: mediaUrl(product.arImageKey), cutout: true });

  const source = (product.images.find((i) => i.isTryOnAsset) ?? product.images[0])?.storageKey;
  if (!source) return jsonError("NOT_FOUND", 404);
  if (!process.env.DECART_API_KEY || !rateLimit("ar-asset:gen", 60, 3600).ok) {
    return NextResponse.json({ url: mediaUrl(source), cutout: false });
  }

  let job = pending.get(product.id);
  if (!job) {
    job = makeCutout(product.id, source, ITEM[product.category.slug] ?? "garment").finally(() => pending.delete(product.id));
    pending.set(product.id, job);
  }
  const key = await job;
  return NextResponse.json(key ? { url: mediaUrl(key), cutout: true } : { url: mediaUrl(source), cutout: false });
}

async function readSource(storageKey: string): Promise<Buffer | null> {
  if (storageKey.startsWith("db:")) {
    const f = await prisma.mediaFile.findUnique({ where: { id: storageKey.slice(3) }, select: { data: true } });
    return f ? Buffer.from(f.data) : null;
  }
  const url = mediaUrl(storageKey);
  if (!url) return null;
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
}

async function makeCutout(productId: string, storageKey: string, item: string): Promise<string | null> {
  try {
    const src = await readSource(storageKey);
    if (!src) return null;
    const jpeg = await sharp(src).rotate().resize({ width: 1024, height: 1024, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" }).jpeg({ quality: 90 }).toBuffer();

    const body = new FormData();
    body.set("prompt", `Product photo of only the ${item} from this image: front view, laid flat and symmetrical, centered, fully visible with both sleeves, on a plain pure white background. Remove the person, head, hands, hanger, mannequin, tags and everything else. Keep the exact color, fabric texture, pattern, print and details.`);
    body.set("data", new Blob([new Uint8Array(jpeg)], { type: "image/jpeg" }), "garment.jpg");
    body.set("resolution", "720p");
    body.set("enhance_prompt", "false");
    const res = await fetch(DECART_URL, {
      method: "POST",
      headers: { "x-api-key": process.env.DECART_API_KEY! },
      body,
      signal: AbortSignal.timeout(55_000),
    });
    if (!res.ok) {
      console.error("[ar-asset] decart", res.status, (await res.text().catch(() => "")).slice(0, 300));
      return null;
    }
    const png = await whiteToTransparent(Buffer.from(await res.arrayBuffer()));
    if (!png) return null;
    const meta = await sharp(png).metadata();
    const row = await prisma.mediaFile.create({
      data: { mime: "image/png", width: meta.width ?? 0, height: meta.height ?? 0, size: png.length, data: new Uint8Array(png) },
      select: { id: true },
    });
    const key = `db:${row.id}`;
    await prisma.product.update({ where: { id: productId }, data: { arImageKey: key } });
    return key;
  } catch (e) {
    console.error("[ar-asset] failed", e instanceof Error ? e.message : e);
    return null;
  }
}

/** Белый фон, связанный с краями картинки, → прозрачный (заливка от краёв, чтобы не дырявить белые принты). */
async function whiteToTransparent(input: Buffer): Promise<Buffer | null> {
  const { data, info } = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  const n = w * h;
  const bg = new Uint8Array(n);
  const isWhite = (i: number) => {
    const o = i * 4;
    const r = data[o]!, g = data[o + 1]!, b = data[o + 2]!;
    return Math.min(r, g, b) > 225 && Math.max(r, g, b) - Math.min(r, g, b) < 28;
  };
  const stack: number[] = [];
  for (let x = 0; x < w; x++) { stack.push(x, (h - 1) * w + x); }
  for (let y = 0; y < h; y++) { stack.push(y * w, y * w + w - 1); }
  while (stack.length) {
    const i = stack.pop()!;
    if (bg[i] || !isWhite(i)) continue;
    bg[i] = 1;
    const x = i % w;
    if (x > 0) stack.push(i - 1);
    if (x < w - 1) stack.push(i + 1);
    if (i >= w) stack.push(i - w);
    if (i < n - w) stack.push(i + w);
  }
  let kept = 0;
  for (let i = 0; i < n; i++) {
    if (bg[i]) data[i * 4 + 3] = 0;
    else kept++;
  }
  // Пусто или почти вся картинка — вырезать не получилось
  if (kept < n * 0.04 || kept > n * 0.97) return null;
  return sharp(data, { raw: { width: w, height: h, channels: 4 } })
    .trim({ threshold: 1 })
    .png({ compressionLevel: 9 })
    .toBuffer();
}
