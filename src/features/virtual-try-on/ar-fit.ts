/**
 * Посадка вещи на тело для AR-примерки (без нейросети-генератора, всё в браузере).
 * На вход — точки позы MediaPipe (0..1) уже в координатах экрана (с учётом зеркала),
 * на выход — где и под каким углом рисовать картинку вещи.
 */

export interface Pt { x: number; y: number; visibility?: number }

export type ArSlot = "top" | "outer" | "dress" | "bottom" | "shorts";

const SLOT_BY_CATEGORY: Record<string, ArSlot> = {
  "t-shirts": "top", tops: "top", shirts: "top", sweatshirts: "top",
  hoodies: "outer", jackets: "outer",
  dresses: "dress",
  pants: "bottom", jeans: "bottom",
  shorts: "shorts", skirts: "shorts",
};

/** Для обуви и аксессуаров AR не подходит — там остаётся AI-примерка по фото. */
export function arSlotFor(categorySlug: string): ArSlot | null {
  return SLOT_BY_CATEGORY[categorySlug] ?? null;
}

export interface Placement {
  cx: number; // центр верхнего края вещи
  top: number;
  width: number;
  height: number;
  angle: number; // радианы
}

const L_SHOULDER = 11, R_SHOULDER = 12, L_HIP = 23, R_HIP = 24, L_KNEE = 25, R_KNEE = 26, L_ANKLE = 27, R_ANKLE = 28;

const seen = (p: Pt | undefined, min = 0.5): p is Pt => !!p && (p.visibility ?? 1) >= min;
const mid = (a: Pt, b: Pt): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
/** Угол линии между двумя точками слева направо по экрану (видео зеркальное — по индексам стороны путаются). */
const lineAngle = (a: Pt, b: Pt) => (a.x <= b.x ? Math.atan2(b.y - a.y, b.x - a.x) : Math.atan2(a.y - b.y, a.x - b.x));

/**
 * pts — точки в пикселях экрана; aspect — высота/ширина картинки вещи.
 * null — нужных частей тела не видно (подсказываем отойти дальше).
 */
export function fitGarment(slot: ArSlot, pts: Pt[], aspect: number): Placement | null {
  const ls = pts[L_SHOULDER], rs = pts[R_SHOULDER], lh = pts[L_HIP], rh = pts[R_HIP];

  if (slot === "top" || slot === "outer" || slot === "dress") {
    if (!seen(ls) || !seen(rs)) return null;
    const sm = mid(ls, rs);
    const sw = dist(ls, rs);
    if (sw < 8) return null;
    const angle = lineAngle(ls, rs);
    const widthK = slot === "outer" ? 2.05 : slot === "dress" ? 1.75 : 1.85;
    const width = sw * widthK;
    let height = width * aspect;
    if (seen(lh, 0.4) && seen(rh, 0.4)) {
      // Длина по телу: от шеи до бёдер (платье — до колен/ниже), но без сильного искажения картинки
      const hm = mid(lh, rh);
      const torso = dist(sm, hm);
      let want = torso * (slot === "dress" ? 2.1 : slot === "outer" ? 1.32 : 1.22) + sw * 0.2;
      const lk = pts[L_KNEE], rk = pts[R_KNEE];
      if (slot === "dress" && seen(lk, 0.4) && seen(rk, 0.4)) want = dist(sm, mid(lk, rk)) * 1.12 + sw * 0.2;
      height = Math.min(Math.max(want, height * 0.8), height * 1.25);
    }
    return { cx: sm.x, top: sm.y - sw * 0.2, width, height, angle };
  }

  // Низ: от талии
  if (!seen(lh, 0.4) || !seen(rh, 0.4)) return null;
  const hm = mid(lh, rh);
  const hw = dist(lh, rh);
  if (hw < 6) return null;
  const angle = lineAngle(lh, rh);
  const width = hw * (slot === "shorts" ? 2.5 : 2.3);
  let height = width * aspect;
  const lk = pts[L_KNEE], rk = pts[R_KNEE], la = pts[L_ANKLE], ra = pts[R_ANKLE];
  if (slot === "bottom" && seen(la, 0.4) && seen(ra, 0.4)) {
    height = Math.min(Math.max(dist(hm, mid(la, ra)) * 1.12, height * 0.8), height * 1.25);
  } else if (slot === "shorts" && seen(lk, 0.4) && seen(rk, 0.4)) {
    height = Math.min(Math.max(dist(hm, mid(lk, rk)) * 0.75, height * 0.8), height * 1.25);
  }
  return { cx: hm.x, top: hm.y - hw * 0.35, width, height, angle };
}

/** Сглаживание, чтобы вещь не дрожала (k — доля нового кадра). */
export function smooth(prev: Placement | null, next: Placement, k = 0.45): Placement {
  if (!prev) return next;
  const lerp = (a: number, b: number) => a + (b - a) * k;
  let da = next.angle - prev.angle;
  if (da > Math.PI) da -= 2 * Math.PI;
  if (da < -Math.PI) da += 2 * Math.PI;
  return {
    cx: lerp(prev.cx, next.cx),
    top: lerp(prev.top, next.top),
    width: lerp(prev.width, next.width),
    height: lerp(prev.height, next.height),
    angle: prev.angle + da * k,
  };
}
