import { prisma } from "@/lib/prisma";
import { localized } from "@/services/catalog";
import { requireAdmin } from "@/features/admin/guard";
import { savePaymentDeliveryAction } from "@/features/admin/site-actions";
import { setTryOnProviderAction } from "@/features/admin/store-actions";
import { SaveForm } from "@/components/admin/ui";

export const metadata = { title: "Toʻlov va yetkazish" };

function Switch({ name, on, label }: { name: string; on: boolean; label: string }) {
  return (
    <label style={{ position: "relative", flex: "none" }}>
      <input type="checkbox" className="swc" name={name} defaultChecked={on} aria-label={label} />
      <span className="sw" />
    </label>
  );
}

export default async function AdminSettings() {
  await requireAdmin("*");
  const [s, deliveries, payments] = await Promise.all([
    prisma.storeSettings.findUnique({ where: { id: "default" } }),
    prisma.deliveryMethod.findMany({ orderBy: { sortOrder: "asc" } }),
    prisma.paymentMethodConfig.findMany(),
  ]);
  const cod = payments.find((p) => p.provider === "CASH_ON_DELIVERY");
  const payme = payments.find((p) => p.provider === "PAYME");
  const click = payments.find((p) => p.provider === "CLICK");
  const courier = deliveries.find((d) => d.type === "COURIER");
  const pickup = deliveries.find((d) => d.type === "PICKUP");
  const paymeReady = Boolean(process.env.PAYME_MERCHANT_ID && process.env.PAYME_SECRET_KEY);
  const clickReady = Boolean(process.env.CLICK_SERVICE_ID && process.env.CLICK_SECRET_KEY);
  const decartReady = Boolean(process.env.DECART_API_KEY);
  const falReady = Boolean(process.env.FAL_KEY);
  const tryitonReady = Boolean(process.env.TRYITON_API_KEY);
  const anywearOk = process.env.ANYWEAR_ENABLED === "1";
  const canOrder = Boolean(cod?.isEnabled || payme?.isEnabled || click?.isEnabled) && deliveries.some((d) => d.isEnabled);
  const n = (v: { toString(): string } | null | undefined) => (v && Number(v) > 0 ? String(Math.round(Number(v))) : "");

  return (
    <div>
      <h2 className="h">Toʻlov va yetkazish</h2>
      <p className="sub">Mijoz rasmiylashtirishda koʻradigan variantlar.</p>
      {!canOrder && (
        <div className="anote">Xaridorlar buyurtma bera olishi uchun kamida bitta toʻlov usulini va bitta yetkazib berish usulini yoqib, saqlang.</div>
      )}
      <SaveForm action={savePaymentDeliveryAction}>
        <div className="panel">
          <div className="panel-h"><h4>Toʻlov usullari</h4></div>
          <div className="srow" style={{ borderTop: 0 }}>
            <span className="d">Toʻlov oldindan amalga oshiriladi. Mijoz buyurtmada qulay usulni tanlaydi, siz «Buyurtmalar»da «✓ Toʻlandi» deb belgilaysiz.</span>
          </div>
          <div className="srow">
            <div><b>Administrator bilan kelishib</b><span className="d">Buyurtmadan keyin siz mijozga qoʻngʻiroq qilib, toʻlovni kelishasiz (karta, oʻtkazma).</span></div>
            <Switch name="cod" on={Boolean(cod?.isEnabled)} label="Administrator bilan kelishib" />
          </div>
          <div className="srow">
            <div><b>Payme</b><span className="d">{paymeReady ? "Kalitlar kiritilgan." : "Hozircha siz mijozga Payme orqali toʻlov havolasini (yoki chek) yuborasiz. Merchant kalitlari ulangach — avtomatik."}</span></div>
            <Switch name="payme" on={Boolean(payme?.isEnabled)} label="Payme" />
          </div>
          <div className="srow">
            <div><b>Click</b><span className="d">{clickReady ? "Kalitlar kiritilgan." : "Hozircha siz mijozga Click orqali toʻlov havolasini yuborasiz. Merchant kalitlari ulangach — avtomatik."}</span></div>
            <Switch name="click" on={Boolean(click?.isEnabled)} label="Click" />
          </div>
        </div>

        <div className="panel">
          <div className="panel-h"><h4>Yetkazib berish</h4></div>
          <div className="srow">
            <div><b>Kuryer orqali</b><span className="d">Manzilgacha yetkazib berish</span></div>
            <Switch name="courier" on={courier ? courier.isEnabled : true} label="Kuryer orqali" />
          </div>
          <div className="panel-b fgrid" style={{ paddingTop: 4 }}>
            <div className="fld"><label htmlFor="d-price">Kuryer narxi (soʻm)</label><input id="d-price" className="inp" name="courierPrice" inputMode="numeric" defaultValue={n(courier?.price)} placeholder="Boʻsh qolsa — narxni operator aytadi" /></div>
            <div className="fld"><label htmlFor="d-free">Bepul yetkazish (summadan boshlab)</label><input id="d-free" className="inp" name="freeFrom" inputMode="numeric" defaultValue={n(courier?.freeFrom)} placeholder="Masalan: 1000000" /></div>
            <div className="fld"><label htmlFor="d-eta">Yetkazib berish muddati, kun</label><input id="d-eta" className="inp" name="etaDays" defaultValue={courier?.etaDays ?? ""} placeholder="15–25" /><span className="hint" style={{ fontSize: 12, color: "var(--mut)" }}>Mahsulot sahifasi va chekda koʻrinadi (Xitoydan kelish muddati)</span></div>
          </div>
          <div className="srow">
            <div><b>Olib ketish punkti</b><span className="d">Mijoz oʻzi olib ketishi mumkin</span></div>
            <Switch name="pickup" on={Boolean(pickup?.isEnabled)} label="Olib ketish punkti" />
          </div>
          <div className="panel-b" style={{ paddingTop: 4 }}>
            <div className="fld"><label htmlFor="d-addr">Olib ketish punkti manzili</label><input id="d-addr" className="inp" name="pickupAddr" defaultValue={pickup ? localized(pickup.pickupAddress, "uz") : ""} /></div>
          </div>
        </div>
      </SaveForm>

      <div className="panel" id="try-on" style={{ marginTop: 10 }}>
        <div className="panel-h"><h4>Kiyib koʻrish (AI)</h4></div>
        {([
          { v: "ar", t: "Jonli AR + AI surat (tavsiya etiladi)", d: "Bepul jonli kiyib koʻrish: kiyim kamerada tanaga «yopishib» harakatlanadi (telefonning oʻzida ishlaydi, toʻlov yoʻq). Oyoq kiyim va aksessuarlarda — faqat AI surat. Yonida «Kiyib koʻrish (AI)» — realistik surat, ≈ $0.01. Har bir mahsulot uchun birinchi ochilishda kiyim fondan bir marta ajratiladi (≈ $0.02)." },
          { v: "photo", t: "Faqat surat orqali (AI)", d: falReady ? "Xaridor surat oladi yoki yuklaydi — 5–20 soniyada oʻsha kiyimda koʻrinadi. fal.ai (FASHN) hisobidan, 1 ta urinish ≈ $0.075. Bir kishiga kuniga 20 tagacha." : decartReady ? "Xaridor surat oladi yoki yuklaydi — 10–20 soniyada oʻsha kiyimda koʻrinadi. Decart kalitingizdan, 1 ta urinish ≈ $0.01. Bir kishiga kuniga 20 tagacha." : "Ishlashi uchun Render → Environment’ga FAL_KEY qoʻshing." },
          { v: "decart", t: "Jonli video", d: decartReady ? "Kamera orqali real vaqtda. Decart kalitingizdan, soniyasiga ~$0.02 (30 soniya ≈ $0.60). Seans 60 soniyagacha." : "Ishlashi uchun Render → Environment’ga DECART_API_KEY qoʻshing." },
          { v: "tryiton", t: "Jonli video (TryItOn)", d: tryitonReady ? "Kamera orqali real vaqtda — Decart Lucy VTON (TryItOn orqali): faqat kiyim almashadi, yuz oʻzgarmaydi. TryItOn kreditlaridan: 1 kredit = 2 soniya (60 soniyalik seans = 30 kredit). Ulanmasa — surat orqali kiyib koʻrish taklif qilinadi (FASHN)." : "Ishlashi uchun Render → Environment’ga TRYITON_API_KEY qoʻshing (tryiton.now → Developer API → API Keys)." },
          { v: "fal", t: "Jonli video (fal.ai)", d: falReady ? "Kamera orqali real vaqtda (Eden Live 14B, fal.ai): boshida FASHN kiyimni kadrga kiydiradi — yuz oʻzgarmaydi (≈10 s, ≈ $0.075), soʻng video shu kiyimda davom etadi. Soniyasiga ~$0.01 (60 soniyalik seans ≈ $0.70). Ulanmasa — surat orqali kiyib koʻrish taklif qilinadi (FASHN quality, ≈ $0.075). Kompyuterda (gorizontal kamera) eng yaxshi ishlaydi." : "Ishlashi uchun Render → Environment’ga FAL_KEY qoʻshing (fal.ai → API Keys)." },
          { v: "anywear", t: "Anywear vidjeti", d: anywearOk ? "Anywear’ning suzuvchi oynasi (chap pastda)." : "Faqat doʻkon anywear.decart.ai/business’da roʻyxatdan oʻtgach ishlaydi. Hozircha tanlansa ham, saytda oʻz tugmamiz koʻrinadi." },
          { v: "off", t: "Oʻchirilgan", d: "Saytda kiyib koʻrish koʻrinmaydi." },
        ] as const).map((o) => {
          const active = (s?.tryOnProvider ?? "ar") === o.v;
          return (
            <form key={o.v} action={setTryOnProviderAction} className="srow">
              <input type="hidden" name="provider" value={o.v} />
              <div>
                <b>{o.t} {active && <span className="st s3" style={{ marginLeft: 6 }}>yoqilgan</span>}</b>
                <span className="d">{o.d}</span>
              </div>
              <button type="submit" className={`sw ${active ? "on" : ""}`} disabled={!active && ((o.v === "decart" && !decartReady) || (o.v === "photo" && !decartReady && !falReady) || (o.v === "fal" && !falReady) || (o.v === "tryiton" && !tryitonReady))} aria-label={`${o.t} — yoqish`} />
            </form>
          );
        })}
      </div>
    </div>
  );
}
