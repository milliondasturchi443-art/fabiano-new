import "server-only";

/**
 * FASHN v1.6 на fal.ai — специализированная модель примерки: меняет только одежду, лицо/позу/фон не трогает.
 * $0.075 за картинку. Работает в кадре 2:3 (выход 864×1296).
 */
export const FASHN_URL = "https://fal.run/fal-ai/fashn/tryon/v1.6";

export const FASHN_CATEGORY: Record<string, "tops" | "bottoms" | "one-pieces"> = {
  "t-shirts": "tops", tops: "tops", shirts: "tops", hoodies: "tops", sweatshirts: "tops", jackets: "tops",
  pants: "bottoms", jeans: "bottoms", shorts: "bottoms", skirts: "bottoms",
  dresses: "one-pieces",
};

export type FashnMode = "performance" | "balanced" | "quality";

export class FashnError extends Error {
  constructor(readonly status: number, readonly body: string) {
    super(`FASHN ${status}: ${body.slice(0, 200)}`);
    this.name = "FashnError";
  }
}

/** Картинку из ответа fal (data URI при sync_mode или ссылка на CDN) — в байты. */
async function outputBytes(url: string): Promise<Buffer> {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
  if (m) return m[2] ? Buffer.from(m[3] ?? "", "base64") : Buffer.from(decodeURIComponent(m[3] ?? ""));
  const img = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!img.ok) throw new FashnError(502, `image ${img.status}`);
  return Buffer.from(await img.arrayBuffer());
}

/** Человек (data URI) + вещь (data URI) → JPEG с надетой вещью. Бросает FashnError / TimeoutError. */
export async function fashn(
  falKey: string,
  o: { model: string; garment: string; categorySlug: string; mode: FashnMode; timeoutMs: number },
): Promise<{ bytes: Buffer; type: string }> {
  const res = await fetch(FASHN_URL, {
    method: "POST",
    headers: { Authorization: `Key ${falKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model_image: o.model,
      garment_image: o.garment,
      category: FASHN_CATEGORY[o.categorySlug] ?? "auto",
      garment_photo_type: "auto",
      mode: o.mode,
      output_format: "jpeg",
      sync_mode: true,
    }),
    signal: AbortSignal.timeout(o.timeoutMs),
  });
  if (!res.ok) throw new FashnError(res.status, await res.text().catch(() => ""));
  const data = (await res.json()) as { images?: { url?: string; content_type?: string }[] };
  const url = data.images?.[0]?.url;
  if (!url) throw new FashnError(502, "no image");
  return { bytes: await outputBytes(url), type: data.images?.[0]?.content_type || "image/jpeg" };
}
