/**
 * AR-примерка v2: вещь натягивается на тело сеткой в WebGL (всё в браузере, бесплатно).
 *  - торс: поворот/наклон/масштаб по плечам и бёдрам;
 *  - рукава: вершины сбоку от плеч поворачиваются вслед за плечевой костью (skinning);
 *  - голова, шея и кисти рисуются поверх вещи (маска из точек позы, с мягким краем);
 *  - свет с камеры: светлее/темнее там, где светлее/темнее тело; мягкая тень под вещью.
 * Координаты — пиксели экрана (видео уже зеркальное).
 */

export interface Pt { x: number; y: number; visibility?: number }

// ---------- Сглаживание: One Euro filter (меньше дрожания в покое, без задержки в движении) ----------

class OneEuro {
  private x: number | null = null;
  private dx = 0;
  private t = 0;
  constructor(private minCutoff: number, private beta: number, private dCutoff = 1) {}
  private static a(cutoff: number, dt: number) {
    const r = 2 * Math.PI * cutoff * dt;
    return r / (r + 1);
  }
  reset() { this.x = null; }
  filter(v: number, tMs: number): number {
    if (this.x === null) { this.x = v; this.t = tMs; return v; }
    const dt = Math.max(1e-3, (tMs - this.t) / 1000);
    this.t = tMs;
    const d = (v - this.x) / dt;
    this.dx += OneEuro.a(this.dCutoff, dt) * (d - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += OneEuro.a(cutoff, dt) * (v - this.x);
    return this.x;
  }
}

/** Сглаживает все 33 точки позы (в нормализованных координатах 0..1). */
export class PoseSmoother {
  private fx = Array.from({ length: 33 }, () => new OneEuro(1.2, 3.5));
  private fy = Array.from({ length: 33 }, () => new OneEuro(1.2, 3.5));
  private vis = new Array<number>(33).fill(0);
  reset() { this.fx.forEach((f) => f.reset()); this.fy.forEach((f) => f.reset()); this.vis.fill(0); }
  apply(lm: Pt[], tMs: number): Pt[] {
    return lm.map((p, i) => {
      this.vis[i] = this.vis[i]! * 0.6 + (p.visibility ?? 1) * 0.4;
      return { x: this.fx[i]!.filter(p.x, tMs), y: this.fy[i]!.filter(p.y, tMs), visibility: this.vis[i] };
    });
  }
}

// ---------- Модель вещи: размеры, плечи, сетка с весами рукавов ----------

export interface GarmentModel {
  tex: HTMLCanvasElement; // POT-текстура (для мип-карт — мягкая тень)
  w: number;
  h: number;
  /** Плечевые точки вещи (пиксели картинки): L — слева на картинке (правое плечо человека). */
  gl: Pt;
  gr: Pt;
  /** Сетка торса: координаты вершин в пикселях картинки, uv, вырез рукавов (расстояние до края рукава, вес), индексы. */
  gx: Float32Array;
  gy: Float32Array;
  uv: Float32Array;
  cut: Float32Array;
  idx: Uint16Array;
  /** Рукава — отдельные полосы вдоль оси: пиксели картинки, uv, путь вдоль оси, смещение наружу, сторона (+1 лев/-1 прав). */
  sg: Float32Array;
  suv: Float32Array;
  ssa: Float32Array;
  sso: Float32Array;
  sside: Float32Array;
  sidx: Uint16Array;
  /** Начало оси левого/правого рукава у плеча (пиксели картинки) и длина рукава по оси. */
  al: Pt;
  ar: Pt;
  slen: [number, number];
}

const smoothstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

export function buildGarmentModel(src: CanvasImageSource, w: number, h: number): GarmentModel {
  // Анализ альфы на уменьшенной копии
  const k = Math.min(1, 256 / Math.max(w, h));
  const aw = Math.max(8, Math.round(w * k)), ah = Math.max(8, Math.round(h * k));
  const ac = document.createElement("canvas");
  ac.width = aw; ac.height = ah;
  const actx = ac.getContext("2d", { willReadFrequently: true })!;
  actx.drawImage(src, 0, 0, aw, ah);
  const a = actx.getImageData(0, 0, aw, ah).data;
  const alpha = (x: number, y: number) => a[(Math.min(ah - 1, Math.max(0, y)) * aw + Math.min(aw - 1, Math.max(0, x))) * 4 + 3]! / 255;

  const left = new Array<number>(ah).fill(-1), right = new Array<number>(ah).fill(-1);
  let top = ah, bottom = 0;
  for (let y = 0; y < ah; y++) {
    for (let x = 0; x < aw; x++) if (alpha(x, y) > 0.5) { left[y] = x; break; }
    for (let x = aw - 1; x >= 0; x--) if (alpha(x, y) > 0.5) { right[y] = x; break; }
    if (left[y]! >= 0) { top = Math.min(top, y); bottom = Math.max(bottom, y); }
  }
  if (top >= bottom) { top = 0; bottom = ah - 1; }
  const gh = bottom - top + 1;
  // Плечи: строка ~14% высоты вещи; точки — чуть внутрь от краёв (там шов рукава)
  let ys = Math.round(top + gh * 0.14);
  while (ys < bottom && left[ys]! < 0) ys++;
  const span = Math.max(1, right[ys]! - left[ys]!);
  const glx = left[ys]! + span * 0.1, grx = right[ys]! - span * 0.1;
  const gl = { x: glx / k, y: ys / k }, gr = { x: grx / k, y: ys / k };

  // Рукава: ось идёт вдоль внешнего края силуэта от плеча до манжеты (манжета — где край резко уходит внутрь)
  const sleeveW = span * 0.22;
  const cuffOf = (edge: number[], inward: number) => {
    const maxY = Math.min(bottom, ys + Math.round(span * 1.45));
    for (let y = ys + Math.round(span * 0.3); y < maxY; y++) {
      const a0 = edge[y]!, a1 = edge[y + 1]!;
      if (a0 < 0 || a1 < 0) return y;
      if ((a1 - a0) * inward > span * 0.09) return y;
    }
    return maxY;
  };
  const cuffL = cuffOf(left, 1), cuffR = cuffOf(right, -1);
  const axis = (edge: number[], sign: number, cuff: number) => {
    const ax = new Float32Array(ah), arc = new Float32Array(ah);
    for (let y = 0; y < ah; y++) {
      // Сглаженный край (±3 строки), чтобы ось не дёргалась на складках
      let sum = 0, n = 0;
      for (let d = -3; d <= 3; d++) { const yy = Math.min(cuff, Math.max(ys, y + d)); if (edge[yy]! >= 0) { sum += edge[yy]!; n++; } }
      ax[y] = (n ? sum / n : edge[ys]!) + (sign * sleeveW) / 2;
    }
    for (let y = ys + 1; y < ah; y++) arc[y] = arc[y - 1]! + (y <= cuff ? Math.hypot(1, ax[y]! - ax[y - 1]!) : 1);
    return { ax, arc };
  };
  const axL = axis(left, 1, cuffL), axR = axis(right, -1, cuffR);
  const mid = (gl.x + gr.x) / 2 * k;

  // Сетка торса NX×NY по всей картинке; ячейки без ткани пропускаем. Рукава из неё вырезаются в шейдере (cut).
  const NX = 32, NY = 44;
  const hw = sleeveW * 0.5, edge = span * 0.025;
  const gx = new Float32Array((NX + 1) * (NY + 1)), gy = new Float32Array(gx.length);
  const uv = new Float32Array(gx.length * 2), cut = new Float32Array(gx.length * 2);
  for (let j = 0; j <= NY; j++) {
    for (let i = 0; i <= NX; i++) {
      const v = j * (NX + 1) + i;
      const x = (i / NX) * w, y = (j / NY) * h;
      gx[v] = x; gy[v] = y;
      uv[v * 2] = i / NX; uv[v * 2 + 1] = j / NY;
      const xx = x * k, yy = y * k;
      const isL = xx < mid;
      const A = isL ? axL : axR, cuff = isL ? cuffL : cuffR;
      const row = Math.min(ah - 1, Math.max(ys, Math.round(yy)));
      const o = isL ? A.ax[row]! - xx : xx - A.ax[row]!; // наружу от оси — плюс
      const wTB = smoothstep(ys - span * 0.01, ys + span * 0.03, yy) * (1 - smoothstep(cuff, cuff + span * 0.03, yy));
      cut[v * 2] = (-o - hw) / edge; // <0 — внутри рукава
      cut[v * 2 + 1] = wTB;
    }
  }
  const tris: number[] = [];
  for (let j = 0; j < NY; j++) {
    for (let i = 0; i < NX; i++) {
      const x0 = Math.floor((i / NX) * aw), x1 = Math.ceil(((i + 1) / NX) * aw);
      const y0 = Math.floor((j / NY) * ah), y1 = Math.ceil(((j + 1) / NY) * ah);
      let any = false;
      for (let y = y0; y <= y1 && !any; y += 2) for (let x = x0; x <= x1 && !any; x += 2) if (alpha(x, y) > 0.02) any = true;
      if (!any) continue;
      const v = j * (NX + 1) + i;
      tris.push(v, v + 1, v + NX + 1, v + 1, v + NX + 2, v + NX + 1);
    }
  }

  // Полосы рукавов: NS сечений от плеча (чуть выше шва) до манжеты, по 5 точек поперёк (снаружи → внутрь)
  const NS = 30, NC = 5;
  const sg: number[] = [], suv: number[] = [], ssa: number[] = [], sso: number[] = [], sside: number[] = [], sidx: number[] = [];
  for (const [A, cuff, sd] of [[axL, cuffL, 1], [axR, cuffR, -1]] as const) {
    const base = sside.length;
    const y0 = ys - span * 0.05, y1 = cuff + span * 0.02;
    for (let q = 0; q <= NS; q++) {
      const yy = y0 + ((y1 - y0) * q) / NS;
      const row = Math.min(ah - 1, Math.max(ys, Math.round(yy)));
      for (let c = 0; c < NC; c++) {
        const o = hw * 1.04 * (1 - (2 * c) / (NC - 1)); // +hw … -hw
        const xx = sd > 0 ? A.ax[row]! - o : A.ax[row]! + o;
        sg.push(xx / k, yy / k);
        suv.push(Math.min(1, Math.max(0, xx / k / w)), Math.min(1, Math.max(0, yy / k / h)));
        ssa.push((A.arc[row]! + Math.min(0, yy - ys)) / k);
        sso.push(o / k);
        sside.push(sd);
      }
    }
    for (let q = 0; q < NS; q++) for (let c = 0; c < NC - 1; c++) {
      const v = base + q * NC + c;
      sidx.push(v, v + 1, v + NC, v + 1, v + NC + 1, v + NC);
    }
  }

  // POT-текстура: мип-карты дают дешёвую размытую альфу для тени
  const tex = document.createElement("canvas");
  tex.width = 1024; tex.height = 1024;
  tex.getContext("2d")!.drawImage(src, 0, 0, 1024, 1024);
  const al = { x: axL.ax[ys]! / k, y: ys / k }, ar = { x: axR.ax[ys]! / k, y: ys / k };
  return {
    tex, w, h, gl, gr, gx, gy, uv, cut, idx: new Uint16Array(tris),
    sg: new Float32Array(sg), suv: new Float32Array(suv), ssa: new Float32Array(ssa), sso: new Float32Array(sso),
    sside: new Float32Array(sside), sidx: new Uint16Array(sidx), al, ar,
    slen: [axL.arc[cuffL]! / k, axR.arc[cuffR]! / k],
  };
}

// ---------- Посадка на тело ----------

const NOSE = 0, L_EAR = 7, R_EAR = 8, L_SH = 11, R_SH = 12, L_EL = 13, R_EL = 14, L_WR = 15, R_WR = 16;
const L_PINKY = 17, R_PINKY = 18, L_INDEX = 19, R_INDEX = 20, L_HIP = 23, R_HIP = 24;

const seen = (p: Pt | undefined, min = 0.5): p is Pt => !!p && (p.visibility ?? 1) >= min;
const len = (x: number, y: number) => Math.hypot(x, y);

export interface Fit {
  /** Позиции вершин торса и полос рукавов (пиксели экрана). */
  pos: Float32Array;
  spos: Float32Array;
  /** Маски поверх вещи: голова (эллипс), шея (капсула), кисти (круги). */
  head: [number, number, number, number];
  neck: [number, number, number, number];
  neckR: number;
  hands: [number, number, number, number];
  handR: [number, number];
  /** Сдвиг тени (пиксели). */
  shadow: [number, number];
  /** Прямоугольник торса для средней яркости. */
  torso: [number, number, number, number];
}

export type TopSlot = "top" | "outer" | "dress";

/**
 * pts — точки позы в пикселях экрана (зеркально: правое плечо человека — слева на экране).
 * null — плеч не видно.
 */
export type P3 = { x: number; y: number; z: number };
/** Состояние посадки между кадрами: сглаженный поворот корпуса. */
export type FitState = { sinY: number };

/**
 * opts.world — 3D-точки позы (метры, MediaPipe worldLandmarks): по ним считаем поворот корпуса,
 * чтобы боком вещь сужалась, но не укорачивалась и сдвигалась к груди.
 * opts.size — множитель размера: >1 свободнее/длиннее (размер больше вашего), <1 теснее.
 */
export function fitTop(
  m: GarmentModel, slot: TopSlot, pts: Pt[], out?: Float32Array, view?: { w: number; h: number },
  opts?: { world?: P3[]; size?: number; state?: FitState },
): Fit | null {
  // Экранные стороны берём по x, а не по индексу: видео зеркальное, и «правое плечо» MediaPipe оказывается справа на экране
  const flip = (pts[R_SH]?.x ?? 0) > (pts[L_SH]?.x ?? 0);
  const side = (r: number, l: number) => (flip ? l : r);
  const pl = pts[side(R_SH, L_SH)], pr = pts[side(L_SH, R_SH)]; // экран: левое/правое плечо
  if (!seen(pl, 0.65) || !seen(pr, 0.65)) return null;
  const sw = len(pr.x - pl.x, pr.y - pl.y);
  if (sw < 10) return null;
  const ux = (pr.x - pl.x) / sw, uy = (pr.y - pl.y) / sw;
  // Слишком близко к камере / плечи за краем / нелепый наклон — не рисуем (лучше подсказка «отойдите», чем мусор)
  if (view) {
    const inX = (p: Pt) => p.x > view.w * 0.02 && p.x < view.w * 0.98;
    if (!inX(pl) || !inX(pr) || pl.y > view.h * 0.9 || pr.y > view.h * 0.9 || sw > view.w * 0.78) return null;
  }
  if (Math.abs(uy) > 0.6 || ux < 0.2) return null;
  // «Вниз» по телу: перпендикуляр к плечам, с наклоном к бёдрам, если они видны
  let vx = -uy, vy = ux;
  const hl = pts[side(R_HIP, L_HIP)], hr = pts[side(L_HIP, R_HIP)];
  if (seen(hl, 0.45) && seen(hr, 0.45)) {
    const tx = (hl.x + hr.x) / 2 - (pl.x + pr.x) / 2, ty = (hl.y + hr.y) / 2 - (pl.y + pr.y) / 2;
    const tl = len(tx, ty);
    if (tl > sw * 0.4) {
      vx = vx * 0.35 + (tx / tl) * 0.65; vy = vy * 0.35 + (ty / tl) * 0.65;
      const n = len(vx, vy); vx /= n; vy /= n;
    }
  }
  // Поворот корпуса: синус угла между линией плеч и плоскостью экрана (по глубине z)
  let sinY = 0;
  const w = opts?.world;
  const iL = side(R_SH, L_SH), iR = side(L_SH, R_SH);
  if (w && w[iL] && w[iR]) {
    const dx = w[iR]!.x - w[iL]!.x, dy = w[iR]!.y - w[iL]!.y, dz = w[iR]!.z - w[iL]!.z;
    const l3 = Math.hypot(dx, dy, dz);
    if (l3 > 1e-4) sinY = Math.max(-0.92, Math.min(0.92, dz / l3));
  }
  if (opts?.state) { sinY = opts.state.sinY + (sinY - opts.state.sinY) * 0.35; opts.state.sinY = sinY; }
  const cosY = Math.max(0.4, Math.sqrt(1 - sinY * sinY));
  const trueSw = sw / cosY;

  const expand = slot === "outer" ? 1.16 : slot === "dress" ? 1.05 : 1.09;
  const gsw = len(m.gr.x - m.gl.x, m.gr.y - m.gl.y);
  const k = Math.max(0.8, Math.min(1.3, opts?.size ?? 1));
  // По вертикали — настоящий масштаб тела, по горизонтали — проекция корпуса (плечи + толщина тела боком)
  const sV = (trueSw * expand * k) / gsw;
  const sH = sV * Math.min(1, cosY + 0.42 * Math.abs(sinY));
  // Шов плеча чуть выше точки сустава
  const lift = sw * 0.06;
  // Боком грудь (и застёжка) смещается к той стороне, куда человек повернулся
  const shift = trueSw * 0.2 * sinY;
  const cx = (pl.x + pr.x) / 2 - vx * lift + ux * shift, cy = (pl.y + pr.y) / 2 - vy * lift + uy * shift;
  const gmx = (m.gl.x + m.gr.x) / 2, gmy = (m.gl.y + m.gr.y) / 2;

  const T = (gxv: number, gyv: number): [number, number] => {
    const dx = (gxv - gmx) * sH, dy = (gyv - gmy) * sV;
    return [cx + ux * dx + vx * dy, cy + uy * dx + vy * dy];
  };

  // Рука на экране: от оси рукава у плеча → локоть → кисть. Рукав «наматывается» на эту ломаную.
  const arm = (aG: Pt, el: Pt | undefined, wr: Pt | undefined) => {
    if (!seen(el, 0.5)) return null;
    const [x0, y0] = T(aG.x, aG.y);
    let d1x = el.x - x0, d1y = el.y - y0;
    const l1 = len(d1x, d1y);
    if (l1 < sw * 0.15) return null;
    d1x /= l1; d1y /= l1;
    let d2x = d1x, d2y = d1y, l2 = l1 * 0.95;
    if (seen(wr, 0.4)) {
      const ex = wr.x - el.x, ey = wr.y - el.y, lw = len(ex, ey);
      if (lw > sw * 0.1) { d2x = ex / lw; d2y = ey / lw; l2 = lw; }
    }
    return { x0, y0, x1: el.x, y1: el.y, d1x, d1y, l1, d2x, d2y, l2 };
  };
  const armL = arm(m.al, pts[side(R_EL, L_EL)], pts[side(R_WR, L_WR)]);
  const armR = arm(m.ar, pts[side(L_EL, R_EL)], pts[side(L_WR, R_WR)]);
  const bend = sw * 0.18; // зона плавного сгиба у локтя
  const onArm = (A: NonNullable<typeof armL>, S: number, L: number, outSign: number): [number, number] => {
    let px: number, py: number;
    if (S <= A.l1) { px = A.x0 + A.d1x * S; py = A.y0 + A.d1y * S; }
    else { const r = S - A.l1; px = A.x1 + A.d2x * r; py = A.y1 + A.d2y * r; }
    const b = smoothstep(A.l1 - bend, A.l1 + bend, S);
    let dx = A.d1x + (A.d2x - A.d1x) * b, dy = A.d1y + (A.d2y - A.d1y) * b;
    const dl = len(dx, dy) || 1; dx /= dl; dy /= dl;
    // Наружу: для левого рукава (-dy, dx), для правого (dy, -dx)
    return [px - outSign * dy * L, py + outSign * dx * L];
  };

  const n = m.gx.length;
  const pos = out && out.length === n * 2 ? out : new Float32Array(n * 2);
  for (let v = 0; v < n; v++) {
    const [x, y] = T(m.gx[v]!, m.gy[v]!);
    pos[v * 2] = x; pos[v * 2 + 1] = y;
  }
  // Рукава: на руку (плечо → локоть → кисть); руки не видно — висят как на фото
  const ns = m.sside.length;
  const spos = new Float32Array(ns * 2);
  for (let v = 0; v < ns; v++) {
    const sd = m.sside[v]!;
    const A = sd > 0 ? armL : armR;
    let S = m.ssa[v]! * sV;
    if (A) {
      // Длинный рукав кончается на запястье (рука на экране может быть короче/длиннее из-за ракурса); короткий — как есть
      const nat = (sd > 0 ? m.slen[0] : m.slen[1]) * sV, armLen = A.l1 + A.l2;
      if (nat > armLen * 0.7) S *= (armLen * 1.03) / nat;
    }
    const [x, y] = A ? onArm(A, S, m.sso[v]! * sH, sd) : T(m.sg[v * 2]!, m.sg[v * 2 + 1]!);
    spos[v * 2] = x; spos[v * 2 + 1] = y;
  }

  // Голова: по ушам (или носу), шея — до основания шеи
  const el = pts[L_EAR], er = pts[R_EAR], nose = pts[NOSE];
  let head: Fit["head"] = [-1e4, -1e4, 1, 1];
  let neck: Fit["neck"] = [-1e4, -1e4, -1e4, -1e4];
  let neckR = 1;
  if (seen(el, 0.4) && seen(er, 0.4)) {
    const e = Math.max(len(el.x - er.x, el.y - er.y), sw * 0.32);
    const hx = (el.x + er.x) / 2 - vx * e * 0.12, hy = (el.y + er.y) / 2 - vy * e * 0.12;
    head = [hx, hy, e * 0.72, e * 1.0];
    const nbx = (pl.x + pr.x) / 2 - vx * sw * 0.1, nby = (pl.y + pr.y) / 2 - vy * sw * 0.1;
    neck = [hx, hy, nbx, nby];
    neckR = e * 0.36;
  } else if (seen(nose, 0.5)) {
    const e = sw * 0.4;
    head = [nose.x, nose.y - e * 0.15, e * 0.75, e * 1.0];
  }
  // Кисти: центр ладони, радиус по длине кисти
  const hand = (wrist?: Pt, index?: Pt, pinky?: Pt): [number, number, number] => {
    if (!seen(wrist, 0.5) || !seen(index, 0.4)) return [-1e4, -1e4, 1];
    const px = seen(pinky, 0.4) ? pinky.x : index.x, py = seen(pinky, 0.4) ? pinky.y : index.y;
    const hx = (wrist.x + index.x + px) / 3, hy = (wrist.y + index.y + py) / 3;
    return [hx, hy, Math.max(sw * 0.12, len(index.x - wrist.x, index.y - wrist.y) * 1.25)];
  };
  const h1 = hand(pts[L_WR], pts[L_INDEX], pts[L_PINKY]);
  const h2 = hand(pts[R_WR], pts[R_INDEX], pts[R_PINKY]);

  // Торс для средней яркости: от плеч вниз на 1.1 ширины плеч
  const tx0 = Math.min(pl.x, pr.x), tx1 = Math.max(pl.x, pr.x);
  const ty0 = Math.min(pl.y, pr.y), ty1 = ty0 + sw * 1.1;
  return {
    pos,
    spos,
    head,
    neck,
    neckR,
    hands: [h1[0], h1[1], h2[0], h2[1]],
    handR: [h1[2], h2[2]],
    shadow: [vx * sw * 0.025, vy * sw * 0.035],
    torso: [tx0, ty0, tx1, ty1],
  };
}

// ---------- WebGL ----------

const VS = `
attribute vec2 a_pos;
attribute vec2 a_uv;
attribute vec2 a_cut;
uniform vec2 u_vres;
uniform vec2 u_off;
varying vec2 v_uv;
varying vec2 v_scr;
varying vec2 v_cut;
void main() {
  vec2 p = a_pos + u_off;
  v_uv = a_uv;
  v_cut = a_cut;
  v_scr = p;
  gl_Position = vec4(p.x / u_vres.x * 2.0 - 1.0, 1.0 - p.y / u_vres.y * 2.0, 0.0, 1.0);
}`;

const FS = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 v_uv;
varying vec2 v_scr;
varying vec2 v_cut;
uniform sampler2D u_tex;
uniform sampler2D u_light;
uniform vec2 u_res;
uniform float u_lavg;
uniform float u_shadow;
uniform vec4 u_head;
uniform vec4 u_neck;
uniform float u_neckR;
uniform vec4 u_hands;
uniform vec2 u_handR;
float capsule(vec2 p, vec2 a, vec2 b, float r) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1.0), 0.0, 1.0);
  return length(pa - ba * h) / r;
}
void main() {
  float m = 1.0 - smoothstep(0.8, 1.0, length((v_scr - u_head.xy) / u_head.zw));
  m = max(m, 1.0 - smoothstep(0.7, 1.0, capsule(v_scr, u_neck.xy, u_neck.zw, u_neckR)));
  m = max(m, 1.0 - smoothstep(0.65, 1.0, length(v_scr - u_hands.xy) / u_handR.x));
  m = max(m, 1.0 - smoothstep(0.65, 1.0, length(v_scr - u_hands.zw) / u_handR.y));
  // Торс: место рукава вырезано (рукав рисуется отдельной полосой по руке)
  m = max(m, v_cut.y * (1.0 - smoothstep(-1.0, 1.0, v_cut.x)));
  if (u_shadow > 0.5) {
    float sa = texture2D(u_tex, v_uv, 4.0).a * 0.1 * (1.0 - m);
    gl_FragColor = vec4(0.0, 0.0, 0.0, sa);
    return;
  }
  vec4 g = texture2D(u_tex, v_uv);
  if (g.a < 0.004) discard;
  float L = dot(texture2D(u_light, v_scr / u_res).rgb, vec3(0.299, 0.587, 0.114));
  // Свет с камеры — только лёгкая общая подстройка: иначе тёмная одежда/фон под вещью дают на ней «тени»
  float shade = clamp(1.0 + (L - u_lavg) * 0.3, 0.92, 1.06);
  float k = 1.0 - m;
  gl_FragColor = vec4(g.rgb * shade * k, g.a * k);
}`;

export class ArRenderer {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext;
  private prog: WebGLProgram;
  private posBuf: WebGLBuffer;
  private uvBuf: WebGLBuffer;
  private cutBuf: WebGLBuffer;
  private sposBuf: WebGLBuffer;
  private suvBuf: WebGLBuffer;
  private sidxBuf: WebGLBuffer;
  private scount = 0;
  private idxBuf: WebGLBuffer;
  private tex: WebGLTexture;
  private light: WebGLTexture;
  private lightCanvas = document.createElement("canvas");
  private lightCtx: CanvasRenderingContext2D;
  private count = 0;
  private lavg = 0.5;
  private frame = 0;
  private loc: Record<string, WebGLUniformLocation | null> = {};

  constructor() {
    this.canvas = document.createElement("canvas");
    const gl = this.canvas.getContext("webgl", { premultipliedAlpha: true, alpha: true, antialias: true });
    if (!gl) throw new Error("WEBGL_UNAVAILABLE");
    this.gl = gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`SHADER: ${gl.getShaderInfoLog(s)}`);
      return s;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`LINK: ${gl.getProgramInfoLog(p)}`);
    this.prog = p;
    for (const n of ["u_vres", "u_res", "u_off", "u_tex", "u_light", "u_lavg", "u_shadow", "u_head", "u_neck", "u_neckR", "u_hands", "u_handR"]) this.loc[n] = gl.getUniformLocation(p, n);
    this.posBuf = gl.createBuffer()!;
    this.uvBuf = gl.createBuffer()!;
    this.cutBuf = gl.createBuffer()!;
    this.sposBuf = gl.createBuffer()!;
    this.suvBuf = gl.createBuffer()!;
    this.sidxBuf = gl.createBuffer()!;
    this.idxBuf = gl.createBuffer()!;
    this.tex = gl.createTexture()!;
    this.light = gl.createTexture()!;
    this.lightCanvas.width = 128; this.lightCanvas.height = 72;
    this.lightCtx = this.lightCanvas.getContext("2d", { willReadFrequently: true })!;
  }

  setGarment(m: GarmentModel) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, m.uv, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.cutBuf);
    gl.bufferData(gl.ARRAY_BUFFER, m.cut, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.suvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, m.suv, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.sidxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, m.sidx, gl.STATIC_DRAW);
    this.scount = m.sidx.length;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, m.idx, gl.STATIC_DRAW);
    this.count = m.idx.length;
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, m.tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, this.light);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /** frame — 2D-холст с уже нарисованным (зеркальным) видео; поверх него и рисуется вещь. */
  render(frame: HTMLCanvasElement, fit: Fit) {
    const gl = this.gl;
    const W = frame.width, H = frame.height;
    if (this.canvas.width !== W || this.canvas.height !== H) { this.canvas.width = W; this.canvas.height = H; }

    // Свет: уменьшенный кадр (размытие даром) + средняя яркость торса раз в 8 кадров
    this.lightCtx.drawImage(frame, 0, 0, 128, 72);
    if (this.frame++ % 8 === 0) {
      const [x0, y0, x1, y1] = fit.torso;
      const sx = Math.max(0, Math.floor((x0 / W) * 128)), sy = Math.max(0, Math.floor((y0 / H) * 72));
      const ex = Math.min(128, Math.ceil((x1 / W) * 128)), ey = Math.min(72, Math.ceil((y1 / H) * 72));
      if (ex - sx > 1 && ey - sy > 1) {
        const d = this.lightCtx.getImageData(sx, sy, ex - sx, ey - sy).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += (0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!) / 255;
        this.lavg = this.lavg * 0.5 + (sum / (d.length / 4)) * 0.5;
      }
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.light);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.lightCanvas);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);

    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.prog);

    const aPos = gl.getAttribLocation(this.prog, "a_pos");
    const aUv = gl.getAttribLocation(this.prog, "a_uv");
    const aCut = gl.getAttribLocation(this.prog, "a_cut");
    const bind = (loc: number, buf: WebGLBuffer, size: number, data?: Float32Array) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      if (data) gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
    };

    const L = this.loc;
    gl.uniform2f(L.u_vres!, W, H);
    gl.uniform2f(L.u_res!, W, H);
    gl.uniform1i(L.u_tex!, 0);
    gl.uniform1i(L.u_light!, 1);
    gl.uniform1f(L.u_lavg!, this.lavg);
    gl.uniform4f(L.u_head!, ...fit.head);
    gl.uniform4f(L.u_neck!, ...fit.neck);
    gl.uniform1f(L.u_neckR!, fit.neckR);
    gl.uniform4f(L.u_hands!, ...fit.hands);
    gl.uniform2f(L.u_handR!, ...fit.handR);

    // Торс (с вырезом под рукава) и полосы рукавов; сначала мягкая тень от обоих, потом сама ткань
    const torso = (posData?: Float32Array) => {
      bind(aPos, this.posBuf, 2, posData);
      bind(aUv, this.uvBuf, 2);
      bind(aCut, this.cutBuf, 2);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
      gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_SHORT, 0);
    };
    const sleeves = (posData?: Float32Array) => {
      if (!this.scount) return;
      bind(aPos, this.sposBuf, 2, posData);
      bind(aUv, this.suvBuf, 2);
      gl.disableVertexAttribArray(aCut);
      gl.vertexAttrib2f(aCut, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.sidxBuf);
      gl.drawElements(gl.TRIANGLES, this.scount, gl.UNSIGNED_SHORT, 0);
    };
    gl.uniform1f(L.u_shadow!, 1);
    gl.uniform2f(L.u_off!, ...fit.shadow);
    torso(fit.pos);
    sleeves(fit.spos);
    gl.uniform1f(L.u_shadow!, 0);
    gl.uniform2f(L.u_off!, 0, 0);
    torso();
    sleeves();

    frame.getContext("2d")!.drawImage(this.canvas, 0, 0);
  }

  dispose() {
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
