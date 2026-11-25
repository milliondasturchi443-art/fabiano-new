import { test } from "node:test";
import assert from "node:assert/strict";
import { arSlotFor, fitGarment, smooth, type Pt } from "../../src/features/virtual-try-on/ar-fit";

function body(): Pt[] {
  const pts: Pt[] = Array.from({ length: 33 }, () => ({ x: 0, y: 0, visibility: 0 }));
  // экран 1000x1000, зеркало: левое плечо человека справа
  pts[11] = { x: 600, y: 300, visibility: 0.99 };
  pts[12] = { x: 400, y: 300, visibility: 0.99 };
  pts[23] = { x: 570, y: 600, visibility: 0.9 };
  pts[24] = { x: 430, y: 600, visibility: 0.9 };
  pts[25] = { x: 570, y: 800, visibility: 0.9 };
  pts[26] = { x: 430, y: 800, visibility: 0.9 };
  pts[27] = { x: 570, y: 980, visibility: 0.9 };
  pts[28] = { x: 430, y: 980, visibility: 0.9 };
  return pts;
}

test("AR: slots by category, shoes not supported", () => {
  assert.equal(arSlotFor("jackets"), "outer");
  assert.equal(arSlotFor("jeans"), "bottom");
  assert.equal(arSlotFor("shoes"), null);
});

test("AR: top is centred on shoulders, upright, wider than shoulders, reaches hips", () => {
  const p = fitGarment("top", body(), 1.2)!;
  assert.equal(p.cx, 500);
  assert.ok(Math.abs(p.angle) < 1e-9);
  assert.ok(p.width > 200 && p.width < 450);
  assert.ok(p.top < 300);
  assert.ok(p.top + p.height > 600, "covers torso to the hips");
});

test("AR: tilted shoulders rotate the garment", () => {
  const pts = body();
  pts[11] = { x: 600, y: 340, visibility: 1 };
  assert.ok(fitGarment("top", pts, 1.2)!.angle > 0.1);
});

test("AR: no shoulders → null (ask to step back); trousers anchor at hips and reach ankles", () => {
  const pts = body();
  pts[11] = { x: 0, y: 0, visibility: 0.1 };
  assert.equal(fitGarment("top", pts, 1.2), null);
  const b = fitGarment("bottom", body(), 1.6)!;
  assert.ok(b.top < 600 && b.top + b.height > 900);
});

test("AR: smoothing moves part of the way", () => {
  const a = { cx: 0, top: 0, width: 100, height: 100, angle: 0 };
  const b = { cx: 100, top: 100, width: 200, height: 200, angle: 0.2 };
  const s = smooth(a, b, 0.5);
  assert.equal(s.cx, 50);
  assert.ok(Math.abs(s.angle - 0.1) < 1e-9);
});
