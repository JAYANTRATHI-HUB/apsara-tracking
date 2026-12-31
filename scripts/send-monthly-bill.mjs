import fs from "node:fs";
import path from "node:path";

const SUPABASE_URL = process.env.SUPABASE_URL || "https://jfpvjoflqnrneiqsmcxl.supabase.co";
const SUPABASE_KEY = process.env.SUPABASE_KEY || "sb_publishable_DdL4eMgYt-krkQIWX9F5wg_GDvg2eun";

const ZONE_LABELS = {
  local: "Local (Surat)",
  gujarat: "Gujarat",
  mumbai: "Mumbai",
  maharashtra: "Maharashtra (M-H)",
  rajasthan: "Rajasthan",
  assam: "Assam",
  roi: "Other States",
};

function parseDMY(str) {
  const m = String(str || "").trim().match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
  if (!m) return null;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  const y = Number(m[3].length === 2 ? `20${m[3]}` : m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return Number.isNaN(dt.getTime()) ? null : { y, mo, d, dt };
}

function detectZone(pincode) {
  const p = String(pincode || "").trim();
  if (/^39[45]/.test(p)) return "local";
  if (/^(36|37|38|39)/.test(p)) return "gujarat";
  if (/^(400|401)/.test(p)) return "mumbai";
  if (/^(40[2-9]|4[1-4])/.test(p)) return "maharashtra";
  if (/^(30|31|32|33|34)/.test(p)) return "rajasthan";
  if (/^78[0-8]/.test(p)) return "assam";
  return "roi";
}

function parseOrderMeta(order) {
  const link = String(order.tracking_link || "").trim();
  const out = { vendor: "", isCod: false, codAmount: 0 };
  for (const part of link.split("|")) {
    const [k, v] = part.split(":");
    if (k === "vendor" && (v === "tirupati" || v === "girdhari" || v === "manish")) out.vendor = v;
    if (k === "cod") {
      out.isCod = true;
      out.codAmount = Math.max(0, Number(v) || 0);
    }
  }
  return out;
}

function extractVendorKey(order) {
  const meta = parseOrderMeta(order);
  if (meta.vendor) return meta.vendor;
  const c = String(order.Courier_Company || "").toLowerCase();
  if (c.includes("tirupati")) return "tirupati";
  if (c.includes("girdhari")) return "girdhari";
  if (c.includes("manish")) return "manish";
  return "tirupati";
}

function computeCharge(grams, rate, grace, slabMode) {
  if (!grams || grams <= 0) {
    return { billedGrams: 0, slabLabel: "Weight missing", amount: 0, flagged: false };
  }
  const r500 = Number(rate.r500) || 0;
  const r1000 = Number(rate.r1000) || 0;
  const rAdd500 = Number(rate.rAdd500) || 0;
  const rUpTo5kg = Number(rate.rUpTo5kg) || 0;
  const r5to10 = Number(rate.r5to10) || 0;
  const rBulkKg = Number(rate.rBulkKg) || 0;

  if (grams > 10000 + grace) {
    if (rBulkKg <= 0) return { billedGrams: grams, slabLabel: "— (>10kg N/A)", amount: 0, flagged: true };
    const kg = Math.ceil(Math.max(1000, grams - grace) / 1000);
    return { billedGrams: kg * 1000, slabLabel: `${kg} kg (10kg+ @₹${rBulkKg}/kg)`, amount: kg * rBulkKg, flagged: false };
  }
  if (grams > 5000 + grace) {
    if (r5to10 > 0) return { billedGrams: 10000, slabLabel: "5–10kg flat", amount: r5to10, flagged: false };
    if (rBulkKg <= 0) return { billedGrams: grams, slabLabel: "— (>5kg Check)", amount: 0, flagged: true };
    const kg = Math.ceil(Math.max(1000, grams - grace) / 1000);
    return { billedGrams: kg * 1000, slabLabel: `${kg} kg (>5kg)`, amount: kg * rBulkKg, flagged: false };
  }
  if (grams <= 500 + grace) {
    if (r500 <= 0) return { billedGrams: 500, slabLabel: "— (Check)", amount: 0, flagged: true };
    return { billedGrams: 500, slabLabel: "500g", amount: r500, flagged: false };
  }
  if (grams <= 1000 + grace) {
    if (r1000 <= 0) return { billedGrams: 1000, slabLabel: "— (Check)", amount: 0, flagged: true };
    return { billedGrams: 1000, slabLabel: "1kg", amount: r1000, flagged: false };
  }
  if (slabMode === "flat_5kg" && rUpTo5kg > 0) {
    return { billedGrams: 5000, slabLabel: "1–5kg flat", amount: rUpTo5kg, flagged: false };
  }
  if (slabMode === "per_kg_capped" || slabMode === "per_kg") {
    if (r1000 <= 0) return { billedGrams: grams, slabLabel: "— (Check)", amount: 0, flagged: true };
    const kg = Math.ceil(Math.max(1000, grams - grace) / 1000);
    const raw = kg * r1000;
    const capped = slabMode === "per_kg_capped" && rUpTo5kg > 0 && raw > rUpTo5kg;
    return {
      billedGrams: kg * 1000,
      slabLabel: capped ? `${kg} kg (5kg cap ₹${rUpTo5kg})` : `${kg} kg`,
      amount: capped ? rUpTo5kg : raw,
      flagged: false,
    };
  }
  if (r1000 <= 0) return { billedGrams: grams, slabLabel: "— (Check)", amount: 0, flagged: true };
  const extraGrams = Math.max(0, grams - 1000 - grace);
  const steps = Math.ceil(extraGrams / 500);
  const billed = 1000 + steps * 500;
  const raw = r1000 + steps * rAdd500;
  const capped = rUpTo5kg > 0 && raw > rUpTo5kg;
  return {
    billedGrams: billed,
    slabLabel: `${(billed / 1000).toFixed(billed % 1000 === 0 ? 0 : 1)} kg`,
    amount: capped ? rUpTo5kg : raw,
    flagged: false,
  };
}

async function fetchAllOrders() {
  const pageSize = 1000;
  const all = [];
  for (let from = 0; ; from += pageSize) {
    const url = `${SUPABASE_URL}/rest/v1/tracking_orders?select=*&order=id.desc&offset=${from}&limit=${pageSize}`;
    const res = await fetch(url, {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
      },
    });
    if (!res.ok) throw new Error(`Supabase fetch failed: ${res.status} ${await res.text()}`);
    const rows = await res.json();
    all.push(...rows);
    if (rows.length < pageSize) break;
  }
  return all;
}

function getPreviousMonthPeriod() {
  const override = process.env.BILL_MONTH; // YYYY-MM
  if (override && /^\d{4}-\d{2}$/.test(override)) {
    const [y, mo] = override.split("-").map(Number);
    return { y, mo };
  }
  const now = new Date();
  const ist = new Date(now.getTime() + 330 * 60 * 1000);
  let y = ist.getUTCFullYear();
  let mo = ist.getUTCMonth(); // 0-indexed => previous month 1..12
  if (mo === 0) {
    mo = 12;
    y -= 1;
  }
  return { y, mo };
}

function csvEscape(v) {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function main() {
  const cfgPath = path.resolve(process.cwd(), "vendor-rates.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const effectiveParsed = parseDMY(cfg.effectiveFrom || "01.01.2027");
  const { y, mo } = getPreviousMonthPeriod();
  const monthLabel = new Date(Date.UTC(y, mo - 1, 1)).toLocaleString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });

  const orders = await fetchAllOrders();
  const grace = Number(cfg.graceGrams ?? 40);
  const slabMode = cfg.slabMode || "half_kg_after_1kg";

  const billedRows = [];
  for (const o of orders) {
    const parsedDate = parseDMY(o.dispatch_date);
    if (!parsedDate) continue;
    if (effectiveParsed && parsedDate.dt < effectiveParsed.dt) continue;
    if (parsedDate.y !== y || parsedDate.mo !== mo) continue;

    const vendorKey = extractVendorKey(o);
    const meta = parseOrderMeta(o);
    const vendorCfg = cfg.vendors[vendorKey] || cfg.vendors.tirupati;
    const zone = detectZone(o.pincode);
    const rate = vendorCfg.rates[zone] || vendorCfg.rates.roi;
    const grams = Number(o.weight) > 0 ? Number(o.weight) : 0;
    const calc = computeCharge(grams, rate, grace, vendorCfg.slabMode || slabMode);
    billedRows.push({
      date: o.dispatch_date,
      awb: o.tracking_id,
      customer: o.customer_name,
      vendorKey,
      vendorLabel: vendorCfg.label,
      zone,
      zoneLabel: ZONE_LABELS[zone],
      pincode: o.pincode || "",
      grams,
      isCod: meta.isCod,
      codAmount: meta.codAmount,
      ...calc,
    });
  }

  const codRows = billedRows.filter((r) => r.isCod);
  let textLines = [
    `APSARA FAB — MONTHLY VENDOR COURIER BILL (${monthLabel})`,
    `Period: 01.${String(mo).padStart(2, "0")}.${y} to End of Month | Grace: ${grace}g`,
    `Total Parcels: ${billedRows.length} (Prepaid: ${billedRows.length - codRows.length}, COD: ${codRows.length})`,
    `Total Courier Bill: ₹${billedRows.reduce((s, r) => s + r.amount, 0).toLocaleString("en-IN")}`,
    `Total COD Collection Value: ₹${codRows.reduce((s, r) => s + r.codAmount, 0).toLocaleString("en-IN")}`,
    "",
  ];

  for (const vk of Object.keys(cfg.vendors)) {
    const vRows = billedRows.filter((r) => r.vendorKey === vk);
    const vTotal = vRows.reduce((s, r) => s + r.amount, 0);
    textLines.push(`=== ${cfg.vendors[vk].label} (${vRows.length} parcels | ₹${vTotal.toLocaleString("en-IN")}) ===`);
    for (const zk of Object.keys(ZONE_LABELS)) {
      const zRows = vRows.filter((r) => r.zone === zk);
      if (!zRows.length) continue;
      const zAmt = zRows.reduce((s, r) => s + r.amount, 0);
      const zActual = (zRows.reduce((s, r) => s + r.grams, 0) / 1000).toFixed(2);
      textLines.push(`  - ${ZONE_LABELS[zk]}: ${zRows.length} parcels | ${zActual} kg | ₹${zAmt.toLocaleString("en-IN")}`);
    }
    textLines.push("");
  }

  const reportText = textLines.join("\n");
  console.log(reportText);

  const csvHeader = ["Date", "AWB", "Customer", "Vendor", "Zone", "Pincode", "Actual (kg)", "Billed Slab", "Amount (INR)"];
  const csvRows = [
    csvHeader.join(","),
    ...billedRows.map((r) =>
      [r.date, r.awb, r.customer, r.vendorLabel, r.zoneLabel, r.pincode, (r.grams / 1000).toFixed(3), r.slabLabel, r.amount]
        .map(csvEscape)
        .join(",")
    ),
  ].join("\n");

  const resendKey = process.env.RESEND_API_KEY;
  const toEmail = process.env.BILLING_EMAIL || cfg.billingEmail;
  if (resendKey && toEmail) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: process.env.RESEND_FROM || "Apsara Fab Billing <onboarding@resend.dev>",
        to: [toEmail],
        subject: `Apsara Fab Monthly Vendor Courier Bill — ${monthLabel}`,
        text: reportText,
        attachments: [
          {
            filename: `apsara-vendor-bill-${y}-${String(mo).padStart(2, "0")}.csv`,
            content: Buffer.from(csvRows, "utf8").toString("base64"),
          },
        ],
      }),
    });
    if (!res.ok) throw new Error(`Resend failed: ${res.status} ${await res.text()}`);
    console.log("Monthly bill email sent to", toEmail);
  } else {
    console.log("RESEND_API_KEY not set — skipping email send (report printed above).");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
