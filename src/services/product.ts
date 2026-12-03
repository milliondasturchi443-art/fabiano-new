import "server-only";
import { cache } from "react";
import { prisma } from "@/lib/prisma";
import { mediaUrl } from "@/lib/media";
import { cardInclude, localized, toCard, type ProductCardData } from "./catalog";
import type { AppLocale } from "@/i18n/routing";
import type { ColorOption, GalleryImage, VariantOption } from "@/features/product/variants";

export interface SizeGuideTable {
  columns: string[];
  rows: string[][];
  unit?: string;
}

export interface ProductDetail {
  id: string;
  slug: string;
  sku: string;
  brand: string;
  gender: "MEN" | "WOMEN" | "UNISEX";
  name: string;
  description: string;
  material: string | null;
  care: string | null;
  metaTitle: string | null;
  metaDescription: string | null;
  price: string;
  compareAtPrice: string | null;
  currency: string;
  isNew: boolean;
  category: { slug: string; name: string; gender: "MEN" | "WOMEN" | "UNISEX" };
  colors: ColorOption[];
  variants: VariantOption[];
  images: GalleryImage[];
  /** Для живой примерки: отмеченное админом фото (или первое) и описание вещи. */
  tryOnAsset: { url: string | null; prompt: string | null };
  sizeGuide: { name: string; table: SizeGuideTable } | null;
  tryOnEnabled: boolean;
  rating: { average: number; count: number } | null;
}

/** cache(): generateMetadata и страница делят один запрос. */
export const getProductBySlug = cache(async (slug: string, locale: AppLocale): Promise<ProductDetail | null> => {
  const p = await prisma.product.findFirst({
    where: { slug, status: "ACTIVE" },
    include: {
      translations: { where: { locale } },
      category: { include: { translations: { where: { locale }, select: { name: true } } } },
      images: { orderBy: { sortOrder: "asc" }, include: { color: { select: { code: true } } } },
      variants: {
        where: { isActive: true },
        include: { size: true, color: true, inventory: true },
      },
      sizeGuide: true,
    },
  });
  if (!p) return null;
  const t = p.translations[0];
  const name = t?.name ?? p.sku;

  const colors = new Map<string, ColorOption>();
  for (const v of p.variants) colors.set(v.color.code, { code: v.color.code, name: localized(v.color.names, locale), hex: v.color.hex });

  const reviews = await prisma.review.aggregate({
    where: { productId: p.id, status: "APPROVED" },
    _avg: { rating: true },
    _count: true,
  });

  return {
    id: p.id,
    slug: p.slug,
    sku: p.sku,
    brand: p.brand,
    gender: p.gender,
    name,
    description: t?.description ?? "",
    material: t?.material ?? null,
    care: t?.care ?? null,
    metaTitle: t?.metaTitle ?? null,
    metaDescription: t?.metaDescription ?? null,
    price: p.price.toString(),
    compareAtPrice: p.compareAtPrice?.toString() ?? null,
    currency: p.currency,
    isNew: p.isNew,
    category: { slug: p.category.slug, name: p.category.translations[0]?.name ?? p.category.slug, gender: p.category.gender },
    colors: [...colors.values()],
    variants: p.variants.map((v) => ({
      id: v.id,
      sku: v.sku,
      colorCode: v.color.code,
      size: v.size.code,
      sizeOrder: v.size.sortOrder,
      available: v.inventory ? Math.max(0, v.inventory.quantity - v.inventory.reserved) : 0,
      price: (v.priceOverride ?? p.price).toString(),
    })),
    tryOnAsset: {
      url: mediaUrl((p.images.find((i) => i.isTryOnAsset) ?? p.images[0])?.storageKey),
      prompt: p.tryOnPrompt?.trim() || null,
    },
    images: p.images.flatMap((i) => {
      const url = mediaUrl(i.storageKey);
      return url ? [{ url, width: i.width, height: i.height, alt: localized(i.alt, locale) || name, colorCode: i.color?.code ?? null }] : [];
    }),
    sizeGuide: p.sizeGuide ? { name: p.sizeGuide.name, table: p.sizeGuide.table as unknown as SizeGuideTable } : null,
    tryOnEnabled: p.tryOnEnabled,
    rating: reviews._count > 0 && reviews._avg.rating ? { average: Math.round(reviews._avg.rating * 10) / 10, count: reviews._count } : null,
  };
});

export async function getRelatedProducts(product: ProductDetail, locale: AppLocale, take = 4): Promise<ProductCardData[]> {
  const rows = await prisma.product.findMany({
    where: { status: "ACTIVE", id: { not: product.id }, category: { slug: product.category.slug, gender: product.category.gender } },
    orderBy: [{ salesCount: "desc" }, { publishedAt: "desc" }],
    take,
    include: cardInclude(locale),
  });
  return rows.map((r) => toCard(r, locale));
}

/**
 * Живая примерка (Decart Lucy V-TON) доступна, если на сервере задан DECART_API_KEY,
 * в админке включена «Jonli kiyib koʻrish» и у товара есть хотя бы одно фото.
 */
/** Виджет Anywear открывается только на сайтах, зарегистрированных у Anywear (иначе «refused to connect»). */
export function anywearReady(): boolean {
  return process.env.ANYWEAR_ENABLED === "1";
}

/** Включён ли на сайте виджет Anywear (тогда под «Hozir sotib olish» — кнопка, открывающая его окно). */
export async function isAnywearActive(): Promise<boolean> {
  if (!anywearReady()) return false;
  const s = await prisma.storeSettings.findUnique({ where: { id: "default" }, select: { tryOnProvider: true } });
  return s?.tryOnProvider === "anywear";
}

export type TryOnMode = "ar" | "photo" | "live" | "fal" | "tryiton";

/**
 * Какая своя кнопка примерки показывается под «Hozir sotib olish»:
 * "ar" — своя бесплатная AR вживую + AI-фото, "photo" — только по фото (Decart Lucy Image 2, ~$0.01),
 * "live" — живое видео Decart Lucy V-TON ($0.02/с), "fal" — та же живая модель через fal.ai (FAL_KEY, $0.02/с).
 * "tryiton" — живое видео Decart Lucy VTON через TryItOn (TRYITON_API_KEY, 1 кредит = 2 с).
 * В настройках: "ar" | "photo" | "decart" | "fal" | "tryiton" | "anywear" | "off".
 */
export async function isTryOnEnabledFor(product: ProductDetail): Promise<TryOnMode | null> {
  if (product.images.length === 0) return null;
  const s = await prisma.storeSettings.findUnique({ where: { id: "default" }, select: { tryOnProvider: true } });
  const provider = s?.tryOnProvider ?? "ar";
  if (provider === "off" || (provider === "anywear" && anywearReady())) return null;
  // AR работает без ключа (AI-фото рядом показывается только с ключом — см. ProductDetail)
  if (provider === "ar" || provider === "anywear") return "ar";
  if (provider === "fal") return process.env.FAL_KEY ? "fal" : null;
  if (provider === "tryiton") return process.env.TRYITON_API_KEY ? "tryiton" : null;
  if (provider === "photo") return process.env.FAL_KEY || process.env.DECART_API_KEY ? "photo" : null;
  return process.env.DECART_API_KEY ? "live" : null;
}
