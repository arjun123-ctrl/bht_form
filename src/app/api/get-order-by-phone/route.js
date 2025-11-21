import { NextResponse } from "next/server";
import db from "@/app/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/* ----------------------- small helpers ----------------------- */
const isEmptyish = (v) =>
  v == null ||
  String(v).trim() === "" ||
  String(v).trim().toLowerCase() === "null" ||
  String(v).trim() === "[]";

const safeParse = (v) => {
  try {
    if (v == null) return null;
    if (typeof v !== "string") return v;
    const s = v.trim();
    if (!s || s === "null" || s === "undefined") return null;
    return JSON.parse(s);
  } catch {
    return null;
  }
};

// sleep helper for retry backoff
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Query with a one-time retry for transient errors (e.g., ECONNRESET).
 */
async function queryWithRetry(sql, params = [], { retries = 1, backoffMs = 150 } = {}) {
  try {
    return await db.query(sql, params);
  } catch (err) {
    // Only retry on transient socket errors / pool hiccups
    const transient = err && (err.code === "ECONNRESET" || err.code === "PROTOCOL_CONNECTION_LOST");
    if (retries > 0 && transient) {
      await delay(backoffMs);
      return queryWithRetry(sql, params, { retries: retries - 1, backoffMs: backoffMs * 2 });
    }
    throw err;
  }
}

/**
 * Try to introspect columns. If it fails, return null and caller will assume "missing".
 */
async function getColumnsSafe() {
  try {
    const [cols] = await queryWithRetry("SHOW COLUMNS FROM nextjsdb.orders_shopify");
    return Array.isArray(cols) ? cols : null;
  } catch {
    return null;
  }
}

const cleanDigits = (s) => String(s || "").replace(/\D/g, "");

/* -------------------- detail-filled helpers -------------------- */

/** normalize for fuzzy key matching */
const _norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();

/** parse icon map stored in DB */
function parseIconMap(iconJson) {
  const raw = safeParse(iconJson) || {};
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

/**
 * Try to find the config node for a given product key inside icon map.
 * We mirror your client heuristics: exact name, "name - biz", fuzzy includes.
 */
function matchIconKey(iconMap, name, biz) {
  if (!iconMap || !name) return null;
  const keys = Object.keys(iconMap);
  const byNorm = new Map(keys.map((k) => [_norm(k), k]));

  const exact = byNorm.get(_norm(name));
  if (exact) return { key: exact, value: iconMap[exact] };

  const withBiz = `${name} - ${biz || ""}`.trim();
  const joint = byNorm.get(_norm(withBiz));
  if (joint) return { key: joint, value: iconMap[joint] };

  const nn = _norm(name);
  const bb = _norm(biz || "");
  for (const k of keys) {
    const kk = _norm(k);
    if (kk.includes(nn) && (!bb || kk.includes(bb))) return { key: k, value: iconMap[k] };
  }
  return null;
}

/**
 * Decide if "details filled" for a row (per product) based on:
 *  - presence of product node in icon map
 *  - logo present (entry.logo_url OR row.logo_url)
 *  - if icons include "UPI", then UPI image present (entry.upi_url OR row.confirm_img)
 *  - icons should not be an empty array for non-card; but we keep this lenient
 */
function isDetailFilledRow(row) {
  const iconMap = parseIconMap(row.icon);
  const biz = row.business_name || row.shipping_name || row.customer_name || "";
  const hit = matchIconKey(iconMap, row.product_name, biz);

  // If there's no node for this product at all, it's not filled.
  if (!hit || !hit.value || typeof hit.value !== "object") {
    // fallback to row-level logo if absolutely needed (very old data)
    const legacyLogo = !!(row.logo_url && String(row.logo_url).trim());
    const legacyUpi = !!(row.confirm_img && String(row.confirm_img).trim());
    // Consider filled only if both legacy logo exists and no UPI icon expected
    return legacyLogo && legacyUpi; // very strict fallback so "pending" stays pending otherwise
  }

  const node = hit.value || {};
  const icons = Array.isArray(node.icons) ? node.icons : [];
  const logoPresent = !!(node.logo_url || row.logo_url);
  const wantsUPI = icons.map((s) => String(s || "").toLowerCase()).includes("upi");
  const upiPresent = !!(node.upi_url || row.confirm_img);

  // Core rule: must have logo. If UPI requested, must also have UPI.
  if (!logoPresent) return false;
  if (wantsUPI && !upiPresent) return false;

  // If icons array provided and it's empty for a non-card, treat as pending
  // (We keep it lenient to avoid blocking edge-cases)
  if (icons && icons.length === 0) {
    // still allow it if there's at least a logo (already checked) but mark as filled.
    // return false; // <- uncomment to be strict
  }
  return true;
}

/* --------------------------- route --------------------------- */
export async function POST(req) {
  try {
    const { phone } = await req.json();
    if (!phone) {
      return NextResponse.json(
        { success: false, message: "Phone is required" },
        { status: 400 }
      );
    }

    // normalize/matching variants
    const phoneRaw = String(phone).trim();
    const phoneDigits = cleanDigits(phoneRaw);
    const last10 = phoneDigits.slice(-10);

    // 1) Introspect columns (safe)
    const cols = await getColumnsSafe();
    const has = (name) => Array.isArray(cols) && cols.some((c) => c.Field === name);

    // 2) Build column list (include product_img explicitly!)
    const baseCols = [
      "id",
      "order_name",
      "customer_name",
      "email",
      "phone",
      "business_name",
      "product_name",
      "quantity",
      "product_image_url",
      "product_img",             // <-- IMPORTANT for per-product qty
      "total_price",
      "discount",
      "payment_status",
      "partially_paid_amount",
      "fulfillment_status",
      "icon",
      "logo_url",
      "confirm_img",
      "created_at",
    ];

    if (has && has("category")) baseCols.push("category");

    let selectList = baseCols.join(",\n         ");

    // Optional JSON columns with fallback aliases
    if (has && (has("bundle_children_json") || has("bundle_children"))) {
      selectList +=
        ",\n         " +
        (has("bundle_children_json") ? "bundle_children_json" : "bundle_children") +
        " AS bundle_children_json";
    } else {
      selectList += ",\n         NULL AS bundle_children_json";
    }

    if (has && (has("bundle_qty_json") || has("bundle_qty_map"))) {
      selectList +=
        ",\n         " +
        (has("bundle_qty_json") ? "bundle_qty_json" : "bundle_qty_map") +
        " AS bundle_qty_json";
    } else {
      selectList += ",\n         NULL AS bundle_qty_json";
    }

    // 3) Phone matching (exact + cleaned LIKE %last10% + %fulldigits%)
    const CLEAN = "REPLACE(REPLACE(REPLACE(REPLACE(phone,'+',''),'-',''),' ',''), '(', '')";
    const sql = `
      SELECT
         ${selectList}
      FROM nextjsdb.orders_shopify
      WHERE
         phone = ?
         OR (${CLEAN}) LIKE ?
         OR (${CLEAN}) LIKE ?
      ORDER BY created_at DESC
    `;

    const likeLast10 = last10 ? `%${last10}%` : "__never__";
    const likeFull   = phoneDigits ? `%${phoneDigits}%` : "__never__";

    const [rows] = await queryWithRetry(sql, [phoneRaw, likeLast10, likeFull]);

    const normalized = (rows || []).map((r) => ({
      ...r,
      bundle_children_json: safeParse(r.bundle_children_json),
      bundle_qty_json: safeParse(r.bundle_qty_json),
    }));

    // Filter out Gift products
    const filterGiftProducts = (orders) =>
      orders.filter((order) => {
        if (order.category === "Gift") return false;
        if (order.product_name && String(order.product_name).toLowerCase().includes("gift")) return false;
        return true;
      });

    const cleaned = filterGiftProducts(normalized);

    // ✅ NEW: compute filled vs pending based on icon map per product (more accurate than just logo_url)
    const pending = cleaned.filter((r) => !isDetailFilledRow(r));
    const filled  = cleaned.filter((r) =>  isDetailFilledRow(r));

    // Keep the same response keys to avoid any breaking change.
    const openOrders = pending;
    const submittedOrders = filled;

    return NextResponse.json(
      { success: true, phone: phoneRaw, openOrders, submittedOrders },
      { status: 200 }
    );
  } catch (e) {
    console.error("get-order-by-phone error:", e);
    return NextResponse.json(
      { success: false, message: "Server error" },
      { status: 500 }
    );
  }
}
