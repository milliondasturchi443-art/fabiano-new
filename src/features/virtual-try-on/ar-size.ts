/**
 * Подбор размера по камере (приблизительно). Масштаб — расстояние между глазами (у взрослых ~6.3 см):
 * ширина плеч в пикселях / между глазами в пикселях × 6.3 = ширина плеч в см. Берём медиану по анфас-кадрам.
 */
type P = { x: number; y: number; visibility?: number };

const L_EYE = 2, R_EYE = 5, L_SH = 11, R_SH = 12;
const IPD_CM = 6.3;
const LETTERS = ["XS", "S", "M", "L", "XL", "XXL", "XXXL"] as const;
/** Ширина плеч (по костям, см) → буквенный размер; точки MediaPipe чуть внутри края плеча (~0.9). */
const LIMITS = [35, 37.5, 40, 42.5, 45, 47.5];
/** Буква → российский/европейский числовой размер одежды */
const NUMERIC: Record<string, number> = { XS: 44, S: 46, M: 48, L: 50, XL: 52, XXL: 54, XXXL: 56 };

const norm = (s: string) => {
  const u = s.trim().toUpperCase().replace(/\s+/g, "");
  if (u === "2XL") return "XXL";
  if (u === "3XL") return "XXXL";
  return u;
};
const seen = (p: P | undefined, v: number) => !!p && (p.visibility ?? 1) >= v;

/** Буква → ближайший размер из списка товара (буквенный или числовой). null — у товара нет понятной сетки. */
export function matchSize(sizes: string[], letter: string): string | null {
  if (!sizes.length) return null;
  const li = LETTERS.indexOf(letter as (typeof LETTERS)[number]);
  const letters = sizes.map((s) => ({ s, i: LETTERS.indexOf(norm(s) as (typeof LETTERS)[number]) })).filter((x) => x.i >= 0);
  if (letters.length) return letters.reduce((a, b) => (Math.abs(b.i - li) < Math.abs(a.i - li) ? b : a)).s;
  const nums = sizes.map((s) => ({ s, n: Number(s.replace(",", ".")) })).filter((x) => Number.isFinite(x.n) && x.n >= 38 && x.n <= 64);
  const want = NUMERIC[letter];
  if (nums.length && want) return nums.reduce((a, b) => (Math.abs(b.n - want) < Math.abs(a.n - want) ? b : a)).s;
  return null;
}

export class SizeMeter {
  private r: number[] = [];
  constructor(private sizes: string[]) {}
  /** pts — точки позы в пикселях экрана; sinY — поворот корпуса. Возвращает рекомендованный размер товара или null. */
  add(pts: P[], sinY: number): string | null {
    if (!this.sizes.length) return null;
    const le = pts[L_EYE], re = pts[R_EYE], ls = pts[L_SH], rs = pts[R_SH];
    if (Math.abs(sinY) < 0.3 && seen(le, 0.6) && seen(re, 0.6) && seen(ls, 0.7) && seen(rs, 0.7)) {
      const ipd = Math.hypot(le!.x - re!.x, le!.y - re!.y);
      const sw = Math.hypot(ls!.x - rs!.x, ls!.y - rs!.y) / Math.sqrt(1 - sinY * sinY);
      if (ipd > 6) {
        this.r.push(sw / ipd);
        if (this.r.length > 120) this.r.shift();
      }
    }
    if (this.r.length < 25) return null;
    const med = [...this.r].sort((a, b) => a - b)[this.r.length >> 1]!;
    const cm = (med * IPD_CM) / 0.9;
    let i = LIMITS.findIndex((l) => cm < l);
    if (i < 0) i = LIMITS.length;
    return matchSize(this.sizes, LETTERS[i]!);
  }
}

/** Множитель посадки: размер больше рекомендованного — свободнее и длиннее, меньше — теснее. */
export function sizeFitFactor(sizes: string[], size: string | null, rec: string | null): number {
  if (!size || sizes.length < 2) return 1;
  const i = sizes.indexOf(size);
  if (i < 0) return 1;
  const base = rec && sizes.includes(rec) ? sizes.indexOf(rec) : Math.floor((sizes.length - 1) / 2);
  return Math.max(0.84, Math.min(1.24, 1 + 0.06 * (i - base)));
}
