/* ==========================================================================
   Gorkha Origins — Management Console Application Logic
   Supports both Supabase Cloud Sync (multi-device) and Local Browser Mode.
   ========================================================================== */

(function () {
  "use strict";

  const LOCAL_DB_KEY = "gorkha_origins_manage_db_v1";
  const LOCAL_SESSION_KEY = "gorkha_origins_local_session_v1";
  const CLOUD_OVERRIDE_KEY = "gorkha_origins_cloud_override_v1";

  // Encrypted (Salted SHA-256) Owner Credentials
  const OWNER_USER_HASH = "b882d93d40b025b9eaac258eea02d410f58b9a434b6ad70e089dc1cbde6c8d89";
  const OWNER_PASS_HASH = "e4b7df1fc16a1aa8b7ee3925037f50ee5025ac1130bd482fdf96cd58a80fc56b";

  const SQL_SCHEMA_TEXT = `-- Gorkha Origins Management Console — Supabase Schema
create extension if not exists pgcrypto;

create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  category text not null default 'Produce',
  unit text not null default 'kg',
  default_sell_price numeric(12,2) not null default 0,
  low_stock_alert numeric(12,3) not null default 5,
  created_at timestamptz not null default now()
);

create table if not exists public.farmers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  contact text not null default '',
  village text not null default '',
  notes text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists public.inventory_batches (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products(id) on delete cascade,
  farmer_id uuid references public.farmers(id) on delete set null,
  farmer_name text not null,
  farmer_contact text not null default '',
  qty_bought numeric(12,3) not null check (qty_bought > 0),
  qty_remaining numeric(12,3) not null check (qty_remaining >= 0),
  buy_price_per_unit numeric(12,2) not null check (buy_price_per_unit >= 0),
  total_buy_cost numeric(12,2) not null check (total_buy_cost >= 0),
  payment_status text not null default 'paid' check (payment_status in ('paid', 'pending')),
  purchase_date date not null default current_date,
  notes text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists public.sales (
  id uuid primary key default gen_random_uuid(),
  bill_number text not null,
  customer_name text not null default 'Direct Customer',
  customer_contact text not null default '',
  payment_mode text not null default 'UPI',
  payment_status text not null default 'paid' check (payment_status in ('paid', 'pending')),
  total_revenue numeric(12,2) not null default 0,
  total_cost numeric(12,2) not null default 0,
  total_profit numeric(12,2) not null default 0,
  sale_date date not null default current_date,
  notes text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists public.sale_items (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid not null references public.sales(id) on delete cascade,
  product_id uuid references public.products(id) on delete set null,
  product_name text not null,
  unit text not null,
  qty_sold numeric(12,3) not null check (qty_sold > 0),
  sell_price_per_unit numeric(12,2) not null check (sell_price_per_unit >= 0),
  line_revenue numeric(12,2) not null,
  line_cost numeric(12,2) not null,
  line_profit numeric(12,2) not null,
  batch_allocations jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

alter table public.products enable row level security;
alter table public.farmers enable row level security;
alter table public.inventory_batches enable row level security;
alter table public.sales enable row level security;
alter table public.sale_items enable row level security;

drop policy if exists "Authenticated owner access" on public.products;
drop policy if exists "Authenticated owner access" on public.farmers;
drop policy if exists "Authenticated owner access" on public.inventory_batches;
drop policy if exists "Authenticated owner access" on public.sales;
drop policy if exists "Authenticated owner access" on public.sale_items;

create policy "Authenticated owner access" on public.products for all to authenticated using (true) with check (true);
create policy "Authenticated owner access" on public.farmers for all to authenticated using (true) with check (true);
create policy "Authenticated owner access" on public.inventory_batches for all to authenticated using (true) with check (true);
create policy "Authenticated owner access" on public.sales for all to authenticated using (true) with check (true);
create policy "Authenticated owner access" on public.sale_items for all to authenticated using (true) with check (true);
create policy "Authenticated owner access" on public.print_jobs for all to authenticated using (true) with check (true);`;

  // =========================================================================
  // APPLICATION STATE
  // =========================================================================

  const state = {
    mode: "local", // "cloud" | "local"
    supabase: null,
    userEmail: "Owner",
    products: [],
    farmers: [],
    batches: [],
    sales: [],
    saleItems: [],
    printJobs: [],
    cart: [],
    activeView: "dashboard",
    invSubTab: "summary",
    dashPeriod: "all",
    dashProductId: "all",
    chartMode: "daily",
    reportTab: "product",
    dashDateFrom: "",
    dashDateTo: "",
    printPeriod: "all",
    printTypeFilter: "all",
    printChartMode: "daily",
    printReportTab: "entries",
    printDateFrom: "",
    printDateTo: "",
    pendingAttachment: { fileName: "", filePreview: "" }
  };

  // =========================================================================
  // UTILITIES
  // =========================================================================

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function round2(n) {
    return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  }

  function round3(n) {
    return Math.round((Number(n) + Number.EPSILON) * 1000) / 1000;
  }

  function formatINR(amount) {
    const num = Number(amount) || 0;
    const sign = num < 0 ? "-" : "";
    const abs = Math.abs(num);
    return sign + "₹" + abs.toLocaleString("en-IN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  }

  function formatQty(qty, unit) {
    const val = Number(qty) || 0;
    const clean = Number.isInteger(val) ? String(val) : String(round3(val));
    return unit ? `${clean} ${unit}` : clean;
  }

  function todayISO() {
    const d = new Date();
    const tzOffset = d.getTimezoneOffset() * 60000;
    return new Date(d.getTime() - tzOffset).toISOString().slice(0, 10);
  }

  function generateId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      const v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  // Pure-JS SHA-256 (works identically on https://, http://, file://, and Node)
  function sha256Hex(ascii) {
    const rightRotate = (value, amount) => (value >>> amount) | (value << (32 - amount));
    const mathPow = Math.pow;
    const maxWord = mathPow(2, 32);
    let result = "";
    const words = [];
    const utf8 = unescape(encodeURIComponent(ascii));
    const asciiBitLength = utf8.length * 8;
    let hash = [];
    let k = [];
    let primeCounter = 0;

    const isComposite = {};
    for (let candidate = 2; primeCounter < 64; candidate++) {
      if (!isComposite[candidate]) {
        for (let i = 0; i < 313; i += candidate) isComposite[i] = candidate;
        hash[primeCounter] = (mathPow(candidate, 0.5) * maxWord) | 0;
        k[primeCounter++] = (mathPow(candidate, 1 / 3) * maxWord) | 0;
      }
    }

    const padded = utf8 + "\x80";
    let msg = padded;
    while ((msg.length % 64) - 56) msg += "\x00";
    for (let i = 0; i < msg.length; i++) {
      const j = msg.charCodeAt(i);
      if (j >> 8) return "";
      words[i >> 2] |= j << (((3 - i) % 4) * 8);
    }
    words[words.length] = (asciiBitLength / maxWord) | 0;
    words[words.length] = asciiBitLength;

    for (let j = 0; j < words.length;) {
      const w = words.slice(j, (j += 16));
      const oldHash = hash;
      hash = hash.slice(0, 8);
      for (let i = 0; i < 64; i++) {
        const w15 = w[i - 15];
        const w2 = w[i - 2];
        const a = hash[0];
        const e = hash[4];
        const temp1 =
          hash[7] +
          (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25)) +
          ((e & hash[5]) ^ (~e & hash[6])) +
          k[i] +
          (w[i] =
            i < 16
              ? w[i]
              : (w[i - 16] +
                  (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3)) +
                  w[i - 7] +
                  (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))) |
                0);
        const temp2 =
          (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22)) +
          ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
        hash = [(temp1 + temp2) | 0].concat(hash);
        hash[4] = (hash[4] + temp1) | 0;
      }
      for (let i = 0; i < 8; i++) hash[i] = (hash[i] + oldHash[i]) | 0;
    }

    for (let i = 0; i < 8; i++) {
      for (let j = 3; j + 1; j--) {
        const b = (hash[i] >> (j * 8)) & 255;
        result += (b < 16 ? "0" : "") + b.toString(16);
      }
    }
    return result;
  }

  function showToast(msg, type = "info") {
    const container = $("toastContainer");
    if (!container) return;
    const el = document.createElement("div");
    el.className = `toast ${type === "success" ? "toast-success" : type === "error" ? "toast-error" : ""}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3600);
  }

  function openModal(id) {
    const modal = $(id);
    if (!modal) return;
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
  }

  function closeModal(id) {
    const modal = $(id);
    if (!modal) return;
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
  }

  let pendingConfirmCallback = null;

  function openDeleteWarning({ title, message, details, confirmText = "Yes, Delete Permanently", showRestoreOption = false, onConfirm }) {
    $("warnModalTitle").textContent = title || "Confirm Deletion";
    $("warnModalMessage").textContent = message || "Are you sure you want to delete this item?";
    $("warnModalDetails").textContent = details || "This action cannot be undone.";
    $("confirmWarnProceedBtn").textContent = confirmText;
    const restoreLbl = $("warnRestoreLabel");
    if (restoreLbl) restoreLbl.classList.toggle("hidden", !showRestoreOption);
    if ($("warnRestoreStockChk")) $("warnRestoreStockChk").checked = true;
    pendingConfirmCallback = onConfirm;
    openModal("confirmWarningModal");
  }

  function getCloudConfig() {
    const fileCfg = window.GORKHA_MANAGE_CONFIG || {};
    let override = {};
    try {
      override = JSON.parse(localStorage.getItem(CLOUD_OVERRIDE_KEY) || "{}");
    } catch (_) {
      override = {};
    }
    const url = (fileCfg.SUPABASE_URL || override.SUPABASE_URL || "").trim();
    const key = (fileCfg.SUPABASE_ANON_KEY || override.SUPABASE_ANON_KEY || "").trim();
    return { url, key, isFromFile: Boolean(fileCfg.SUPABASE_URL && fileCfg.SUPABASE_ANON_KEY) };
  }

  // =========================================================================
  // LOCAL STORAGE DATABASE HELPERS
  // =========================================================================

  function readLocalDB() {
    try {
      const raw = localStorage.getItem(LOCAL_DB_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          products: Array.isArray(parsed.products) ? parsed.products : [],
          farmers: Array.isArray(parsed.farmers) ? parsed.farmers : [],
          batches: Array.isArray(parsed.batches) ? parsed.batches : [],
          sales: Array.isArray(parsed.sales) ? parsed.sales : [],
          saleItems: Array.isArray(parsed.saleItems) ? parsed.saleItems : [],
          printJobs: Array.isArray(parsed.printJobs) ? parsed.printJobs : []
        };
      }
    } catch (_) {}
    return { products: [], farmers: [], batches: [], sales: [], saleItems: [], printJobs: [] };
  }

  function writeLocalDB(db) {
    localStorage.setItem(LOCAL_DB_KEY, JSON.stringify(db));
  }

  // =========================================================================
  // AUTHENTICATION & BOOTSTRAP
  // =========================================================================

  async function initAuth() {
    // Purge any legacy PIN/custom-auth key from earlier builds
    try { localStorage.removeItem("gorkha_origins_local_auth_v1"); } catch (_) {}
    const cfg = getCloudConfig();
    if (cfg.url && cfg.key && window.supabase) {
      state.mode = "cloud";
      state.supabase = window.supabase.createClient(cfg.url, cfg.key);
      $("authModeBanner").className = "auth-mode-banner cloud";
      $("authModeBanner").textContent = "Cloud Sync Active (Supabase) — Sign in with your Cloud Owner account.";
      $("cloudLoginForm").classList.remove("hidden");
      $("localAuthForm").classList.add("hidden");

      const { data, error } = await state.supabase.auth.getSession();
      if (!error && data && data.session && data.session.user) {
        state.userEmail = data.session.user.email || "Owner";
        await enterConsole();
      } else {
        showAuthScreen();
      }
    } else {
      state.mode = "local";
      state.supabase = null;
      $("authModeBanner").className = "auth-mode-banner local";
      $("authModeBanner").textContent = "Owner Console — Sign in with your Gorkha Origins credentials.";
      $("cloudLoginForm").classList.add("hidden");
      $("localAuthForm").classList.remove("hidden");
      $("localUsername").value = "";
      $("localPassword").value = "";

      const activeSession = sessionStorage.getItem(LOCAL_SESSION_KEY);
      if (activeSession === OWNER_USER_HASH) {
        state.userEmail = "Gorkha Origins";
        await enterConsole();
      } else {
        showAuthScreen();
      }
    }
  }

  function showAuthScreen() {
    $("authScreen").classList.remove("hidden");
    $("appShell").classList.add("hidden");
  }

  async function enterConsole() {
    $("authScreen").classList.add("hidden");
    $("appShell").classList.remove("hidden");

    const badge = $("syncBadge");
    if (state.mode === "cloud") {
      badge.textContent = "● Cloud Synced";
      badge.classList.remove("local-mode");
    } else {
      badge.textContent = "● Local Device Mode";
      badge.classList.add("local-mode");
    }
    $("userEmailLabel").textContent = state.userEmail;
    $("saleDate").value = todayISO();
    $("stockDate").value = todayISO();

    await loadAllData();
    const initialView = (window.location.hash || "").replace("#", "");
    switchView(
      ["dashboard", "inventory", "sell", "sales", "farmers", "printing", "settings"].includes(initialView)
        ? initialView
        : "dashboard"
    );
  }

  // =========================================================================
  // DATA LOADING & UNIFIED CRUD
  // =========================================================================

  async function loadAllData() {
    if (state.mode === "cloud") {
      const [pRes, fRes, bRes, sRes, siRes, pjRes] = await Promise.all([
        state.supabase.from("products").select("*").order("name", { ascending: true }),
        state.supabase.from("farmers").select("*").order("name", { ascending: true }),
        state.supabase.from("inventory_batches").select("*").order("purchase_date", { ascending: false }).order("created_at", { ascending: false }),
        state.supabase.from("sales").select("*").order("sale_date", { ascending: false }).order("created_at", { ascending: false }),
        state.supabase.from("sale_items").select("*").order("created_at", { ascending: true }),
        state.supabase.from("print_jobs").select("*").order("work_date", { ascending: false }).order("created_at", { ascending: false })
      ]);

      const err = pRes.error || fRes.error || bRes.error || sRes.error || siRes.error;
      if (err) {
        showToast("Database error: " + err.message, "error");
        return;
      }
      state.products = pRes.data || [];
      state.farmers = fRes.data || [];
      state.batches = bRes.data || [];
      state.sales = sRes.data || [];
      state.saleItems = siRes.data || [];
      state.printJobs = (!pjRes.error && pjRes.data) ? pjRes.data : [];
    } else {
      const db = readLocalDB();
      state.products = db.products.sort((a, b) => a.name.localeCompare(b.name));
      state.farmers = db.farmers.sort((a, b) => a.name.localeCompare(b.name));
      state.batches = db.batches.sort((a, b) => (b.purchase_date || "").localeCompare(a.purchase_date || "") || (b.created_at || "").localeCompare(a.created_at || ""));
      state.sales = db.sales.sort((a, b) => (b.sale_date || "").localeCompare(a.sale_date || "") || (b.created_at || "").localeCompare(a.created_at || ""));
      state.saleItems = db.saleItems;
      state.printJobs = (db.printJobs || []).sort((a, b) => (b.work_date || "").localeCompare(a.work_date || "") || (b.created_at || "").localeCompare(a.created_at || ""));
    }
    renderAll();
  }

  function getLocalMapKey(table) {
    if (table === "inventory_batches") return "batches";
    if (table === "sale_items") return "saleItems";
    if (table === "print_jobs") return "printJobs";
    return table;
  }

  async function dbInsert(table, record) {
    if (state.mode === "cloud") {
      const { data, error } = await state.supabase.from(table).insert(record).select().single();
      if (error) throw new Error(error.message);
      return data;
    } else {
      const db = readLocalDB();
      const mapKey = getLocalMapKey(table);
      const item = { id: record.id || generateId(), created_at: record.created_at || new Date().toISOString(), ...record };
      if (!Array.isArray(db[mapKey])) db[mapKey] = [];
      db[mapKey].push(item);
      writeLocalDB(db);
      return item;
    }
  }

  async function dbUpdate(table, id, patch) {
    if (state.mode === "cloud") {
      const { data, error } = await state.supabase.from(table).update(patch).eq("id", id).select().single();
      if (error) throw new Error(error.message);
      return data;
    } else {
      const db = readLocalDB();
      const mapKey = getLocalMapKey(table);
      const idx = (db[mapKey] || []).findIndex((r) => r.id === id);
      if (idx === -1) throw new Error("Record not found");
      db[mapKey][idx] = { ...db[mapKey][idx], ...patch };
      writeLocalDB(db);
      return db[mapKey][idx];
    }
  }

  async function dbDelete(table, id) {
    if (state.mode === "cloud") {
      const { error } = await state.supabase.from(table).delete().eq("id", id);
      if (error) throw new Error(error.message);
    } else {
      const db = readLocalDB();
      const mapKey = getLocalMapKey(table);
      db[mapKey] = (db[mapKey] || []).filter((r) => r.id !== id);
      if (table === "products") {
        db.batches = db.batches.filter((b) => b.product_id !== id);
      }
      if (table === "sales") {
        db.saleItems = db.saleItems.filter((si) => si.sale_id !== id);
      }
      writeLocalDB(db);
    }
  }

  // =========================================================================
  // BUSINESS LOGIC: PRODUCT STOCK & FIFO COSTING
  // =========================================================================

  function getProductBatches(productId) {
    return state.batches.filter((b) => b.product_id === productId);
  }

  function getProductStockSummary(product) {
    const batches = getProductBatches(product.id);
    let totalBought = 0;
    let remaining = 0;
    let stockValue = 0;
    let totalBuySpend = 0;
    const farmerNames = new Set();

    batches.forEach((b) => {
      const qb = Number(b.qty_bought) || 0;
      const qr = Number(b.qty_remaining) || 0;
      const rate = Number(b.buy_price_per_unit) || 0;
      totalBought += qb;
      remaining += qr;
      stockValue += qr * rate;
      totalBuySpend += Number(b.total_buy_cost) || qb * rate;
      if (b.farmer_name) farmerNames.add(b.farmer_name);
    });

    const avgBuyPrice = remaining > 0
      ? stockValue / remaining
      : (totalBought > 0 ? totalBuySpend / totalBought : 0);

    return {
      product,
      batches,
      totalBought: round3(totalBought),
      remaining: round3(remaining),
      stockValue: round2(stockValue),
      totalBuySpend: round2(totalBuySpend),
      avgBuyPrice: round2(avgBuyPrice),
      farmersList: Array.from(farmerNames)
    };
  }

  /**
   * Computes FIFO batch deduction for a given product and quantity,
   * accounting for quantities already staged in `state.cart` (excluding `excludeCartIndex`).
   */
  function computeFifoAllocation(productId, qtyNeeded, cartExtraOffset = 0) {
    const qty = Number(qtyNeeded) || 0;
    const availableBatches = state.batches
      .filter((b) => b.product_id === productId && Number(b.qty_remaining) > 0)
      .slice()
      .sort((a, b) => {
        const dateCmp = (a.purchase_date || "").localeCompare(b.purchase_date || "");
        if (dateCmp !== 0) return dateCmp;
        return (a.created_at || "").localeCompare(b.created_at || "");
      });

    // Skip quantity already reserved by earlier cart items for this same product
    let skipOffset = Number(cartExtraOffset) || 0;
    let toAllocate = qty;
    let totalCost = 0;
    const allocations = [];

    for (const batch of availableBatches) {
      let rem = Number(batch.qty_remaining) || 0;
      if (skipOffset > 0) {
        const skipped = Math.min(rem, skipOffset);
        rem = round3(rem - skipped);
        skipOffset = round3(skipOffset - skipped);
      }
      if (rem <= 0) continue;
      if (toAllocate <= 0) break;

      const take = round3(Math.min(rem, toAllocate));
      const unitCost = Number(batch.buy_price_per_unit) || 0;
      totalCost += take * unitCost;
      allocations.push({
        batch_id: batch.id,
        qty: take,
        unit_cost: unitCost,
        farmer_name: batch.farmer_name || ""
      });
      toAllocate = round3(toAllocate - take);
    }

    return {
      ok: toAllocate <= 0.0001,
      shortfall: Math.max(0, toAllocate),
      totalCost: round2(totalCost),
      allocations
    };
  }

  function getCartQtyForProduct(productId) {
    return state.cart
      .filter((item) => item.productId === productId)
      .reduce((sum, item) => sum + Number(item.qty), 0);
  }

  // =========================================================================
  // RENDERING ALL VIEWS
  // =========================================================================

  function renderAll() {
    populateDatalists();
    renderDashboard();
    renderInventory();
    renderSellDropdown();
    renderBillCart();
    renderSalesHistory();
    renderFarmersDirectory();
    renderPrintingSection();
    renderSettings();
  }

  function populateDatalists() {
    const prodList = $("productSuggestions");
    if (prodList) {
      prodList.innerHTML = state.products
        .map((p) => `<option value="${escapeHtml(p.name)}">${escapeHtml(p.name)} (${escapeHtml(p.unit)})</option>`)
        .join("");
    }
    const farmList = $("farmerSuggestions");
    if (farmList) {
      farmList.innerHTML = state.farmers
        .map((f) => `<option value="${escapeHtml(f.name)}">${escapeHtml(f.contact || "")}</option>`)
        .join("");
    }
    const dashProdSel = $("dashProductFilter");
    if (dashProdSel) {
      const prev = state.dashProductId || "all";
      dashProdSel.innerHTML = `<option value="all">All Products</option>` +
        state.products.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.unit)})</option>`).join("");
      if (prev === "all" || state.products.some((p) => p.id === prev)) {
        dashProdSel.value = prev;
      } else {
        state.dashProductId = "all";
        dashProdSel.value = "all";
      }
    }
  }

  // -------------------------------------------------------------------------
  // 1. DASHBOARD & PROFIT ANALYTICS
  // -------------------------------------------------------------------------

  function isDateInPeriod(dateStr) {
    if (!dateStr) return state.dashPeriod === "all";
    const today = todayISO();
    if (state.dashPeriod === "all") return true;
    if (state.dashPeriod === "today") return dateStr === today;
    if (state.dashPeriod === "week") {
      const d = new Date();
      d.setDate(d.getDate() - 6);
      const from = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
      return dateStr >= from && dateStr <= today;
    }
    if (state.dashPeriod === "month") {
      return dateStr.slice(0, 7) === today.slice(0, 7);
    }
    if (state.dashPeriod === "custom") {
      if (state.dashDateFrom && dateStr < state.dashDateFrom) return false;
      if (state.dashDateTo && dateStr > state.dashDateTo) return false;
      return true;
    }
    return true;
  }

  function formatMonthLabel(ym) {
    if (!ym || ym.length < 7) return ym || "Unknown";
    const [y, m] = ym.split("-");
    const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const idx = parseInt(m, 10) - 1;
    return `${names[idx] || m} ${y}`;
  }

  function formatShortDate(iso) {
    if (!iso || iso.length < 10) return iso || "Unknown";
    const [, m, d] = iso.split("-");
    const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const idx = parseInt(m, 10) - 1;
    return `${d} ${names[idx] || m}`;
  }

  function formatCompactRupee(val) {
    const n = Number(val) || 0;
    const sign = n < 0 ? "-" : "";
    const abs = Math.abs(n);
    if (abs >= 100000) return `${sign}₹${(abs / 100000).toFixed(1)}L`;
    if (abs >= 1000) return `${sign}₹${(abs / 1000).toFixed(1)}k`;
    return `${sign}₹${Math.round(abs)}`;
  }

  function getDashboardFilteredData() {
    const periodSales = state.sales.filter((s) => isDateInPeriod(s.sale_date));
    const saleMap = new Map(periodSales.map((s) => [s.id, s]));
    const prodFilter = state.dashProductId || "all";

    let filteredSaleItems = state.saleItems.filter((si) => saleMap.has(si.sale_id));
    if (prodFilter !== "all") {
      filteredSaleItems = filteredSaleItems.filter((si) => si.product_id === prodFilter);
    }

    const matchingSaleIds = new Set(filteredSaleItems.map((si) => si.sale_id));
    const filteredSales = prodFilter === "all"
      ? periodSales
      : periodSales.filter((s) => matchingSaleIds.has(s.id));

    let filteredBatches = state.batches.filter((b) => isDateInPeriod(b.purchase_date));
    if (prodFilter !== "all") {
      filteredBatches = filteredBatches.filter((b) => b.product_id === prodFilter);
    }

    return { filteredSales, filteredSaleItems, filteredBatches, saleMap };
  }

  function hasSampleData() {
    return state.sales.some((s) => String(s.bill_number || "").startsWith("GO-SAMPLE")) ||
      state.printJobs.some((j) => j.notes === "SVMCM Renewal" || j.work_title === "WB Scholarship Form + 4 Color Prints");
  }

  async function clearSampleDataOnly() {
    openDeleteWarning({
      title: "Remove Sample Data?",
      message: "Warning: This will remove the Sittong Demo/Sample sales, batches, and print entries while keeping your real farmer purchases & sales.",
      details: "Recommended before tracking your live business transactions.",
      confirmText: "Yes, Remove Sample Data",
      onConfirm: async () => {
        try {
          const sampleSaleIds = new Set(
            state.sales.filter((s) => String(s.bill_number || "").startsWith("GO-SAMPLE")).map((s) => s.id)
          );
          const sampleNotes = new Set([
            "Grade-A bright red cherry chillies",
            "Spring flush whole leaf",
            "250g glass jars",
            "Pure Kachi Ghani"
          ]);
          const sampleBatchIds = new Set(
            state.batches.filter((b) => sampleNotes.has(b.notes)).map((b) => b.id)
          );
          const samplePrintTitles = new Set([
            "WB Scholarship Form + 4 Color Prints",
            "Passport Size Photos & Aadhaar Color Print",
            "College Notes Xerox (45 Pages)"
          ]);
          const samplePrintIds = new Set(
            state.printJobs.filter((j) => samplePrintTitles.has(j.work_title)).map((j) => j.id)
          );
          const sampleFarmerNames = new Set(["Pemba Sherpa", "Bishnu Rai", "Sita Gurung"]);
          const sampleProdNames = new Set([
            "Dalle Khorsani (Fresh)",
            "Darjeeling Orthodox Tea",
            "Artisanal Dalle Achar",
            "Cold-Pressed Mustard Oil"
          ]);

          for (const sid of sampleSaleIds) await dbDelete("sales", sid);
          for (const bid of sampleBatchIds) await dbDelete("inventory_batches", bid);
          for (const pid of samplePrintIds) await dbDelete("print_jobs", pid);

          // Remove sample products only if they have no remaining non-sample batches
          for (const p of state.products) {
            if (sampleProdNames.has(p.name)) {
              const otherBatches = state.batches.filter((b) => b.product_id === p.id && !sampleBatchIds.has(b.id));
              if (!otherBatches.length) await dbDelete("products", p.id);
            }
          }
          for (const f of state.farmers) {
            if (sampleFarmerNames.has(f.name)) {
              const otherBatches = state.batches.filter((b) => (b.farmer_id === f.id || b.farmer_name === f.name) && !sampleBatchIds.has(b.id));
              if (!otherBatches.length) await dbDelete("farmers", f.id);
            }
          }

          await loadAllData();
          showToast("Sample data removed cleanly!", "success");
        } catch (err) {
          showToast("Could not remove sample data: " + err.message, "error");
        }
      }
    });
  }

  function renderDashboard() {
    const prodFilter = state.dashProductId || "all";
    const { filteredSales, filteredSaleItems, filteredBatches, saleMap } = getDashboardFilteredData();

    const sampleNotice = $("sampleDataNotice");
    if (sampleNotice) sampleNotice.classList.toggle("hidden", !hasSampleData());
    const clearSampleSettingsBtn = $("clearSampleSettingsBtn");
    if (clearSampleSettingsBtn) clearSampleSettingsBtn.classList.toggle("hidden", !hasSampleData());

    const totalRevenue = prodFilter === "all"
      ? filteredSales.reduce((acc, s) => acc + (Number(s.total_revenue) || 0), 0)
      : filteredSaleItems.reduce((acc, si) => acc + (Number(si.line_revenue) || 0), 0);
    const totalCogs = prodFilter === "all"
      ? filteredSales.reduce((acc, s) => acc + (Number(s.total_cost) || 0), 0)
      : filteredSaleItems.reduce((acc, si) => acc + (Number(si.line_cost) || 0), 0);
    const totalProfit = prodFilter === "all"
      ? filteredSales.reduce((acc, s) => acc + (Number(s.total_profit) || 0), 0)
      : filteredSaleItems.reduce((acc, si) => acc + (Number(si.line_profit) || 0), 0);
    const marginPct = totalRevenue > 0 ? (totalProfit / totalRevenue) * 100 : 0;

    const totalPurchased = filteredBatches.reduce((acc, b) => acc + (Number(b.total_buy_cost) || 0), 0);

    const stockBatches = prodFilter === "all"
      ? state.batches
      : state.batches.filter((b) => b.product_id === prodFilter);
    const currentStockVal = stockBatches.reduce(
      (acc, b) => acc + (Number(b.qty_remaining) || 0) * (Number(b.buy_price_per_unit) || 0),
      0
    );
    const pendingFarmerDues = stockBatches
      .filter((b) => b.payment_status === "pending")
      .reduce((acc, b) => acc + (Number(b.total_buy_cost) || 0), 0);

    const hasSales = filteredSales.length > 0;
    const paidRevenue = filteredSales
      .filter((s) => s.payment_status !== "pending")
      .reduce((acc, s) => acc + (Number(s.total_revenue) || 0), 0);
    const pendingCustomerRevenue = round2(totalRevenue - paidRevenue);
    const overallActual = round2(totalRevenue - totalPurchased);
    const overallMarginPct = totalRevenue > 0 ? (overallActual / totalRevenue) * 100 : 0;

    // Today's Day-by-Day metrics (respecting product filter if selected)
    const today = todayISO();
    const todaySalesAll = state.sales.filter((s) => s.sale_date === today);
    const todaySaleIds = new Set(todaySalesAll.map((s) => s.id));
    let todayItems = state.saleItems.filter((si) => todaySaleIds.has(si.sale_id));
    if (prodFilter !== "all") {
      todayItems = todayItems.filter((si) => si.product_id === prodFilter);
    }
    const todayMatchingIds = new Set(todayItems.map((si) => si.sale_id));
    const todaySalesFiltered = prodFilter === "all"
      ? todaySalesAll
      : todaySalesAll.filter((s) => todayMatchingIds.has(s.id));

    const todayRev = prodFilter === "all"
      ? todaySalesFiltered.reduce((a, s) => a + (Number(s.total_revenue) || 0), 0)
      : todayItems.reduce((a, si) => a + (Number(si.line_revenue) || 0), 0);
    const todayCogs = prodFilter === "all"
      ? todaySalesFiltered.reduce((a, s) => a + (Number(s.total_cost) || 0), 0)
      : todayItems.reduce((a, si) => a + (Number(si.line_cost) || 0), 0);
    const todayProfit = round2(todayRev - todayCogs);
    const todayHasSales = todaySalesFiltered.length > 0 && todayItems.length > 0;
    const todayBought = (prodFilter === "all" ? state.batches : state.batches.filter((b) => b.product_id === prodFilter))
      .filter((b) => b.purchase_date === today)
      .reduce((a, b) => a + (Number(b.total_buy_cost) || 0), 0);

    // Row 1: Overall Actual Profit (Sales vs Total Farmer/Vendor Purchases)
    $("kpiRevenue").textContent = formatINR(totalRevenue);
    $("kpiSalesCount").innerHTML = hasSales
      ? `${filteredSales.length} bill${filteredSales.length === 1 ? "" : "s"}${pendingCustomerRevenue > 0 ? ` · Pending: ${formatINR(pendingCustomerRevenue)}` : ""} · <button type="button" class="link-btn" data-jump-view="sales">View Bills →</button>`
      : "0 completed bills (no customer sales yet)";

    $("kpiTotalBought").textContent = formatINR(totalPurchased);
    $("kpiFarmerDues").textContent = `Farmer dues pending: ${formatINR(pendingFarmerDues)}`;

    const overallCard = $("kpiOverallProfitCard");
    if (hasSales) {
      $("kpiOverallProfit").textContent = `${overallActual > 0 ? "+" : ""}${formatINR(overallActual)}`;
      if (overallCard) {
        overallCard.classList.toggle("kpi-highlight", overallActual >= 0);
        overallCard.classList.toggle("kpi-loss", overallActual < 0);
      }
      $("kpiOverallMargin").textContent = overallActual >= 0
        ? `Actual cash profit after all purchases (${overallMarginPct.toFixed(1)}%)`
        : `Recovering stock / loss vs total bought (${formatINR(Math.abs(overallActual))} short)`;
    } else {
      $("kpiOverallProfit").textContent = formatINR(0);
      if (overallCard) {
        overallCard.classList.remove("kpi-highlight");
        overallCard.classList.remove("kpi-loss");
      }
      $("kpiOverallMargin").textContent = totalPurchased > 0
        ? "No customer sales yet (bought stock in inventory)"
        : "Total Sales − Total Bought";
    }

    $("kpiStockValue").textContent = formatINR(currentStockVal);
    $("kpiPurchasedTotal").textContent = `Unsold stock cost · Bought: ${formatINR(totalPurchased)}`;

    // Row 2: Day-by-Day & Per-Sale Margin Profit (Handles selling at less price / loss)
    $("kpiTodayRevenue").textContent = formatINR(todayRev);
    $("kpiTodaySalesCount").textContent = todayHasSales
      ? `${todaySalesFiltered.length} bill${todaySalesFiltered.length === 1 ? "" : "s"} today`
      : "No sales today yet";

    $("kpiCogs").textContent = formatINR(todayCogs);
    $("kpiTodayBought").textContent = `Bought today: ${formatINR(todayBought)} · Period COGS: ${formatINR(totalCogs)}`;

    const todayCard = $("kpiTodayProfitCard");
    if (todayHasSales) {
      $("kpiTodayProfit").textContent = `${todayProfit > 0 ? "+" : ""}${formatINR(todayProfit)}`;
      if (todayCard) {
        todayCard.classList.toggle("kpi-highlight", todayProfit >= 0);
        todayCard.classList.toggle("kpi-loss", todayProfit < 0);
      }
      const tMargin = todayRev > 0 ? ((todayProfit / todayRev) * 100).toFixed(1) : "0.0";
      $("kpiTodayMargin").textContent = todayProfit >= 0
        ? `Today's margin (${tMargin}%)`
        : `Today's loss (sold below buy cost: ${tMargin}%)`;
    } else {
      $("kpiTodayProfit").textContent = formatINR(0);
      if (todayCard) {
        todayCard.classList.remove("kpi-highlight");
        todayCard.classList.remove("kpi-loss");
      }
      $("kpiTodayMargin").textContent = "Waiting for today's sales";
    }

    const profitCard = $("kpiProfitCard");
    $("kpiProfit").textContent = hasSales
      ? `${totalProfit > 0 ? "+" : ""}${formatINR(totalProfit)}`
      : formatINR(0);
    if (profitCard) {
      profitCard.classList.toggle("kpi-highlight", hasSales);
      profitCard.classList.toggle("kpi-loss", hasSales && totalProfit < 0);
    }
    $("kpiMargin").textContent = hasSales
      ? (totalProfit >= 0
          ? `Sales ${formatINR(totalRevenue)} − COGS ${formatINR(totalCogs)} (${marginPct.toFixed(1)}%)`
          : `Loss: Sales ${formatINR(totalRevenue)} − COGS ${formatINR(totalCogs)} (${marginPct.toFixed(1)}%)`)
      : (totalPurchased > 0 ? "Waiting for customer sale" : "0.0% profit margin");

    renderProfitChart(filteredSales, filteredSaleItems, saleMap);
    renderAlertsWidget();
    renderReportTables(filteredSales, filteredSaleItems, saleMap);
  }

  function renderProfitChart(salesList, saleItemsList, saleMap) {
    const container = $("profitChartContainer");
    const hoverBar = $("chartHoverBar");
    const mode = state.chartMode || "monthly";

    if (mode === "monthly") {
      $("chartTitle").textContent = "Monthly Sales & Profit Graph";
      $("chartSubtitle").textContent = "Sales revenue, buying cost & net profit per month";
    } else if (mode === "daily") {
      $("chartTitle").textContent = "Date-wise Sales & Profit Graph";
      $("chartSubtitle").textContent = "Daily revenue, buying cost & net profit breakdown";
    } else {
      $("chartTitle").textContent = "Product-wise Sales & Profit Graph";
      $("chartSubtitle").textContent = "Compare which product brings the highest revenue & profit";
    }

    if (!salesList.length || !saleItemsList.length) {
      container.innerHTML = `<div class="chart-empty">No customer sales recorded yet. Buying from farmers/vendors adds stock to inventory — the profit graph appears only after you sell to a customer.</div>`;
      if (hoverBar) hoverBar.innerHTML = `No customer sales yet — profit &amp; graph update only when sold to a customer.`;
      return;
    }

    const buckets = new Map();
    const addProductQty = (bucket, productName, unit, qty) => {
      const k = `${productName}__${unit}`;
      if (!bucket.prodMap.has(k)) bucket.prodMap.set(k, { name: productName, unit, qty: 0 });
      bucket.prodMap.get(k).qty = round3(bucket.prodMap.get(k).qty + (Number(qty) || 0));
    };

    if (mode === "monthly" || mode === "daily") {
      saleItemsList.forEach((si) => {
        const sale = saleMap.get(si.sale_id);
        if (!sale) return;
        const d = sale.sale_date || "Unknown";
        const key = mode === "monthly" ? d.slice(0, 7) : d;
        if (!buckets.has(key)) {
          buckets.set(key, {
            key,
            label: mode === "monthly" ? formatMonthLabel(key) : formatShortDate(key),
            fullLabel: mode === "monthly" ? formatMonthLabel(key) : key,
            rev: 0,
            cost: 0,
            profit: 0,
            saleIds: new Set(),
            prodMap: new Map()
          });
        }
        const b = buckets.get(key);
        b.rev += Number(si.line_revenue) || 0;
        b.cost += Number(si.line_cost) || 0;
        b.profit += Number(si.line_profit) || 0;
        b.saleIds.add(si.sale_id);
        addProductQty(b, si.product_name, si.unit, si.qty_sold);
      });
    } else {
      saleItemsList.forEach((si) => {
        const key = si.product_id || si.product_name;
        if (!buckets.has(key)) {
          buckets.set(key, {
            key,
            label: si.product_name,
            fullLabel: si.product_name,
            rev: 0,
            cost: 0,
            profit: 0,
            saleIds: new Set(),
            prodMap: new Map()
          });
        }
        const b = buckets.get(key);
        b.rev += Number(si.line_revenue) || 0;
        b.cost += Number(si.line_cost) || 0;
        b.profit += Number(si.line_profit) || 0;
        b.saleIds.add(si.sale_id);
        addProductQty(b, si.product_name, si.unit, si.qty_sold);
      });
    }

    let entries = Array.from(buckets.values());
    if (mode === "monthly" || mode === "daily") {
      entries.sort((a, b) => a.key.localeCompare(b.key));
      entries = entries.slice(-12);
    } else {
      entries.sort((a, b) => b.profit - a.profit);
      entries = entries.slice(0, 10);
    }

    const maxVal = Math.max(
      1,
      ...entries.map((g) => Math.max(g.rev, g.cost, Math.abs(g.profit)))
    );

    const formatProductsList = (prodMap) =>
      Array.from(prodMap.values())
        .map((p) => `${formatQty(p.qty, p.unit)} ${p.name}`)
        .join(", ");

    container.innerHTML = entries.map((g, idx) => {
      const hRev = Math.max(4, Math.round((g.rev / maxVal) * 145));
      const hCost = Math.max(4, Math.round((g.cost / maxVal) * 145));
      const hProf = Math.max(4, Math.round((Math.abs(g.profit) / maxVal) * 145));
      const prodSummary = formatProductsList(g.prodMap);
      return `
        <div class="chart-col" data-chart-idx="${idx}" title="${escapeHtml(g.fullLabel)}: Revenue ${formatINR(g.rev)}, Cost ${formatINR(g.cost)}, Profit ${formatINR(g.profit)} | ${escapeHtml(prodSummary)}">
          <div class="chart-top-val ${g.profit < 0 ? "is-loss" : ""}">${g.profit >= 0 ? "+" : ""}${escapeHtml(formatCompactRupee(g.profit))}</div>
          <div class="chart-bars">
            <div class="chart-bar bar-rev" style="height:${hRev}px"></div>
            <div class="chart-bar bar-cost" style="height:${hCost}px"></div>
            <div class="chart-bar ${g.profit >= 0 ? "bar-profit" : "bar-loss"}" style="height:${hProf}px"></div>
          </div>
          <div class="chart-label">${escapeHtml(g.label)}</div>
        </div>
      `;
    }).join("");

    const showBarDetails = (idx) => {
      const g = entries[idx];
      if (!g || !hoverBar) return;
      container.querySelectorAll(".chart-col").forEach((c) => c.classList.remove("selected"));
      const activeCol = container.querySelector(`[data-chart-idx="${idx}"]`);
      if (activeCol) activeCol.classList.add("selected");
      const prodSummary = formatProductsList(g.prodMap);
      const margin = g.rev > 0 ? ((g.profit / g.rev) * 100).toFixed(1) : "0.0";
      hoverBar.innerHTML = `
        <strong>${escapeHtml(g.fullLabel)}</strong>
        <span>Bills: <strong>${g.saleIds.size}</strong></span>
        <span>Revenue: <strong>${formatINR(g.rev)}</strong></span>
        <span>Cost: <strong>${formatINR(g.cost)}</strong></span>
        <span class="${g.profit >= 0 ? "profit-pos" : "profit-neg"}">Net Profit: ${g.profit >= 0 ? "+" : ""}${formatINR(g.profit)} (${margin}%)</span>
        <span class="sub-text" style="margin:0;">Sold: ${escapeHtml(prodSummary)}</span>
      `;
    };

    container.querySelectorAll(".chart-col").forEach((col) => {
      const idx = Number(col.getAttribute("data-chart-idx"));
      col.addEventListener("mouseenter", () => showBarDetails(idx));
      col.addEventListener("click", () => showBarDetails(idx));
    });
    if (entries.length) showBarDetails(entries.length - 1);
  }

  function renderAlertsWidget() {
    const list = $("alertsList");
    const alerts = [];

    state.products.forEach((p) => {
      const sum = getProductStockSummary(p);
      const thresh = Number(p.low_stock_alert) || 0;
      if (sum.remaining <= 0) {
        alerts.push({
          type: "danger",
          title: `${p.name} is Out of Stock`,
          sub: `Last bought from: ${sum.farmersList[0] || "N/A"}`,
          action: `<button type="button" class="btn btn-sm btn-outline" data-restock-prod="${escapeHtml(p.id)}">Restock</button>`
        });
      } else if (sum.remaining <= thresh) {
        alerts.push({
          type: "warn",
          title: `Low Stock: ${p.name}`,
          sub: `Only ${formatQty(sum.remaining, p.unit)} remaining`,
          action: `<button type="button" class="btn btn-sm btn-outline" data-restock-prod="${escapeHtml(p.id)}">+ Buy</button>`
        });
      }
    });

    state.batches.filter((b) => b.payment_status === "pending").forEach((b) => {
      alerts.push({
        type: "warn",
        title: `Pending Payment to ${b.farmer_name}`,
        sub: `${formatINR(b.total_buy_cost)} · ${b.purchase_date}`,
        action: `<button type="button" class="btn btn-sm btn-primary" data-mark-batch-paid="${escapeHtml(b.id)}">Mark Paid</button>`
      });
    });

    state.sales.filter((s) => s.payment_status === "pending").forEach((s) => {
      alerts.push({
        type: "warn",
        title: `Customer Due (${s.customer_name})`,
        sub: `Bill ${s.bill_number} · ${formatINR(s.total_revenue)}`,
        action: `<button type="button" class="btn btn-sm btn-primary" data-mark-sale-paid="${escapeHtml(s.id)}">Paid ✓</button>`
      });
    });

    if (!alerts.length) {
      list.innerHTML = `<div class="empty-state">All stock levels &amp; payments look healthy!</div>`;
      return;
    }

    list.innerHTML = alerts.map((a) => `
      <div class="alert-item alert-${a.type}">
        <div>
          <strong>${escapeHtml(a.title)}</strong>
          <small>${escapeHtml(a.sub)}</small>
        </div>
        ${a.action}
      </div>
    `).join("");
  }

  function buildTimeReportBuckets(mode, filteredSaleItems, saleMap) {
    const map = new Map();
    filteredSaleItems.forEach((si) => {
      const sale = saleMap.get(si.sale_id);
      if (!sale) return;
      const d = sale.sale_date || "Unknown";
      const key = mode === "monthly" ? d.slice(0, 7) : d;
      if (!map.has(key)) {
        map.set(key, {
          key,
          label: mode === "monthly" ? formatMonthLabel(key) : key,
          saleIds: new Set(),
          prodMap: new Map(),
          rev: 0,
          cost: 0,
          profit: 0
        });
      }
      const bucket = map.get(key);
      bucket.saleIds.add(si.sale_id);
      bucket.rev += Number(si.line_revenue) || 0;
      bucket.cost += Number(si.line_cost) || 0;
      bucket.profit += Number(si.line_profit) || 0;

      const pk = `${si.product_name}__${si.unit}`;
      if (!bucket.prodMap.has(pk)) bucket.prodMap.set(pk, { name: si.product_name, unit: si.unit, qty: 0 });
      bucket.prodMap.get(pk).qty = round3(bucket.prodMap.get(pk).qty + (Number(si.qty_sold) || 0));
    });
    return Array.from(map.values()).sort((a, b) => b.key.localeCompare(a.key));
  }

  function renderReportTables(filteredSales, filteredSaleItems, saleMap) {
    const tab = state.reportTab || "product";
    $("reportPanelProduct").classList.toggle("hidden", tab !== "product");
    $("reportPanelMonthly").classList.toggle("hidden", tab !== "monthly");
    $("reportPanelDaily").classList.toggle("hidden", tab !== "daily");

    // 1. Product-wise Profit Table
    const prodBody = $("productProfitTableBody");
    const prodList = (state.dashProductId && state.dashProductId !== "all")
      ? state.products.filter((p) => p.id === state.dashProductId)
      : state.products;

    if (!prodList.length && !filteredSaleItems.length) {
      prodBody.innerHTML = `<tr><td colspan="8" class="empty-state">No products recorded yet. Click "+ Buy from Farmer" to add inventory.</td></tr>`;
    } else {
      prodBody.innerHTML = prodList.map((p) => {
        const sum = getProductStockSummary(p);
        const pSales = filteredSaleItems.filter((si) => si.product_id === p.id);
        const qtySold = pSales.reduce((a, x) => a + (Number(x.qty_sold) || 0), 0);
        const rev = pSales.reduce((a, x) => a + (Number(x.line_revenue) || 0), 0);
        const cost = pSales.reduce((a, x) => a + (Number(x.line_cost) || 0), 0);
        const profit = pSales.reduce((a, x) => a + (Number(x.line_profit) || 0), 0);
        const margin = rev > 0 ? (profit / rev) * 100 : 0;
        const profitCell = qtySold > 0
          ? `<td class="num ${profit > 0 ? "profit-pos" : profit < 0 ? "profit-neg" : ""}">${profit > 0 ? "+" : ""}${formatINR(profit)}</td>`
          : `<td class="num"><span class="sub-text" style="margin:0;">₹0.00 (Not sold)</span></td>`;

        return `
          <tr>
            <td><strong>${escapeHtml(p.name)}</strong><span class="sub-text">${escapeHtml(p.category)}</span></td>
            <td class="num">${escapeHtml(formatQty(sum.totalBought, p.unit))}</td>
            <td class="num">${escapeHtml(formatQty(qtySold, p.unit))}</td>
            <td class="num"><strong>${escapeHtml(formatQty(sum.remaining, p.unit))}</strong></td>
            <td class="num">${formatINR(rev)}</td>
            <td class="num">${formatINR(cost)}</td>
            ${profitCell}
            <td class="num">${qtySold > 0 ? `${margin.toFixed(1)}%` : "—"}</td>
          </tr>
        `;
      }).join("");
    }

    // 2. Month-wise Sales & Products Table
    const monthlyRows = buildTimeReportBuckets("monthly", filteredSaleItems, saleMap);
    const monthlyBody = $("monthlyReportTableBody");
    if (!monthlyRows.length) {
      monthlyBody.innerHTML = `<tr><td colspan="7" class="empty-state">No monthly sales data for this filter.</td></tr>`;
    } else {
      monthlyBody.innerHTML = monthlyRows.map((m) => {
        const margin = m.rev > 0 ? (m.profit / m.rev) * 100 : 0;
        const prods = Array.from(m.prodMap.values())
          .map((p) => `${formatQty(p.qty, p.unit)} ${p.name}`)
          .join(" · ");
        return `
          <tr>
            <td><strong>${escapeHtml(m.label)}</strong></td>
            <td class="num">${m.saleIds.size}</td>
            <td>${escapeHtml(prods || "—")}</td>
            <td class="num">${formatINR(m.rev)}</td>
            <td class="num">${formatINR(m.cost)}</td>
            <td class="num ${m.profit >= 0 ? "profit-pos" : "profit-neg"}">${m.profit >= 0 ? "+" : ""}${formatINR(m.profit)}</td>
            <td class="num">${margin.toFixed(1)}%</td>
          </tr>
        `;
      }).join("");
    }

    // 3. Date-wise Sales & Products Table
    const dailyRows = buildTimeReportBuckets("daily", filteredSaleItems, saleMap);
    const dailyBody = $("dailyReportTableBody");
    if (!dailyRows.length) {
      dailyBody.innerHTML = `<tr><td colspan="7" class="empty-state">No date-wise sales data for this filter.</td></tr>`;
    } else {
      dailyBody.innerHTML = dailyRows.map((d) => {
        const margin = d.rev > 0 ? (d.profit / d.rev) * 100 : 0;
        const prods = Array.from(d.prodMap.values())
          .map((p) => `${formatQty(p.qty, p.unit)} ${p.name}`)
          .join(" · ");
        return `
          <tr>
            <td><strong>${escapeHtml(d.key)}</strong><span class="sub-text">${escapeHtml(formatShortDate(d.key))}</span></td>
            <td class="num">${d.saleIds.size}</td>
            <td>${escapeHtml(prods || "—")}</td>
            <td class="num">${formatINR(d.rev)}</td>
            <td class="num">${formatINR(d.cost)}</td>
            <td class="num ${d.profit >= 0 ? "profit-pos" : "profit-neg"}">${d.profit >= 0 ? "+" : ""}${formatINR(d.profit)}</td>
            <td class="num">${margin.toFixed(1)}%</td>
          </tr>
        `;
      }).join("");
    }
  }

  // -------------------------------------------------------------------------
  // 2. INVENTORY & FARMER PURCHASES
  // -------------------------------------------------------------------------

  function renderInventory() {
    const search = ($("invSearchInput").value || "").trim().toLowerCase();
    const cat = $("invCategoryFilter").value;
    const dateFilter = ($("invDateFilter") && $("invDateFilter").value) ? $("invDateFilter").value : "all";
    const statusFilter = $("invStatusFilter").value;
    const today = todayISO();
    const yesterday = daysAgoISO(1);

    const matchesBatchDate = (dateStr) => {
      if (dateFilter === "all") return true;
      if (dateFilter === "today") return dateStr === today;
      if (dateFilter === "yesterday") return dateStr === yesterday;
      if (dateFilter === "month") return (dateStr || "").slice(0, 7) === today.slice(0, 7);
      return true;
    };

    // Toggle panels
    if (state.invSubTab === "summary") {
      $("invSummaryPanel").classList.remove("hidden");
      $("invBatchesPanel").classList.add("hidden");
    } else {
      $("invSummaryPanel").classList.add("hidden");
      $("invBatchesPanel").classList.remove("hidden");
    }

    // 1. Product Summary Table
    const summaryRows = state.products
      .map((p) => getProductStockSummary(p))
      .filter((s) => {
        if (cat !== "all" && s.product.category !== cat) return false;
        if (search) {
          const hay = `${s.product.name} ${s.product.category} ${s.farmersList.join(" ")}`.toLowerCase();
          if (!hay.includes(search)) return false;
        }
        const thresh = Number(s.product.low_stock_alert) || 0;
        const hasDue = s.batches.some((b) => b.payment_status === "pending");
        if (statusFilter === "in_stock" && s.remaining <= 0) return false;
        if (statusFilter === "low_stock" && !(s.remaining > 0 && s.remaining <= thresh)) return false;
        if (statusFilter === "out_of_stock" && s.remaining > 0) return false;
        if (statusFilter === "due" && !hasDue) return false;
        return true;
      });

    const summaryBody = $("invSummaryBody");
    if (!summaryRows.length) {
      summaryBody.innerHTML = `<tr><td colspan="8" class="empty-state">No matching products found. Click "+ Add Stock / Farmer Purchase" to begin.</td></tr>`;
    } else {
      summaryBody.innerHTML = summaryRows.map((s) => {
        const p = s.product;
        const thresh = Number(p.low_stock_alert) || 0;
        let statusBadge = `<span class="badge badge-green">In Stock</span>`;
        if (s.remaining <= 0) statusBadge = `<span class="badge badge-red">Out of Stock</span>`;
        else if (s.remaining <= thresh) statusBadge = `<span class="badge badge-amber">Low Stock</span>`;

        return `
          <tr>
            <td>
              <strong>${escapeHtml(p.name)}</strong>
              <span class="sub-text">${escapeHtml(p.category)} · Unit: ${escapeHtml(p.unit)}</span>
            </td>
            <td class="num"><strong>${escapeHtml(formatQty(s.remaining, p.unit))}</strong></td>
            <td class="num">${formatINR(s.avgBuyPrice)} <span class="sub-text">per ${escapeHtml(p.unit)}</span></td>
            <td class="num">${formatINR(p.default_sell_price)} <span class="sub-text">per ${escapeHtml(p.unit)}</span></td>
            <td class="num">${formatINR(s.stockValue)}</td>
            <td>${s.farmersList.length ? escapeHtml(s.farmersList.join(", ")) : "—"}</td>
            <td>${statusBadge}</td>
            <td class="actions-col">
              <div class="row-actions">
                <button type="button" class="btn btn-sm btn-primary" data-restock-prod="${escapeHtml(p.id)}">+ Stock</button>
                ${s.remaining > 0 ? `<button type="button" class="btn btn-sm btn-gold" data-sell-prod="${escapeHtml(p.id)}">Sell</button>` : ""}
                <button type="button" class="btn btn-sm btn-outline" data-edit-prod="${escapeHtml(p.id)}">Edit</button>
                <button type="button" class="btn btn-sm btn-danger" data-delete-prod="${escapeHtml(p.id)}" title="Delete product &amp; all its stock">Del</button>
              </div>
            </td>
          </tr>
        `;
      }).join("");
    }

    // 2. Farmer Purchase Batches Ledger
    const prodMap = new Map(state.products.map((p) => [p.id, p]));
    const batchRows = state.batches.filter((b) => {
      const p = prodMap.get(b.product_id);
      if (!matchesBatchDate(b.purchase_date)) return false;
      if (cat !== "all" && (!p || p.category !== cat)) return false;
      if (search) {
        const hay = `${p ? p.name : ""} ${b.farmer_name} ${b.farmer_contact} ${b.notes || ""}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      if (statusFilter === "due" && b.payment_status !== "pending") return false;
      if (statusFilter === "in_stock" && Number(b.qty_remaining) <= 0) return false;
      if (statusFilter === "out_of_stock" && Number(b.qty_remaining) > 0) return false;
      return true;
    });

    const batchesBody = $("invBatchesBody");
    if (!batchRows.length) {
      batchesBody.innerHTML = `<tr><td colspan="9" class="empty-state">No farmer purchase batches recorded yet.</td></tr>`;
    } else {
      batchesBody.innerHTML = batchRows.map((b) => {
        const p = prodMap.get(b.product_id);
        const unit = p ? p.unit : "";
        const payBadge = b.payment_status === "paid"
          ? `<button type="button" class="badge badge-green badge-clickable" data-toggle-batch-pay="${escapeHtml(b.id)}" title="Click to mark Pending">Paid ✓</button>`
          : `<button type="button" class="badge badge-amber badge-clickable" data-toggle-batch-pay="${escapeHtml(b.id)}" title="Click to mark Paid">Due / Pending</button>`;

        const contactHtml = b.farmer_contact
          ? `<a class="sub-text" href="tel:${escapeHtml(b.farmer_contact)}">📞 ${escapeHtml(b.farmer_contact)}</a>`
          : `<span class="sub-text">No phone</span>`;

        return `
          <tr>
            <td>${formatPurchaseDayBadge(b.purchase_date)}<span class="sub-text">${escapeHtml(b.purchase_date)}</span></td>
            <td><strong>${escapeHtml(p ? p.name : "Deleted Product")}</strong>${b.notes ? `<span class="sub-text">${escapeHtml(b.notes)}</span>` : ""}</td>
            <td><strong>${escapeHtml(b.farmer_name)}</strong>${contactHtml}</td>
            <td class="num">${escapeHtml(formatQty(b.qty_bought, unit))}</td>
            <td class="num"><strong>${escapeHtml(formatQty(b.qty_remaining, unit))}</strong></td>
            <td class="num">${formatINR(b.buy_price_per_unit)}/${escapeHtml(unit)}</td>
            <td class="num"><strong>${formatINR(b.total_buy_cost)}</strong></td>
            <td>${payBadge}</td>
            <td class="actions-col">
              <div class="row-actions">
                <button type="button" class="btn btn-sm btn-outline" data-edit-batch="${escapeHtml(b.id)}">Edit</button>
                <button type="button" class="btn btn-sm btn-danger" data-delete-batch="${escapeHtml(b.id)}">Del</button>
              </div>
            </td>
          </tr>
        `;
      }).join("");
    }
  }

  // -------------------------------------------------------------------------
  // 3. SELL / BILLING VIEW
  // -------------------------------------------------------------------------

  function renderSellDropdown() {
    const select = $("sellProductSelect");
    const prevVal = select.value;
    const inStock = state.products
      .map((p) => getProductStockSummary(p))
      .filter((s) => s.remaining - getCartQtyForProduct(s.product.id) > 0.0001);

    if (!inStock.length) {
      select.innerHTML = `<option value="">-- No products in stock (Add stock first) --</option>`;
      $("sellStockInfo").textContent = "Add inventory from a farmer first to start selling.";
      onSellProductChanged();
      renderSellAvailableStockList();
      return;
    }

    select.innerHTML = `<option value="">-- Choose a product in stock --</option>` +
      inStock.map((s) => {
        const leftAfterCart = round3(s.remaining - getCartQtyForProduct(s.product.id));
        return `<option value="${escapeHtml(s.product.id)}">${escapeHtml(s.product.name)} — ${escapeHtml(formatQty(leftAfterCart, s.product.unit))} left (Avg cost ${formatINR(s.avgBuyPrice)}/${escapeHtml(s.product.unit)})</option>`;
      }).join("");

    if (prevVal && inStock.some((s) => s.product.id === prevVal)) {
      select.value = prevVal;
    }
    onSellProductChanged();
    renderSellAvailableStockList();
  }

  function formatPurchaseDayBadge(dateStr) {
    const today = todayISO();
    const yesterday = daysAgoISO(1);
    if (dateStr === today) return `<span class="badge badge-green">Today</span>`;
    if (dateStr === yesterday) return `<span class="badge badge-amber">Yesterday</span>`;
    return `<span class="badge badge-neutral">${escapeHtml(dateStr || "—")}</span>`;
  }

  function renderSellAvailableStockList() {
    const body = $("sellAvailableStockBody");
    if (!body) return;
    const prodMap = new Map(state.products.map((p) => [p.id, p]));
    const activeBatches = state.batches
      .filter((b) => Number(b.qty_remaining) > 0.0001)
      .slice()
      .sort((a, b) => (b.purchase_date || "").localeCompare(a.purchase_date || ""));

    const sub = $("sellStockPanelSub");
    if (sub) {
      sub.textContent = state.mode === "cloud"
        ? "Synced remaining stock across all purchase dates (Yesterday, Earlier & Today)."
        : "Showing all remaining stock in this browser from Today, Yesterday & earlier dates.";
    }

    if (!activeBatches.length) {
      body.innerHTML = `<tr><td colspan="7" class="empty-state">No remaining stock found in this browser. Click "+ Buy More Stock" to add farmer purchases, or connect Cloud Sync in Settings if your stock was entered on another phone/computer.</td></tr>`;
      return;
    }

    body.innerHTML = activeBatches.map((b) => {
      const p = prodMap.get(b.product_id);
      if (!p) return "";
      return `
        <tr>
          <td>${formatPurchaseDayBadge(b.purchase_date)}<span class="sub-text">${escapeHtml(b.purchase_date || "")}</span></td>
          <td><strong>${escapeHtml(p.name)}</strong><span class="sub-text">${escapeHtml(p.category)}</span></td>
          <td>${escapeHtml(b.farmer_name || "—")}</td>
          <td class="num"><strong>${escapeHtml(formatQty(b.qty_remaining, p.unit))}</strong></td>
          <td class="num">${formatINR(b.buy_price_per_unit)}/${escapeHtml(p.unit)}</td>
          <td class="num">${Number(p.default_sell_price) > 0 ? `${formatINR(p.default_sell_price)}/${escapeHtml(p.unit)}` : "—"}</td>
          <td class="actions-col">
            <button type="button" class="btn btn-sm btn-gold" data-pick-sell-prod="${escapeHtml(p.id)}">Select →</button>
          </td>
        </tr>
      `;
    }).join("");
  }

  function onSellProductChanged() {
    const prodId = $("sellProductSelect").value;
    const p = state.products.find((x) => x.id === prodId);
    if (!p) {
      $("sellUnitLabel").textContent = "unit";
      $("sellUnitLabelPrice").textContent = "unit";
      $("sellStockInfo").textContent = "";
      $("liveLinePreview").classList.add("hidden");
      return;
    }
    const sum = getProductStockSummary(p);
    const alreadyInCart = getCartQtyForProduct(p.id);
    const available = round3(sum.remaining - alreadyInCart);

    $("sellUnitLabel").textContent = p.unit;
    $("sellUnitLabelPrice").textContent = p.unit;
    $("sellQty").max = available;
    $("sellStockInfo").textContent = `Available to sell: ${formatQty(available, p.unit)} · Avg Buy Price: ${formatINR(sum.avgBuyPrice)}/${p.unit}`;

    if (!$("sellUnitPrice").value || Number($("sellUnitPrice").value) === 0 || $("sellUnitPrice").dataset.autoProd !== p.id) {
      $("sellUnitPrice").value = Number(p.default_sell_price) > 0 ? Number(p.default_sell_price) : "";
      $("sellUnitPrice").dataset.autoProd = p.id;
    }
    updateSellLinePreview();
  }

  function updateSellLinePreview(source = "unitPrice") {
    const prodId = $("sellProductSelect").value;
    const p = state.products.find((x) => x.id === prodId);
    const qty = Number($("sellQty").value) || 0;
    const totalInput = $("sellLineTotal");

    if (source === "lineTotal") {
      const total = Number(totalInput.value) || 0;
      totalInput.dataset.manualTotal = totalInput.value !== "" ? "1" : "";
      if (qty > 0) {
        $("sellUnitPrice").value = round2(total / qty);
      }
    } else {
      totalInput.dataset.manualTotal = "";
      const unitPrice = Number($("sellUnitPrice").value) || 0;
      if (qty > 0 && unitPrice >= 0) {
        totalInput.value = round2(qty * unitPrice);
      } else {
        totalInput.value = "";
      }
    }

    const unitPrice = Number($("sellUnitPrice").value) || 0;
    const previewBox = $("liveLinePreview");
    if (!p || qty <= 0) {
      previewBox.classList.add("hidden");
      return;
    }

    const alreadyInCart = getCartQtyForProduct(p.id);
    const fifo = computeFifoAllocation(p.id, qty, alreadyInCart);
    const lineRevenue = (totalInput.dataset.manualTotal === "1" && totalInput.value !== "")
      ? round2(Number(totalInput.value) || 0)
      : round2(qty * unitPrice);
    const lineCost = fifo.totalCost;
    const lineProfit = round2(lineRevenue - lineCost);
    const margin = lineRevenue > 0 ? (lineProfit / lineRevenue) * 100 : 0;

    previewBox.classList.remove("hidden");
    previewBox.classList.toggle("is-loss", lineProfit < 0);
    $("prevLineRevenue").textContent = formatINR(lineRevenue);
    $("prevLineCost").textContent = fifo.ok ? formatINR(lineCost) : `Exceeds stock by ${formatQty(fifo.shortfall, p.unit)}`;
    $("prevLineProfit").textContent = `${lineProfit >= 0 ? "+" : ""}${formatINR(lineProfit)} (${margin.toFixed(1)}%)`;
  }

  function buildValidatedSellLine() {
    const prodId = $("sellProductSelect").value;
    const p = state.products.find((x) => x.id === prodId);
    if (!p) {
      showToast("Please select a product from stock.", "error");
      return null;
    }
    const qty = Number($("sellQty").value);
    const unitPrice = Number($("sellUnitPrice").value);
    if (!qty || qty <= 0) {
      showToast("Enter a valid quantity to sell.", "error");
      return null;
    }
    if (isNaN(unitPrice) || unitPrice < 0) {
      showToast("Enter a valid selling price.", "error");
      return null;
    }

    const alreadyInCart = getCartQtyForProduct(p.id);
    const fifo = computeFifoAllocation(p.id, qty, alreadyInCart);
    if (!fifo.ok) {
      showToast(`Not enough stock! Short by ${formatQty(fifo.shortfall, p.unit)}.`, "error");
      return null;
    }

    const totalInput = $("sellLineTotal");
    const lineRevenue = (totalInput && totalInput.dataset.manualTotal === "1" && totalInput.value !== "")
      ? round2(Number(totalInput.value) || 0)
      : round2(qty * unitPrice);
    const lineCost = fifo.totalCost;
    const lineProfit = round2(lineRevenue - lineCost);
    const effectiveRate = qty > 0 ? round2(lineRevenue / qty) : round2(unitPrice);

    return {
      productId: p.id,
      productName: p.name,
      unit: p.unit,
      qty: round3(qty),
      sellPricePerUnit: effectiveRate,
      lineRevenue,
      lineCost,
      lineProfit
    };
  }

  function renderBillCart() {
    const list = $("billCartList");
    const clearBtn = $("clearCartBtn");
    const completeBtn = $("completeBillBtn");

    if (!state.cart.length) {
      list.innerHTML = `<div class="empty-cart">No items added yet. Select a product on the left to add it to this bill.</div>`;
      clearBtn.classList.add("hidden");
      completeBtn.disabled = true;
      $("billTotalRevenue").textContent = "₹0.00";
      $("billTotalCost").textContent = "₹0.00";
      $("billTotalProfit").textContent = "₹0.00 (0%)";
      return;
    }

    clearBtn.classList.remove("hidden");
    completeBtn.disabled = false;

    let totRev = 0;
    let totCost = 0;
    let totProfit = 0;

    list.innerHTML = state.cart.map((item, idx) => {
      totRev += item.lineRevenue;
      totCost += item.lineCost;
      totProfit += item.lineProfit;
      return `
        <div class="cart-item">
          <div class="cart-item-info">
            <strong>${escapeHtml(item.productName)}</strong>
            <small>${escapeHtml(formatQty(item.qty, item.unit))} × ${formatINR(item.sellPricePerUnit)} · Cost ${formatINR(item.lineCost)}</small>
          </div>
          <div class="cart-item-right">
            <div>
              <strong class="tabular">${formatINR(item.lineRevenue)}</strong>
              <small class="sub-text ${item.lineProfit >= 0 ? "profit-pos" : "profit-neg"}">
                Profit ${item.lineProfit >= 0 ? "+" : ""}${formatINR(item.lineProfit)}
              </small>
            </div>
            <button type="button" class="cart-item-remove" data-remove-cart="${idx}" title="Remove">×</button>
          </div>
        </div>
      `;
    }).join("");

    const margin = totRev > 0 ? (totProfit / totRev) * 100 : 0;
    $("billTotalRevenue").textContent = formatINR(totRev);
    $("billTotalCost").textContent = formatINR(totCost);
    const profitLine = $("billTotalProfit").closest(".bill-total-line");
    profitLine.classList.toggle("is-loss", totProfit < 0);
    $("billTotalProfit").textContent = `${totProfit >= 0 ? "+" : ""}${formatINR(totProfit)} (${margin.toFixed(1)}%)`;
  }

  async function finalizeBillSale() {
    if (!state.cart.length) return;

    const btn = $("completeBillBtn");
    btn.disabled = true;
    btn.textContent = "Processing Sale...";

    try {
      // Recalculate exact FIFO allocations fresh against current stock
      const reservedOffset = {};
      const preparedItems = [];
      const batchNewRemainings = new Map();

      for (const item of state.cart) {
        const offset = reservedOffset[item.productId] || 0;
        const fifo = computeFifoAllocation(item.productId, item.qty, offset);
        if (!fifo.ok) {
          throw new Error(`Insufficient stock for ${item.productName} (short by ${formatQty(fifo.shortfall, item.unit)})`);
        }
        reservedOffset[item.productId] = round3(offset + item.qty);

        // Track cumulative batch deductions
        fifo.allocations.forEach((al) => {
          const origBatch = state.batches.find((b) => b.id === al.batch_id);
          const cur = batchNewRemainings.has(al.batch_id)
            ? batchNewRemainings.get(al.batch_id)
            : Number(origBatch.qty_remaining);
          batchNewRemainings.set(al.batch_id, round3(Math.max(0, cur - al.qty)));
        });

        const lineCost = fifo.totalCost;
        const lineProfit = round2(item.lineRevenue - lineCost);

        preparedItems.push({
          ...item,
          lineCost,
          lineProfit,
          allocations: fifo.allocations
        });
      }

      const totalRevenue = round2(preparedItems.reduce((s, x) => s + x.lineRevenue, 0));
      const totalCost = round2(preparedItems.reduce((s, x) => s + x.lineCost, 0));
      const totalProfit = round2(totalRevenue - totalCost);

      const billNumber = "GO-" + new Date().toISOString().replace(/[-:T.Z]/g, "").slice(2, 12);
      const paymentMode = $("salePaymentMode").value || "UPI";
      const saleRecord = {
        bill_number: billNumber,
        customer_name: ($("saleCustomerName").value || "").trim() || "Direct Customer",
        customer_contact: ($("saleCustomerPhone").value || "").trim(),
        payment_mode: paymentMode,
        payment_status: paymentMode === "Pending" ? "pending" : "paid",
        total_revenue: totalRevenue,
        total_cost: totalCost,
        total_profit: totalProfit,
        sale_date: $("saleDate").value || todayISO(),
        notes: ($("saleNotes").value || "").trim()
      };

      const insertedSale = await dbInsert("sales", saleRecord);

      for (const item of preparedItems) {
        await dbInsert("sale_items", {
          sale_id: insertedSale.id,
          product_id: item.productId,
          product_name: item.productName,
          unit: item.unit,
          qty_sold: item.qty,
          sell_price_per_unit: item.sellPricePerUnit,
          line_revenue: item.lineRevenue,
          line_cost: item.lineCost,
          line_profit: item.lineProfit,
          batch_allocations: item.allocations
        });
      }

      for (const [batchId, newRem] of batchNewRemainings.entries()) {
        await dbUpdate("inventory_batches", batchId, { qty_remaining: newRem });
      }

      // Reset cart & inputs
      state.cart = [];
      $("saleCustomerName").value = "";
      $("saleCustomerPhone").value = "";
      $("saleNotes").value = "";
      $("sellQty").value = "";
      $("sellLineTotal").value = "";
      $("sellLineTotal").dataset.manualTotal = "";

      await loadAllData();
      showToast(`Sale ${billNumber} completed! Net Profit: ${formatINR(totalProfit)}`, "success");
      openReceiptModal(insertedSale.id);
    } catch (err) {
      showToast("Error completing sale: " + err.message, "error");
    } finally {
      btn.disabled = state.cart.length === 0;
      btn.textContent = "Complete Sale & Deduct Stock ✓";
    }
  }

  // -------------------------------------------------------------------------
  // 4. SALES HISTORY & RECEIPT MODAL
  // -------------------------------------------------------------------------

  function renderSalesHistory() {
    const search = ($("salesSearchInput").value || "").trim().toLowerCase();
    const statusFilter = $("salesStatusFilter").value;

    const itemsBySale = new Map();
    state.saleItems.forEach((si) => {
      if (!itemsBySale.has(si.sale_id)) itemsBySale.set(si.sale_id, []);
      itemsBySale.get(si.sale_id).push(si);
    });

    const filtered = state.sales.filter((s) => {
      if (statusFilter !== "all" && s.payment_status !== statusFilter) return false;
      if (search) {
        const items = itemsBySale.get(s.id) || [];
        const itemsText = items.map((i) => i.product_name).join(" ");
        const hay = `${s.bill_number} ${s.customer_name} ${s.customer_contact} ${itemsText}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    const sumRev = filtered.reduce((a, s) => a + (Number(s.total_revenue) || 0), 0);
    const sumCost = filtered.reduce((a, s) => a + (Number(s.total_cost) || 0), 0);
    const sumProf = filtered.reduce((a, s) => a + (Number(s.total_profit) || 0), 0);
    $("salesSummaryStrip").innerHTML = `
      <span>Bills: <strong>${filtered.length}</strong></span>
      <span>Revenue: <strong>${formatINR(sumRev)}</strong></span>
      <span>Cost: <strong>${formatINR(sumCost)}</strong></span>
      <span class="${sumProf >= 0 ? "profit-pos" : "profit-neg"}">Profit: ${sumProf >= 0 ? "+" : ""}${formatINR(sumProf)}</span>
    `;

    const body = $("salesHistoryBody");
    if (!filtered.length) {
      body.innerHTML = `<tr><td colspan="9" class="empty-state">No sales recorded yet. Go to "Sell &amp; Billing" to record your first sale.</td></tr>`;
      return;
    }

    body.innerHTML = filtered.map((s) => {
      const items = itemsBySale.get(s.id) || [];
      const itemSummary = items.map((i) => `${i.product_name} (${formatQty(i.qty_sold, i.unit)})`).join(", ");
      const prof = Number(s.total_profit) || 0;
      const payBadge = s.payment_status === "paid"
        ? `<button type="button" class="badge badge-green badge-clickable" data-toggle-sale-pay="${escapeHtml(s.id)}" title="Click to toggle">${escapeHtml(s.payment_mode)} · Paid</button>`
        : `<button type="button" class="badge badge-amber badge-clickable" data-toggle-sale-pay="${escapeHtml(s.id)}" title="Click to mark Paid">Pending</button>`;

      return `
        <tr>
          <td><strong>${escapeHtml(s.bill_number)}</strong></td>
          <td>${escapeHtml(s.sale_date)}</td>
          <td><strong>${escapeHtml(s.customer_name)}</strong>${s.customer_contact ? `<span class="sub-text">${escapeHtml(s.customer_contact)}</span>` : ""}</td>
          <td>${escapeHtml(itemSummary || "—")}</td>
          <td class="num">${formatINR(s.total_revenue)}</td>
          <td class="num">${formatINR(s.total_cost)}</td>
          <td class="num ${prof >= 0 ? "profit-pos" : "profit-neg"}">${prof >= 0 ? "+" : ""}${formatINR(prof)}</td>
          <td>${payBadge}</td>
          <td class="actions-col">
            <div class="row-actions">
              <button type="button" class="btn btn-sm btn-outline" data-view-receipt="${escapeHtml(s.id)}">Bill</button>
              <button type="button" class="btn btn-sm btn-danger" data-void-sale="${escapeHtml(s.id)}" title="Delete sale bill">Delete</button>
            </div>
          </td>
        </tr>
      `;
    }).join("");
  }

  function openReceiptModal(saleId) {
    const sale = state.sales.find((s) => s.id === saleId);
    if (!sale) return;
    const items = state.saleItems.filter((si) => si.sale_id === saleId);

    const rowsHtml = items.map((i) => `
      <tr>
        <td>${escapeHtml(i.product_name)}</td>
        <td class="num">${escapeHtml(formatQty(i.qty_sold, i.unit))}</td>
        <td class="num">${formatINR(i.sell_price_per_unit)}</td>
        <td class="num">${formatINR(i.line_revenue)}</td>
      </tr>
    `).join("");

    $("receiptPrintArea").innerHTML = `
      <div class="receipt-box">
        <div class="receipt-brand">
          <h2>GORKHA ORIGINS</h2>
          <p>Shelpu, Bara Sittong, Khasmahal, Kurseong, Darjeeling 734008</p>
          <p>Ph: +91 90830 34515 / +91 62967 37457</p>
        </div>
        <div class="receipt-meta">
          <div>
            <strong>Bill #:</strong> ${escapeHtml(sale.bill_number)}<br>
            <strong>Date:</strong> ${escapeHtml(sale.sale_date)}
          </div>
          <div>
            <strong>Customer:</strong> ${escapeHtml(sale.customer_name)}<br>
            ${sale.customer_contact ? `<strong>Phone:</strong> ${escapeHtml(sale.customer_contact)}<br>` : ""}
            <strong>Payment:</strong> ${escapeHtml(sale.payment_mode)} (${escapeHtml(sale.payment_status.toUpperCase())})
          </div>
        </div>
        <table class="receipt-table">
          <thead>
            <tr>
              <th>Item</th>
              <th class="num">Qty</th>
              <th class="num">Rate</th>
              <th class="num">Amount</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <div class="receipt-totals">
          <div><strong>Total Bill Amount</strong><strong>${formatINR(sale.total_revenue)}</strong></div>
          <div class="no-print-row" style="color:#656e61;font-size:12px;">
            <span>Internal Cost (Farmer Buy Cost)</span>
            <span>${formatINR(sale.total_cost)}</span>
          </div>
          <div class="no-print-row" style="color:${Number(sale.total_profit) >= 0 ? "#17723d" : "#b52b27"};font-weight:700;">
            <span>Internal Net Profit</span>
            <span>${Number(sale.total_profit) >= 0 ? "+" : ""}${formatINR(sale.total_profit)}</span>
          </div>
        </div>
        ${sale.notes ? `<p style="font-size:11.5px;color:#656e61;margin:10px 0 0;">Note: ${escapeHtml(sale.notes)}</p>` : ""}
      </div>
    `;
    openModal("receiptModal");
  }

  function voidSale(saleId) {
    const sale = state.sales.find((s) => s.id === saleId);
    if (!sale) return;
    openDeleteWarning({
      title: `Delete Sale ${sale.bill_number}?`,
      message: `Warning: You are about to delete sale bill ${sale.bill_number} (${formatINR(sale.total_revenue)} · Customer: ${sale.customer_name}).`,
      details: "Deleting this sale removes it from Revenue & Net Profit reports. Choose below whether to put the sold stock back into inventory.",
      confirmText: "Yes, Delete Sale",
      showRestoreOption: true,
      onConfirm: async (restoreStock) => {
        try {
          if (restoreStock) {
            const items = state.saleItems.filter((si) => si.sale_id === saleId);
            const restoreMap = new Map();

            items.forEach((si) => {
              const allocs = Array.isArray(si.batch_allocations) ? si.batch_allocations : [];
              allocs.forEach((al) => {
                if (!al.batch_id) return;
                restoreMap.set(al.batch_id, round3((restoreMap.get(al.batch_id) || 0) + (Number(al.qty) || 0)));
              });
            });

            for (const [batchId, addBack] of restoreMap.entries()) {
              const batch = state.batches.find((b) => b.id === batchId);
              if (batch) {
                const restored = round3(Math.min(Number(batch.qty_bought), Number(batch.qty_remaining) + addBack));
                await dbUpdate("inventory_batches", batchId, { qty_remaining: restored });
              }
            }
          }

          await dbDelete("sales", saleId);
          await loadAllData();
          showToast(
            restoreStock
              ? `Sale ${sale.bill_number} deleted & stock restored.`
              : `Sale ${sale.bill_number} deleted.`,
            "success"
          );
        } catch (err) {
          showToast("Failed to delete sale: " + err.message, "error");
        }
      }
    });
  }

  // -------------------------------------------------------------------------
  // 5. FARMERS DIRECTORY
  // -------------------------------------------------------------------------

  function renderFarmersDirectory() {
    const search = ($("farmersSearchInput").value || "").trim().toLowerCase();
    const duesFilter = $("farmersDuesFilter").value;
    const prodMap = new Map(state.products.map((p) => [p.id, p]));

    const rows = state.farmers.map((f) => {
      const fBatches = state.batches.filter(
        (b) => b.farmer_id === f.id || (!b.farmer_id && b.farmer_name.toLowerCase() === f.name.toLowerCase())
      );
      const totalBoughtAmt = fBatches.reduce((a, b) => a + (Number(b.total_buy_cost) || 0), 0);
      const pendingAmt = fBatches
        .filter((b) => b.payment_status === "pending")
        .reduce((a, b) => a + (Number(b.total_buy_cost) || 0), 0);
      const prodNames = Array.from(
        new Set(fBatches.map((b) => (prodMap.get(b.product_id) ? prodMap.get(b.product_id).name : "")).filter(Boolean))
      );

      return { farmer: f, totalBoughtAmt, pendingAmt, prodNames };
    }).filter((r) => {
      if (duesFilter === "pending" && r.pendingAmt <= 0) return false;
      if (search) {
        const hay = `${r.farmer.name} ${r.farmer.contact} ${r.farmer.village} ${r.prodNames.join(" ")}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    const body = $("farmersTableBody");
    if (!rows.length) {
      body.innerHTML = `<tr><td colspan="7" class="empty-state">No farmers recorded yet. They are added automatically when you buy stock, or click "+ Add Farmer".</td></tr>`;
      return;
    }

    body.innerHTML = rows.map((r) => {
      const f = r.farmer;
      const phoneLink = f.contact
        ? `<a href="tel:${escapeHtml(f.contact)}">📞 ${escapeHtml(f.contact)}</a>`
        : "—";
      return `
        <tr>
          <td><strong>${escapeHtml(f.name)}</strong>${f.notes ? `<span class="sub-text">${escapeHtml(f.notes)}</span>` : ""}</td>
          <td>${phoneLink}</td>
          <td>${escapeHtml(f.village || "—")}</td>
          <td>${r.prodNames.length ? escapeHtml(r.prodNames.join(", ")) : "—"}</td>
          <td class="num">${formatINR(r.totalBoughtAmt)}</td>
          <td class="num">${r.pendingAmt > 0 ? `<span class="badge badge-amber">${formatINR(r.pendingAmt)}</span>` : `<span class="badge badge-green">Settled</span>`}</td>
          <td class="actions-col">
            <div class="row-actions">
              <button type="button" class="btn btn-sm btn-primary" data-buy-farmer="${escapeHtml(f.id)}">+ Buy Stock</button>
              <button type="button" class="btn btn-sm btn-outline" data-edit-farmer="${escapeHtml(f.id)}">Edit</button>
              <button type="button" class="btn btn-sm btn-danger" data-delete-farmer="${escapeHtml(f.id)}">Del</button>
            </div>
          </td>
        </tr>
      `;
    }).join("");
  }

  // -------------------------------------------------------------------------
  // 6. PRINTING & ONLINE FORM WORK (SEPARATE LEDGER, LIST & GRAPHS)
  // -------------------------------------------------------------------------

  function isDateInPrintPeriod(dateStr) {
    if (!dateStr) return state.printPeriod === "all";
    const today = todayISO();
    if (state.printPeriod === "all") return true;
    if (state.printPeriod === "today") return dateStr === today;
    if (state.printPeriod === "week") {
      const d = new Date();
      d.setDate(d.getDate() - 6);
      const from = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
      return dateStr >= from && dateStr <= today;
    }
    if (state.printPeriod === "month") {
      return dateStr.slice(0, 7) === today.slice(0, 7);
    }
    if (state.printPeriod === "custom") {
      if (state.printDateFrom && dateStr < state.printDateFrom) return false;
      if (state.printDateTo && dateStr > state.printDateTo) return false;
      return true;
    }
    return true;
  }

  function getFilteredPrintJobs() {
    const search = ($("printSearchInput") ? $("printSearchInput").value : "").trim().toLowerCase();
    const typeFilter = state.printTypeFilter || "all";
    return (state.printJobs || []).filter((j) => {
      if (!isDateInPrintPeriod(j.work_date)) return false;
      if (typeFilter !== "all" && j.service_type !== typeFilter) return false;
      if (search) {
        const hay = `${j.work_date} ${j.service_type} ${j.work_title} ${j.customer_name} ${j.customer_contact} ${j.file_name} ${j.notes}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });
  }

  function getServiceBadgeHtml(serviceType) {
    if (serviceType === "Color Print") return `<span class="badge badge-color">Color Print</span>`;
    if (serviceType === "B&W Print") return `<span class="badge badge-bw">B&amp;W Print</span>`;
    if (serviceType === "Form Work") return `<span class="badge badge-form">Form Work</span>`;
    if (serviceType === "Mixed / Combo") return `<span class="badge badge-combo">Mixed / Combo</span>`;
    return `<span class="badge badge-neutral">${escapeHtml(serviceType)}</span>`;
  }

  function renderPrintingSection() {
    if (!$("view-printing")) return;
    const jobs = getFilteredPrintJobs();

    const totalCharge = jobs.reduce((a, j) => a + (Number(j.charge_amount) || 0), 0);
    const totalCost = jobs.reduce((a, j) => a + (Number(j.cost_amount) || 0), 0);
    const totalProfit = jobs.reduce((a, j) => a + (Number(j.profit_amount) || 0), 0);
    const margin = totalCharge > 0 ? (totalProfit / totalCharge) * 100 : 0;

    const totalBw = jobs.reduce((a, j) => a + (Number(j.bw_pages) || 0), 0);
    const totalColor = jobs.reduce((a, j) => a + (Number(j.color_pages) || 0), 0);
    const formCount = jobs.filter((j) => j.service_type === "Form Work" || j.service_type === "Mixed / Combo").length;
    const pendingDues = jobs
      .filter((j) => j.payment_status === "pending")
      .reduce((a, j) => a + (Number(j.charge_amount) || 0), 0);

    $("printKpiRevenue").textContent = formatINR(totalCharge);
    $("printKpiJobsCount").textContent = `${jobs.length} print / form entr${jobs.length === 1 ? "y" : "ies"}`;
    $("printKpiCost").textContent = formatINR(totalCost);
    $("printKpiPending").textContent = `Pending customer dues: ${formatINR(pendingDues)}`;
    $("printKpiProfit").textContent = (totalProfit >= 0 ? "+" : "") + formatINR(totalProfit);
    $("printKpiMargin").textContent = `${margin.toFixed(1)}% profit margin`;
    $("printKpiVolume").textContent = `${totalBw + totalColor} pgs · ${formCount} forms`;
    $("printKpiVolumeDetail").textContent = `${totalBw} B&W · ${totalColor} Color · ${formCount} Forms`;

    renderPrintChart(jobs);
    renderPrintTypeBreakdown(jobs);
    renderPrintTables(jobs);
  }

  function renderPrintChart(jobs) {
    const container = $("printChartContainer");
    const hoverBar = $("printChartHoverBar");
    const mode = state.printChartMode || "daily";

    if (mode === "daily") {
      $("printChartTitle").textContent = "Day-wise Print & Form Profit Graph";
      $("printChartSubtitle").textContent = "Separate revenue, expense & net profit per day";
    } else if (mode === "monthly") {
      $("printChartTitle").textContent = "Month-wise Print & Form Profit Graph";
      $("printChartSubtitle").textContent = "Separate revenue, expense & net profit per month";
    } else {
      $("printChartTitle").textContent = "Profit by Print / Form Type";
      $("printChartSubtitle").textContent = "Compare Color Print, B&W Print & Online Form Work";
    }

    if (!jobs.length) {
      container.innerHTML = `<div class="chart-empty">No print or form work entries yet. Click "+ Upload Print / Form Work" to log your first entry.</div>`;
      if (hoverBar) hoverBar.innerHTML = "Add print / form work entries to see day-wise and monthly profit charts.";
      return;
    }

    const map = new Map();
    jobs.forEach((j) => {
      const d = j.work_date || "Unknown";
      const key = mode === "monthly" ? d.slice(0, 7) : mode === "daily" ? d : (j.service_type || "Other");
      if (!map.has(key)) {
        map.set(key, {
          key,
          label: mode === "monthly" ? formatMonthLabel(key) : mode === "daily" ? formatShortDate(key) : key,
          fullLabel: mode === "monthly" ? formatMonthLabel(key) : key,
          rev: 0,
          cost: 0,
          profit: 0,
          bw: 0,
          color: 0,
          count: 0
        });
      }
      const b = map.get(key);
      b.rev += Number(j.charge_amount) || 0;
      b.cost += Number(j.cost_amount) || 0;
      b.profit += Number(j.profit_amount) || 0;
      b.bw += Number(j.bw_pages) || 0;
      b.color += Number(j.color_pages) || 0;
      b.count += 1;
    });

    let entries = Array.from(map.values());
    if (mode === "daily" || mode === "monthly") {
      entries.sort((a, b) => a.key.localeCompare(b.key));
      entries = entries.slice(-12);
    } else {
      entries.sort((a, b) => b.profit - a.profit);
    }

    const maxVal = Math.max(1, ...entries.map((g) => Math.max(g.rev, g.cost, Math.abs(g.profit))));
    container.innerHTML = entries.map((g, idx) => {
      const hRev = Math.max(4, Math.round((g.rev / maxVal) * 145));
      const hCost = Math.max(4, Math.round((g.cost / maxVal) * 145));
      const hProf = Math.max(4, Math.round((Math.abs(g.profit) / maxVal) * 145));
      return `
        <div class="chart-col" data-print-chart-idx="${idx}">
          <div class="chart-top-val ${g.profit < 0 ? "is-loss" : ""}">${g.profit >= 0 ? "+" : ""}${escapeHtml(formatCompactRupee(g.profit))}</div>
          <div class="chart-bars">
            <div class="chart-bar bar-rev" style="height:${hRev}px"></div>
            <div class="chart-bar bar-cost" style="height:${hCost}px"></div>
            <div class="chart-bar ${g.profit >= 0 ? "bar-profit" : "bar-loss"}" style="height:${hProf}px"></div>
          </div>
          <div class="chart-label">${escapeHtml(g.label)}</div>
        </div>
      `;
    }).join("");

    const showDetails = (idx) => {
      const g = entries[idx];
      if (!g || !hoverBar) return;
      container.querySelectorAll(".chart-col").forEach((c) => c.classList.remove("selected"));
      const col = container.querySelector(`[data-print-chart-idx="${idx}"]`);
      if (col) col.classList.add("selected");
      const margin = g.rev > 0 ? ((g.profit / g.rev) * 100).toFixed(1) : "0.0";
      hoverBar.innerHTML = `
        <strong>${escapeHtml(g.fullLabel)}</strong>
        <span>Jobs: <strong>${g.count}</strong></span>
        <span>Charge: <strong>${formatINR(g.rev)}</strong></span>
        <span>Cost: <strong>${formatINR(g.cost)}</strong></span>
        <span class="${g.profit >= 0 ? "profit-pos" : "profit-neg"}">Net Profit: ${g.profit >= 0 ? "+" : ""}${formatINR(g.profit)} (${margin}%)</span>
        <span class="sub-text" style="margin:0;">Pages: ${g.bw} B&amp;W · ${g.color} Color</span>
      `;
    };

    container.querySelectorAll(".chart-col").forEach((col) => {
      const idx = Number(col.getAttribute("data-print-chart-idx"));
      col.addEventListener("mouseenter", () => showDetails(idx));
      col.addEventListener("click", () => showDetails(idx));
    });
    if (entries.length) showDetails(entries.length - 1);
  }

  function renderPrintTypeBreakdown(jobs) {
    const container = $("printTypeSummaryList");
    if (!jobs.length) {
      container.innerHTML = `<div class="empty-state">No print or form entries in this period.</div>`;
      return;
    }

    const types = ["Form Work", "Color Print", "B&W Print", "Mixed / Combo", "Scan / Lamination"];
    const rows = types.map((t) => {
      const subset = jobs.filter((j) => j.service_type === t);
      if (!subset.length) return null;
      const rev = subset.reduce((a, j) => a + (Number(j.charge_amount) || 0), 0);
      const prof = subset.reduce((a, j) => a + (Number(j.profit_amount) || 0), 0);
      const bw = subset.reduce((a, j) => a + (Number(j.bw_pages) || 0), 0);
      const clr = subset.reduce((a, j) => a + (Number(j.color_pages) || 0), 0);
      return `
        <div class="type-breakdown-card">
          <div>
            <strong>${escapeHtml(t)} (${subset.length})</strong>
            <small>${bw} B&amp;W · ${clr} Color pgs</small>
          </div>
          <div class="type-breakdown-right">
            <strong class="tabular">${formatINR(rev)}</strong>
            <span class="sub-text ${prof >= 0 ? "profit-pos" : "profit-neg"}">Profit ${prof >= 0 ? "+" : ""}${formatINR(prof)}</span>
          </div>
        </div>
      `;
    }).filter(Boolean);

    container.innerHTML = rows.join("") || `<div class="empty-state">No entries.</div>`;
  }

  function buildPrintTimeBuckets(mode, jobs) {
    const map = new Map();
    jobs.forEach((j) => {
      const d = j.work_date || "Unknown";
      const key = mode === "monthly" ? d.slice(0, 7) : d;
      if (!map.has(key)) {
        map.set(key, {
          key,
          label: mode === "monthly" ? formatMonthLabel(key) : key,
          count: 0,
          bw: 0,
          color: 0,
          forms: 0,
          rev: 0,
          cost: 0,
          profit: 0
        });
      }
      const b = map.get(key);
      b.count += 1;
      b.bw += Number(j.bw_pages) || 0;
      b.color += Number(j.color_pages) || 0;
      if (j.service_type === "Form Work" || j.service_type === "Mixed / Combo") b.forms += 1;
      b.rev += Number(j.charge_amount) || 0;
      b.cost += Number(j.cost_amount) || 0;
      b.profit += Number(j.profit_amount) || 0;
    });
    return Array.from(map.values()).sort((a, b) => b.key.localeCompare(a.key));
  }

  function renderPrintTables(jobs) {
    const tab = state.printReportTab || "entries";
    $("printPanelEntries").classList.toggle("hidden", tab !== "entries");
    $("printPanelDaily").classList.toggle("hidden", tab !== "daily");
    $("printPanelMonthly").classList.toggle("hidden", tab !== "monthly");

    // 1. All Entries Table
    const entriesBody = $("printEntriesBody");
    if (!jobs.length) {
      entriesBody.innerHTML = `<tr><td colspan="10" class="empty-state">No print or form work recorded yet. Click "+ Upload Print / Form Work" to add your daily entries.</td></tr>`;
    } else {
      entriesBody.innerHTML = jobs.map((j) => {
        const prof = Number(j.profit_amount) || 0;
        const payBadge = j.payment_status === "paid"
          ? `<button type="button" class="badge badge-green badge-clickable" data-toggle-print-pay="${escapeHtml(j.id)}">${escapeHtml(j.payment_mode || "Cash")} · Paid</button>`
          : `<button type="button" class="badge badge-amber badge-clickable" data-toggle-print-pay="${escapeHtml(j.id)}">Pending</button>`;
        const fileChip = j.file_name
          ? `<button type="button" class="attach-chip" data-view-print-file="${escapeHtml(j.id)}">📎 ${escapeHtml(j.file_name)}</button>`
          : "";
        return `
          <tr>
            <td>${escapeHtml(j.work_date)}</td>
            <td>${getServiceBadgeHtml(j.service_type)}</td>
            <td>
              <strong>${escapeHtml(j.work_title)}</strong>
              ${j.notes ? `<span class="sub-text">${escapeHtml(j.notes)}</span>` : ""}
              ${fileChip}
            </td>
            <td class="num">${Number(j.bw_pages) || 0} B&amp;W · ${Number(j.color_pages) || 0} Color</td>
            <td><strong>${escapeHtml(j.customer_name || "Direct Customer")}</strong>${j.customer_contact ? `<span class="sub-text">${escapeHtml(j.customer_contact)}</span>` : ""}</td>
            <td class="num">${formatINR(j.charge_amount)}</td>
            <td class="num">${formatINR(j.cost_amount)}</td>
            <td class="num ${prof >= 0 ? "profit-pos" : "profit-neg"}">${prof >= 0 ? "+" : ""}${formatINR(prof)}</td>
            <td>${payBadge}</td>
            <td class="actions-col">
              <div class="row-actions">
                <button type="button" class="btn btn-sm btn-outline" data-edit-print="${escapeHtml(j.id)}">Edit</button>
                <button type="button" class="btn btn-sm btn-danger" data-delete-print="${escapeHtml(j.id)}">Del</button>
              </div>
            </td>
          </tr>
        `;
      }).join("");
    }

    // 2. Day-wise Summary
    const dailyRows = buildPrintTimeBuckets("daily", jobs);
    const dailyBody = $("printDailyBody");
    dailyBody.innerHTML = !dailyRows.length
      ? `<tr><td colspan="9" class="empty-state">No day-wise print records.</td></tr>`
      : dailyRows.map((d) => {
          const margin = d.rev > 0 ? (d.profit / d.rev) * 100 : 0;
          return `
            <tr>
              <td><strong>${escapeHtml(d.key)}</strong><span class="sub-text">${escapeHtml(formatShortDate(d.key))}</span></td>
              <td class="num">${d.count}</td>
              <td class="num">${d.bw}</td>
              <td class="num">${d.color}</td>
              <td class="num">${d.forms}</td>
              <td class="num">${formatINR(d.rev)}</td>
              <td class="num">${formatINR(d.cost)}</td>
              <td class="num ${d.profit >= 0 ? "profit-pos" : "profit-neg"}">${d.profit >= 0 ? "+" : ""}${formatINR(d.profit)}</td>
              <td class="num">${margin.toFixed(1)}%</td>
            </tr>
          `;
        }).join("");

    // 3. Month-wise Summary
    const monthlyRows = buildPrintTimeBuckets("monthly", jobs);
    const monthlyBody = $("printMonthlyBody");
    monthlyBody.innerHTML = !monthlyRows.length
      ? `<tr><td colspan="9" class="empty-state">No monthly print records.</td></tr>`
      : monthlyRows.map((m) => {
          const margin = m.rev > 0 ? (m.profit / m.rev) * 100 : 0;
          return `
            <tr>
              <td><strong>${escapeHtml(m.label)}</strong></td>
              <td class="num">${m.count}</td>
              <td class="num">${m.bw}</td>
              <td class="num">${m.color}</td>
              <td class="num">${m.forms}</td>
              <td class="num">${formatINR(m.rev)}</td>
              <td class="num">${formatINR(m.cost)}</td>
              <td class="num ${m.profit >= 0 ? "profit-pos" : "profit-neg"}">${m.profit >= 0 ? "+" : ""}${formatINR(m.profit)}</td>
              <td class="num">${margin.toFixed(1)}%</td>
            </tr>
          `;
        }).join("");
  }

  function openPrintJobModal(editId = "") {
    const form = $("printJobForm");
    form.reset();
    $("printJobEditId").value = "";
    $("pjDate").value = todayISO();
    $("pjBwPages").value = "0";
    $("pjColorPages").value = "0";
    $("pjCost").value = "0";
    state.pendingAttachment = { fileName: "", filePreview: "" };
    $("pjFileStatus").textContent = "Optional: attach print screenshot, photo or PDF reference.";

    if (editId) {
      const job = state.printJobs.find((j) => j.id === editId);
      if (job) {
        $("printJobModalTitle").textContent = "Edit Print / Form Work";
        $("printJobEditId").value = job.id;
        $("pjDate").value = job.work_date || todayISO();
        $("pjServiceType").value = job.service_type || "Form Work";
        $("pjPaymentMode").value = job.payment_status === "pending" ? "Pending" : (job.payment_mode || "Cash");
        $("pjTitle").value = job.work_title || "";
        $("pjBwPages").value = job.bw_pages || 0;
        $("pjColorPages").value = job.color_pages || 0;
        $("pjCharge").value = job.charge_amount || 0;
        $("pjCost").value = job.cost_amount || 0;
        $("pjCustomerName").value = job.customer_name || "";
        $("pjCustomerContact").value = job.customer_contact || "";
        $("pjNotes").value = job.notes || "";
        state.pendingAttachment = {
          fileName: job.file_name || "",
          filePreview: job.file_preview || ""
        };
        if (job.file_name) {
          $("pjFileStatus").textContent = `Attached: ${job.file_name} (choose new file to replace)`;
        }
      }
    } else {
      $("printJobModalTitle").textContent = "Upload Print / Form Work";
    }
    updatePjLiveProfit();
    openModal("printJobModal");
  }

  function updatePjLiveProfit() {
    const charge = Number($("pjCharge").value) || 0;
    const cost = Number($("pjCost").value) || 0;
    const profit = round2(charge - cost);
    $("pjLiveProfitVal").textContent = `${profit >= 0 ? "+" : ""}${formatINR(profit)}`;
    $("pjLiveProfitStrip").classList.toggle("is-loss", profit < 0);
  }

  function compressImageToDataUrl(file) {
    return new Promise((resolve) => {
      if (!file.type.startsWith("image/") || typeof FileReader === "undefined") {
        resolve("");
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof Image === "undefined") {
          resolve("");
          return;
        }
        const img = new Image();
        img.onload = () => {
          const maxDim = 720;
          let w = img.width;
          let h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w > h) { h = Math.round((h * maxDim) / w); w = maxDim; }
            else { w = Math.round((w * maxDim) / h); h = maxDim; }
          }
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL("image/jpeg", 0.72));
        };
        img.onerror = () => resolve("");
        img.src = reader.result;
      };
      reader.onerror = () => resolve("");
      reader.readAsDataURL(file);
    });
  }

  function exportPrintCsv() {
    const jobs = getFilteredPrintJobs();
    const tab = state.printReportTab || "entries";
    if (tab === "daily" || tab === "monthly") {
      const rows = buildPrintTimeBuckets(tab, jobs);
      const headers = [tab === "monthly" ? "Month" : "Date", "Jobs", "B&W Pages", "Color Pages", "Forms Done", "Total Charge", "Expense", "Net Profit", "Margin %"];
      const lines = [headers.map(toCsvCell).join(",")];
      rows.forEach((r) => {
        const margin = r.rev > 0 ? ((r.profit / r.rev) * 100).toFixed(1) : "0.0";
        lines.push([r.label, r.count, r.bw, r.color, r.forms, round2(r.rev), round2(r.cost), round2(r.profit), margin].map(toCsvCell).join(","));
      });
      downloadFile(`gorkha-print-${tab}-profit-${todayISO()}.csv`, lines.join("\n"), "text/csv;charset=utf-8;");
      return;
    }

    const headers = ["Date", "Service Type", "Work / Form Details", "B&W Pages", "Color Pages", "Customer", "Phone", "Charge", "Expense", "Net Profit", "Payment", "Status", "Attached File", "Notes"];
    const lines = [headers.map(toCsvCell).join(",")];
    jobs.forEach((j) => {
      lines.push([
        j.work_date,
        j.service_type,
        j.work_title,
        j.bw_pages,
        j.color_pages,
        j.customer_name,
        j.customer_contact,
        j.charge_amount,
        j.cost_amount,
        j.profit_amount,
        j.payment_mode,
        j.payment_status,
        j.file_name,
        j.notes
      ].map(toCsvCell).join(","));
    });
    downloadFile(`gorkha-print-work-ledger-${todayISO()}.csv`, lines.join("\n"), "text/csv;charset=utf-8;");
  }

  // -------------------------------------------------------------------------
  // 7. SETTINGS, BACKUP & SAMPLE DATA
  // -------------------------------------------------------------------------

  function renderSettings() {
    const cfg = getCloudConfig();
    if (state.mode === "cloud") {
      $("settingsSyncDesc").textContent = "Your console is connected to Supabase Cloud Database. All inventory, farmer records, sales, and print work sync automatically across devices.";
      $("settingsSupabaseBox").innerHTML = `
        <strong>Project URL:</strong> <code>${escapeHtml(cfg.url)}</code><br>
        <strong>Config Source:</strong> ${cfg.isFromFile ? "<code>manage/config.js</code> (Permanent for all devices)" : "Browser temporary override (remember to paste into <code>manage/config.js</code>)"}
      `;
      $("disconnectCloudOverrideBtn").classList.toggle("hidden", cfg.isFromFile);
      $("clearAllLocalBtn").classList.add("hidden");
    } else {
      $("settingsSyncDesc").textContent = "Currently running in Local Device Mode (saved in this browser). Connect Supabase anytime for multi-device phone + laptop sync.";
      $("settingsSupabaseBox").innerHTML = `
        <strong>Mode:</strong> Local Browser Storage<br>
        <strong>Records Stored:</strong> ${state.products.length} products · ${state.batches.length} purchases · ${state.sales.length} sales · ${state.printJobs.length} print jobs
      `;
      $("disconnectCloudOverrideBtn").classList.add("hidden");
      $("clearAllLocalBtn").classList.remove("hidden");
    }
  }

  // =========================================================================
  // FORMS & MODAL HANDLERS
  // =========================================================================

  function openAddStockModal(options = {}) {
    const form = $("stockPurchaseForm");
    form.reset();
    $("batchEditId").value = "";
    $("stockDate").value = todayISO();
    $("stockLowAlert").value = "5";
    $("stockMarginHint").textContent = "";

    if (options.productId) {
      const p = state.products.find((x) => x.id === options.productId);
      if (p) {
        $("stockProductName").value = p.name;
        $("stockCategory").value = p.category;
        $("stockUnit").value = p.unit;
        $("stockSellPrice").value = p.default_sell_price || "";
        $("stockLowAlert").value = p.low_stock_alert || 5;
      }
    }

    if (options.farmerId) {
      const f = state.farmers.find((x) => x.id === options.farmerId);
      if (f) {
        $("stockFarmerName").value = f.name;
        $("stockFarmerContact").value = f.contact || "";
        $("stockFarmerVillage").value = f.village || "";
      }
    }

    if (options.batchId) {
      const b = state.batches.find((x) => x.id === options.batchId);
      if (b) {
        const p = state.products.find((x) => x.id === b.product_id);
        $("stockModalTitle").textContent = "Edit Farmer Purchase Batch";
        $("batchEditId").value = b.id;
        if (p) {
          $("stockProductName").value = p.name;
          $("stockCategory").value = p.category;
          $("stockUnit").value = p.unit;
          $("stockSellPrice").value = p.default_sell_price || "";
          $("stockLowAlert").value = p.low_stock_alert || 5;
        }
        $("stockQty").value = b.qty_bought;
        $("stockBuyRate").value = b.buy_price_per_unit;
        $("stockTotalCost").value = b.total_buy_cost;
        $("stockFarmerName").value = b.farmer_name;
        $("stockFarmerContact").value = b.farmer_contact || "";
        const f = state.farmers.find((x) => x.id === b.farmer_id);
        $("stockFarmerVillage").value = f ? f.village : "";
        $("stockDate").value = b.purchase_date || todayISO();
        $("stockPaymentStatus").value = b.payment_status || "paid";
        $("stockNotes").value = b.notes || "";
      }
    } else {
      $("stockModalTitle").textContent = "Add Stock & Farmer Purchase";
    }

    syncStockUnitLabels();
    updateStockMarginHint();
    openModal("stockModal");
  }

  function syncStockUnitLabels() {
    const u = $("stockUnit").value || "unit";
    document.querySelectorAll(".stock-unit-text").forEach((el) => {
      el.textContent = u;
    });
  }

  function updateStockMarginHint() {
    const buy = Number($("stockBuyRate").value) || 0;
    const sell = Number($("stockSellPrice").value) || 0;
    const unit = $("stockUnit").value || "unit";
    const hint = $("stockMarginHint");
    if (buy > 0 && sell > 0) {
      const diff = round2(sell - buy);
      const pct = ((diff / sell) * 100).toFixed(1);
      hint.textContent = `Expected profit: ${diff >= 0 ? "+" : ""}${formatINR(diff)} per ${unit} (${pct}% margin)`;
      hint.style.color = diff >= 0 ? "#17723d" : "#b52b27";
    } else {
      hint.textContent = "";
    }
  }

  async function handleStockPurchaseSubmit(e) {
    e.preventDefault();
    const batchEditId = $("batchEditId").value;
    const prodName = $("stockProductName").value.trim();
    const category = $("stockCategory").value;
    const unit = $("stockUnit").value;
    const qtyBought = Number($("stockQty").value);
    const buyRate = Number($("stockBuyRate").value);
    const totalCost = Number($("stockTotalCost").value);
    const sellPrice = Number($("stockSellPrice").value) || 0;
    const lowAlert = Number($("stockLowAlert").value) || 0;

    const farmerName = $("stockFarmerName").value.trim();
    const farmerContact = $("stockFarmerContact").value.trim();
    const farmerVillage = $("stockFarmerVillage").value.trim();
    const purchaseDate = $("stockDate").value || todayISO();
    const paymentStatus = $("stockPaymentStatus").value || "paid";
    const notes = $("stockNotes").value.trim();

    if (!prodName || !farmerName || qtyBought <= 0) {
      showToast("Please fill product name, valid quantity, and farmer name.", "error");
      return;
    }

    try {
      // 1. Find or create Product
      let product = state.products.find(
        (p) => p.name.toLowerCase() === prodName.toLowerCase() && p.unit === unit
      );
      if (!product) {
        product = await dbInsert("products", {
          name: prodName,
          category,
          unit,
          default_sell_price: round2(sellPrice),
          low_stock_alert: lowAlert
        });
      } else {
        const patch = { category, low_stock_alert: lowAlert };
        if (sellPrice > 0) patch.default_sell_price = round2(sellPrice);
        product = await dbUpdate("products", product.id, patch);
      }

      // 2. Find or create Farmer
      let farmer = state.farmers.find(
        (f) => f.name.toLowerCase() === farmerName.toLowerCase()
      );
      if (!farmer) {
        farmer = await dbInsert("farmers", {
          name: farmerName,
          contact: farmerContact,
          village: farmerVillage,
          notes: ""
        });
      } else if (farmerContact || farmerVillage) {
        const patch = {};
        if (farmerContact && !farmer.contact) patch.contact = farmerContact;
        if (farmerVillage && !farmer.village) patch.village = farmerVillage;
        if (Object.keys(patch).length) {
          farmer = await dbUpdate("farmers", farmer.id, patch);
        }
      }

      // 3. Insert or Update Batch
      if (batchEditId) {
        const existing = state.batches.find((b) => b.id === batchEditId);
        const delta = round3(qtyBought - Number(existing.qty_bought));
        const newRemaining = round3(Math.max(0, Number(existing.qty_remaining) + delta));
        await dbUpdate("inventory_batches", batchEditId, {
          product_id: product.id,
          farmer_id: farmer.id,
          farmer_name: farmerName,
          farmer_contact: farmerContact,
          qty_bought: round3(qtyBought),
          qty_remaining: newRemaining,
          buy_price_per_unit: round2(buyRate),
          total_buy_cost: round2(totalCost),
          payment_status: paymentStatus,
          purchase_date: purchaseDate,
          notes
        });
        showToast("Purchase batch updated!", "success");
      } else {
        await dbInsert("inventory_batches", {
          product_id: product.id,
          farmer_id: farmer.id,
          farmer_name: farmerName,
          farmer_contact: farmerContact,
          qty_bought: round3(qtyBought),
          qty_remaining: round3(qtyBought),
          buy_price_per_unit: round2(buyRate),
          total_buy_cost: round2(totalCost),
          payment_status: paymentStatus,
          purchase_date: purchaseDate,
          notes
        });
        showToast(`Added ${formatQty(qtyBought, unit)} of ${prodName} to inventory!`, "success");
      }

      closeModal("stockModal");
      await loadAllData();
    } catch (err) {
      showToast("Save failed: " + err.message, "error");
    }
  }

  // =========================================================================
  // CSV & JSON EXPORTS
  // =========================================================================

  function downloadFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function toCsvCell(val) {
    const s = String(val == null ? "" : val);
    return `"${s.replace(/"/g, '""')}"`;
  }

  function exportInventoryCsv() {
    const prodMap = new Map(state.products.map((p) => [p.id, p]));
    const headers = ["Purchase Date", "Product", "Category", "Unit", "Qty Bought", "Qty Remaining", "Buy Price/Unit", "Total Cost", "Farmer Name", "Farmer Contact", "Payment Status", "Notes"];
    const lines = [headers.map(toCsvCell).join(",")];
    state.batches.forEach((b) => {
      const p = prodMap.get(b.product_id) || {};
      lines.push([
        b.purchase_date,
        p.name || "",
        p.category || "",
        p.unit || "",
        b.qty_bought,
        b.qty_remaining,
        b.buy_price_per_unit,
        b.total_buy_cost,
        b.farmer_name,
        b.farmer_contact,
        b.payment_status,
        b.notes
      ].map(toCsvCell).join(","));
    });
    downloadFile(`gorkha-inventory-${todayISO()}.csv`, lines.join("\n"), "text/csv;charset=utf-8;");
  }

  function exportSalesCsv() {
    const itemsBySale = new Map();
    state.saleItems.forEach((si) => {
      if (!itemsBySale.has(si.sale_id)) itemsBySale.set(si.sale_id, []);
      itemsBySale.get(si.sale_id).push(si);
    });
    const headers = ["Bill #", "Sale Date", "Customer", "Contact", "Items", "Total Revenue", "Total Buy Cost", "Net Profit", "Payment Mode", "Status"];
    const lines = [headers.map(toCsvCell).join(",")];
    state.sales.forEach((s) => {
      const items = (itemsBySale.get(s.id) || []).map((i) => `${i.product_name} (${i.qty_sold} ${i.unit} @ ${i.sell_price_per_unit})`).join("; ");
      lines.push([
        s.bill_number,
        s.sale_date,
        s.customer_name,
        s.customer_contact,
        items,
        s.total_revenue,
        s.total_cost,
        s.total_profit,
        s.payment_mode,
        s.payment_status
      ].map(toCsvCell).join(","));
    });
    downloadFile(`gorkha-sales-profit-${todayISO()}.csv`, lines.join("\n"), "text/csv;charset=utf-8;");
  }

  function exportProfitCsv() {
    const { filteredSaleItems, saleMap } = getDashboardFilteredData();
    const tab = state.reportTab || "product";

    if (tab === "monthly" || tab === "daily") {
      const buckets = buildTimeReportBuckets(tab, filteredSaleItems, saleMap);
      const headers = [tab === "monthly" ? "Month" : "Date", "Bills", "Products Sold", "Sales Revenue", "Buy Cost", "Net Profit", "Margin %"];
      const lines = [headers.map(toCsvCell).join(",")];
      buckets.forEach((b) => {
        const margin = b.rev > 0 ? ((b.profit / b.rev) * 100).toFixed(1) : "0.0";
        const prods = Array.from(b.prodMap.values()).map((p) => `${formatQty(p.qty, p.unit)} ${p.name}`).join("; ");
        lines.push([b.label, b.saleIds.size, prods, round2(b.rev), round2(b.cost), round2(b.profit), margin].map(toCsvCell).join(","));
      });
      downloadFile(`gorkha-${tab}-sales-report-${todayISO()}.csv`, lines.join("\n"), "text/csv;charset=utf-8;");
      return;
    }

    const headers = ["Product", "Unit", "Total Bought", "Sold Qty", "Stock Left", "Sales Revenue", "Buy Cost (COGS)", "Net Profit", "Margin %"];
    const lines = [headers.map(toCsvCell).join(",")];
    const prodList = (state.dashProductId && state.dashProductId !== "all")
      ? state.products.filter((p) => p.id === state.dashProductId)
      : state.products;

    prodList.forEach((p) => {
      const sum = getProductStockSummary(p);
      const pSales = filteredSaleItems.filter((si) => si.product_id === p.id);
      const sold = pSales.reduce((a, x) => a + (Number(x.qty_sold) || 0), 0);
      const rev = pSales.reduce((a, x) => a + (Number(x.line_revenue) || 0), 0);
      const cost = pSales.reduce((a, x) => a + (Number(x.line_cost) || 0), 0);
      const prof = pSales.reduce((a, x) => a + (Number(x.line_profit) || 0), 0);
      const margin = rev > 0 ? ((prof / rev) * 100).toFixed(1) : "0.0";
      lines.push([p.name, p.unit, sum.totalBought, round3(sold), sum.remaining, round2(rev), round2(cost), round2(prof), margin].map(toCsvCell).join(","));
    });

    downloadFile(`gorkha-profit-report-${todayISO()}.csv`, lines.join("\n"), "text/csv;charset=utf-8;");
  }

  async function importJsonBackup(file) {
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!data || !Array.isArray(data.products) || !Array.isArray(data.batches)) {
        throw new Error("Invalid backup file structure.");
      }

      if (state.mode === "local") {
        writeLocalDB({
          products: data.products || [],
          farmers: data.farmers || [],
          batches: data.batches || [],
          sales: data.sales || [],
          saleItems: data.saleItems || [],
          printJobs: data.printJobs || []
        });
      } else {
        if (!confirm(`Import ${data.products.length} products, ${data.batches.length} batches, ${(data.sales || []).length} sales, and ${(data.printJobs || []).length} print jobs into your Supabase Cloud Database?`)) {
          return;
        }
        // Upsert sequentially keeping UUIDs so references remain intact
        if (data.products.length) await state.supabase.from("products").upsert(data.products);
        if (data.farmers && data.farmers.length) await state.supabase.from("farmers").upsert(data.farmers);
        if (data.batches.length) await state.supabase.from("inventory_batches").upsert(data.batches);
        if (data.sales && data.sales.length) await state.supabase.from("sales").upsert(data.sales);
        if (data.saleItems && data.saleItems.length) await state.supabase.from("sale_items").upsert(data.saleItems);
        if (data.printJobs && data.printJobs.length) await state.supabase.from("print_jobs").upsert(data.printJobs);
      }
      await loadAllData();
      showToast("Backup restored successfully!", "success");
    } catch (err) {
      showToast("Import failed: " + err.message, "error");
    }
  }

  function daysAgoISO(daysAgo) {
    const d = new Date();
    d.setDate(d.getDate() - daysAgo);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  }

  async function loadSampleSittongData() {
    if (!confirm("Add realistic Sittong sample farmers, products, and multi-month sales to explore the console?")) return;
    try {
      const f1 = await dbInsert("farmers", { name: "Pemba Sherpa", contact: "9832045120", village: "Upper Bara Sittong", notes: "Dalle Khorsani & citrus grower" });
      const f2 = await dbInsert("farmers", { name: "Bishnu Rai", contact: "9733188450", village: "Shelpu Khasmahal", notes: "Darjeeling orthodox tea & spices" });
      const f3 = await dbInsert("farmers", { name: "Sita Gurung", contact: "9641223901", village: "Latpanchar Road", notes: "Homemade pickles & mustard oil" });

      const p1 = await dbInsert("products", { name: "Dalle Khorsani (Fresh)", category: "Fresh Produce", unit: "kg", default_sell_price: 320, low_stock_alert: 5 });
      const p2 = await dbInsert("products", { name: "Darjeeling Orthodox Tea", category: "Tea & Brews", unit: "kg", default_sell_price: 950, low_stock_alert: 3 });
      const p3 = await dbInsert("products", { name: "Artisanal Dalle Achar", category: "Pickles & Achar", unit: "jar", default_sell_price: 280, low_stock_alert: 6 });
      const p4 = await dbInsert("products", { name: "Cold-Pressed Mustard Oil", category: "Spices & Oils", unit: "L", default_sell_price: 260, low_stock_alert: 5 });

      const dToday = todayISO();
      const dPrevMonth = daysAgoISO(34);
      const dTwoMonthsAgo = daysAgoISO(64);

      const b1 = await dbInsert("inventory_batches", {
        product_id: p1.id, farmer_id: f1.id, farmer_name: f1.name, farmer_contact: f1.contact,
        qty_bought: 30, qty_remaining: 15, buy_price_per_unit: 180, total_buy_cost: 5400,
        payment_status: "paid", purchase_date: dTwoMonthsAgo, notes: "Grade-A bright red cherry chillies"
      });
      const b2 = await dbInsert("inventory_batches", {
        product_id: p2.id, farmer_id: f2.id, farmer_name: f2.name, farmer_contact: f2.contact,
        qty_bought: 15, qty_remaining: 7.5, buy_price_per_unit: 520, total_buy_cost: 7800,
        payment_status: "paid", purchase_date: dPrevMonth, notes: "Spring flush whole leaf"
      });
      const b3 = await dbInsert("inventory_batches", {
        product_id: p3.id, farmer_id: f3.id, farmer_name: f3.name, farmer_contact: f3.contact,
        qty_bought: 25, qty_remaining: 15, buy_price_per_unit: 145, total_buy_cost: 3625,
        payment_status: "pending", purchase_date: dPrevMonth, notes: "250g glass jars"
      });
      const b4 = await dbInsert("inventory_batches", {
        product_id: p4.id, farmer_id: f3.id, farmer_name: f3.name, farmer_contact: f3.contact,
        qty_bought: 20, qty_remaining: 14, buy_price_per_unit: 175, total_buy_cost: 3500,
        payment_status: "paid", purchase_date: dToday, notes: "Pure Kachi Ghani"
      });

      // Sale 1 (2 months ago)
      const s0 = await dbInsert("sales", {
        bill_number: "GO-SAMPLE01", customer_name: "Rohan Thapa", customer_contact: "9831100998",
        payment_mode: "Cash", payment_status: "paid",
        total_revenue: 2560, total_cost: 1440, total_profit: 1120,
        sale_date: dTwoMonthsAgo, notes: "Siliguri wholesale"
      });
      await dbInsert("sale_items", {
        sale_id: s0.id, product_id: p1.id, product_name: p1.name, unit: p1.unit,
        qty_sold: 8, sell_price_per_unit: 320, line_revenue: 2560, line_cost: 1440, line_profit: 1120,
        batch_allocations: [{ batch_id: b1.id, qty: 8, unit_cost: 180, farmer_name: f1.name }]
      });

      // Sale 2 (Last month)
      const sPrev = await dbInsert("sales", {
        bill_number: "GO-SAMPLE02", customer_name: "Meera Rai", customer_contact: "9749012345",
        payment_mode: "UPI", payment_status: "paid",
        total_revenue: 7550, total_cost: 4050, total_profit: 3500,
        sale_date: dPrevMonth, notes: "Darjeeling festive order"
      });
      await dbInsert("sale_items", {
        sale_id: sPrev.id, product_id: p2.id, product_name: p2.name, unit: p2.unit,
        qty_sold: 5, sell_price_per_unit: 950, line_revenue: 4750, line_cost: 2600, line_profit: 2150,
        batch_allocations: [{ batch_id: b2.id, qty: 5, unit_cost: 520, farmer_name: f2.name }]
      });
      await dbInsert("sale_items", {
        sale_id: sPrev.id, product_id: p3.id, product_name: p3.name, unit: p3.unit,
        qty_sold: 10, sell_price_per_unit: 280, line_revenue: 2800, line_cost: 1450, line_profit: 1350,
        batch_allocations: [{ batch_id: b3.id, qty: 10, unit_cost: 145, farmer_name: f3.name }]
      });

      // Sale 3 (Today)
      const s1 = await dbInsert("sales", {
        bill_number: "GO-SAMPLE03", customer_name: "Ananya Sen", customer_contact: "9830011223",
        payment_mode: "UPI", payment_status: "paid",
        total_revenue: 6175, total_cost: 3610, total_profit: 2565,
        sale_date: dToday, notes: "Sample order from Kolkata"
      });
      await dbInsert("sale_items", {
        sale_id: s1.id, product_id: p1.id, product_name: p1.name, unit: p1.unit,
        qty_sold: 7, sell_price_per_unit: 320, line_revenue: 2240, line_cost: 1260, line_profit: 980,
        batch_allocations: [{ batch_id: b1.id, qty: 7, unit_cost: 180, farmer_name: f1.name }]
      });
      await dbInsert("sale_items", {
        sale_id: s1.id, product_id: p2.id, product_name: p2.name, unit: p2.unit,
        qty_sold: 2.5, sell_price_per_unit: 950, line_revenue: 2375, line_cost: 1300, line_profit: 1075,
        batch_allocations: [{ batch_id: b2.id, qty: 2.5, unit_cost: 520, farmer_name: f2.name }]
      });
      await dbInsert("sale_items", {
        sale_id: s1.id, product_id: p4.id, product_name: p4.name, unit: p4.unit,
        qty_sold: 6, sell_price_per_unit: 260, line_revenue: 1560, line_cost: 1050, line_profit: 510,
        batch_allocations: [{ batch_id: b4.id, qty: 6, unit_cost: 175, farmer_name: f3.name }]
      });

      // Sample Print & Online Form Work entries across dates
      await dbInsert("print_jobs", {
        work_date: dPrevMonth, service_type: "Form Work", work_title: "WB Scholarship Form + 4 Color Prints",
        bw_pages: 6, color_pages: 4, customer_name: "Subham Chettri", customer_contact: "9832110044",
        charge_amount: 180, cost_amount: 25, profit_amount: 155,
        payment_mode: "UPI", payment_status: "paid", file_name: "", file_preview: "", notes: "SVMCM Renewal"
      });
      await dbInsert("print_jobs", {
        work_date: dToday, service_type: "Color Print", work_title: "Passport Size Photos & Aadhaar Color Print",
        bw_pages: 0, color_pages: 8, customer_name: "Nima Lepcha", customer_contact: "9734099881",
        charge_amount: 160, cost_amount: 32, profit_amount: 128,
        payment_mode: "Cash", payment_status: "paid", file_name: "", file_preview: "", notes: "Glossy A4"
      });
      await dbInsert("print_jobs", {
        work_date: dToday, service_type: "B&W Print", work_title: "College Notes Xerox (45 Pages)",
        bw_pages: 45, color_pages: 0, customer_name: "Priya Tamang", customer_contact: "",
        charge_amount: 90, cost_amount: 22, profit_amount: 68,
        payment_mode: "Cash", payment_status: "paid", file_name: "", file_preview: "", notes: "Double-sided"
      });

      await loadAllData();
      showToast("Sittong sample inventory & multi-month sales loaded!", "success");
    } catch (err) {
      showToast("Could not load sample data: " + err.message, "error");
    }
  }

  // =========================================================================
  // NAVIGATION & EVENT BINDING
  // =========================================================================

  function switchView(viewName) {
    state.activeView = viewName;
    document.querySelectorAll(".console-view").forEach((v) => v.classList.remove("active"));
    const target = $(`view-${viewName}`);
    if (target) target.classList.add("active");

    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-view") === viewName);
    });

    // Close mobile drawer
    $("sidebar").classList.remove("open");
    $("sidebarBackdrop").classList.remove("open");

    if (viewName === "sell") {
      renderSellDropdown();
    }
  }

  function bindEvents() {
    // Password show/hide toggles
    document.querySelectorAll(".toggle-pass-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const input = $(btn.getAttribute("data-target"));
        if (!input) return;
        const isPass = input.type === "password";
        input.type = isPass ? "text" : "password";
        btn.textContent = isPass ? "Hide" : "Show";
      });
    });

    // Cloud Login Submit
    $("cloudLoginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errBox = $("cloudLoginError");
      errBox.classList.add("hidden");
      const btn = $("cloudLoginBtn");
      btn.disabled = true;
      btn.textContent = "Signing in...";

      try {
        const email = $("loginEmail").value.trim();
        const password = $("loginPassword").value;
        const { data, error } = await state.supabase.auth.signInWithPassword({ email, password });
        if (error) throw new Error(error.message);
        state.userEmail = data.user.email || email;
        await enterConsole();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.classList.remove("hidden");
      } finally {
        btn.disabled = false;
        btn.innerHTML = "Sign In to Console <span>→</span>";
      }
    });

    // Encrypted Owner Login Submit
    $("localAuthForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errBox = $("localLoginError");
      errBox.classList.add("hidden");
      const rawUser = $("localUsername").value.trim().replace(/\s+/g, " ").toLowerCase();
      const password = $("localPassword").value;

      const uHash = sha256Hex("go-user-v1:" + rawUser);
      const pHash = sha256Hex("go-pass-v1:" + password);

      if (uHash !== OWNER_USER_HASH || pHash !== OWNER_PASS_HASH) {
        errBox.textContent = "Invalid Owner ID or password.";
        errBox.classList.remove("hidden");
        return;
      }

      sessionStorage.setItem(LOCAL_SESSION_KEY, OWNER_USER_HASH);
      state.userEmail = "Gorkha Origins";
      await enterConsole();
    });

    // Optional Cloud Setup Submit (Inside Settings)
    if ($("quickCloudSetupForm")) {
      $("quickCloudSetupForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        const url = $("setupSupabaseUrl").value.trim();
        const key = $("setupSupabaseKey").value.trim();
        const errBox = $("setupCloudError");
        errBox.classList.add("hidden");
        if (!url.startsWith("https://") || key.length < 20) {
          errBox.textContent = "Please enter a valid Supabase URL (https://...) and Anon Key.";
          errBox.classList.remove("hidden");
          return;
        }
        localStorage.setItem(CLOUD_OVERRIDE_KEY, JSON.stringify({ SUPABASE_URL: url, SUPABASE_ANON_KEY: key }));
        showToast("Cloud connection saved! Please sign in with your Supabase Owner account.", "success");
        await initAuth();
      });
    }

    $("openSetupFromLoginBtn").addEventListener("click", () => {
      const cfg = getCloudConfig();
      if (!cfg.isFromFile && confirm("Switch back to standard Gorkha Origins Owner login?")) {
        localStorage.removeItem(CLOUD_OVERRIDE_KEY);
        initAuth();
      } else {
        alert("Cloud DB URL: " + cfg.url + "\n\nEdit manage/config.js to change connection settings.");
      }
    });

    // Copy Schema Buttons
    const copySchema = async () => {
      try {
        await navigator.clipboard.writeText(SQL_SCHEMA_TEXT);
        showToast("SQL Schema copied to clipboard!", "success");
      } catch (_) {
        showToast("Open Settings -> View SQL Schema to copy manually.", "info");
      }
    };
    $("copySchemaModalBtn").addEventListener("click", copySchema);
    $("viewSchemaModalBtn").addEventListener("click", () => {
      $("schemaCodePreview").textContent = SQL_SCHEMA_TEXT;
      openModal("schemaModal");
    });

    // Logout
    $("logoutBtn").addEventListener("click", async () => {
      if (state.mode === "cloud" && state.supabase) {
        await state.supabase.auth.signOut();
      } else {
        sessionStorage.removeItem(LOCAL_SESSION_KEY);
      }
      state.cart = [];
      showAuthScreen();
      await initAuth();
    });

    // Sidebar Navigation
    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const view = btn.getAttribute("data-view");
        window.location.hash = view;
        switchView(view);
      });
    });
    document.querySelectorAll("[data-jump-view]").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.getAttribute("data-jump-view")));
    });

    // Mobile Menu
    $("mobileMenuBtn").addEventListener("click", () => {
      $("sidebar").classList.add("open");
      $("sidebarBackdrop").classList.add("open");
    });
    $("closeSidebarBtn").addEventListener("click", () => {
      $("sidebar").classList.remove("open");
      $("sidebarBackdrop").classList.remove("open");
    });
    $("sidebarBackdrop").addEventListener("click", () => {
      $("sidebar").classList.remove("open");
      $("sidebarBackdrop").classList.remove("open");
    });

    // Quick Triggers
    document.querySelectorAll(".quick-add-stock-btn").forEach((btn) => {
      btn.addEventListener("click", () => openAddStockModal());
    });
    document.querySelectorAll(".quick-sell-trigger").forEach((btn) => {
      btn.addEventListener("click", () => switchView("sell"));
    });

    // Modal Close Triggers
    document.querySelectorAll("[data-close-modal]").forEach((el) => {
      el.addEventListener("click", () => closeModal(el.getAttribute("data-close-modal")));
    });

    // Dashboard Product, Period, Chart Mode & Report Tab Filters
    $("dashProductFilter").addEventListener("change", () => {
      state.dashProductId = $("dashProductFilter").value || "all";
      renderDashboard();
    });
    $("dashboardPeriodPills").addEventListener("click", (e) => {
      const pill = e.target.closest(".pill");
      if (!pill) return;
      document.querySelectorAll("#dashboardPeriodPills .pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      state.dashPeriod = pill.getAttribute("data-period");
      $("customDateFilter").classList.toggle("hidden", state.dashPeriod !== "custom");
      if (state.dashPeriod !== "custom") renderDashboard();
    });
    $("applyCustomDateBtn").addEventListener("click", () => {
      state.dashDateFrom = $("dashDateFrom").value;
      state.dashDateTo = $("dashDateTo").value;
      renderDashboard();
    });
    $("chartModeTabs").addEventListener("click", (e) => {
      const tab = e.target.closest(".sub-tab");
      if (!tab) return;
      document.querySelectorAll("#chartModeTabs .sub-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      state.chartMode = tab.getAttribute("data-chart-mode");
      renderDashboard();
    });
    $("reportTabs").addEventListener("click", (e) => {
      const tab = e.target.closest(".sub-tab");
      if (!tab) return;
      document.querySelectorAll("#reportTabs .sub-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      state.reportTab = tab.getAttribute("data-report-tab");
      renderDashboard();
    });

    // Inventory Sub-tabs & Filters
    $("inventorySubTabs").addEventListener("click", (e) => {
      const tab = e.target.closest(".sub-tab");
      if (!tab) return;
      document.querySelectorAll("#inventorySubTabs .sub-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      state.invSubTab = tab.getAttribute("data-inv-tab");
      renderInventory();
    });
    $("invSearchInput").addEventListener("input", renderInventory);
    $("invCategoryFilter").addEventListener("change", renderInventory);
    if ($("invDateFilter")) $("invDateFilter").addEventListener("change", renderInventory);
    $("invStatusFilter").addEventListener("change", renderInventory);

    // Stock Purchase Modal Smart Inputs
    $("stockUnit").addEventListener("change", () => {
      syncStockUnitLabels();
      updateStockMarginHint();
    });
    $("stockProductName").addEventListener("change", () => {
      const val = $("stockProductName").value.trim().toLowerCase();
      const match = state.products.find((p) => p.name.toLowerCase() === val);
      if (match) {
        $("stockCategory").value = match.category;
        $("stockUnit").value = match.unit;
        if (match.default_sell_price) $("stockSellPrice").value = match.default_sell_price;
        $("stockLowAlert").value = match.low_stock_alert || 5;
        syncStockUnitLabels();
        updateStockMarginHint();
      }
    });
    $("stockFarmerName").addEventListener("change", () => {
      const val = $("stockFarmerName").value.trim().toLowerCase();
      const match = state.farmers.find((f) => f.name.toLowerCase() === val);
      if (match) {
        if (match.contact && !$("stockFarmerContact").value) $("stockFarmerContact").value = match.contact;
        if (match.village && !$("stockFarmerVillage").value) $("stockFarmerVillage").value = match.village;
      }
    });
    const syncTotalFromRate = () => {
      const q = Number($("stockQty").value) || 0;
      const r = Number($("stockBuyRate").value) || 0;
      if (q > 0 && r >= 0) $("stockTotalCost").value = round2(q * r);
      updateStockMarginHint();
    };
    $("stockQty").addEventListener("input", syncTotalFromRate);
    $("stockBuyRate").addEventListener("input", syncTotalFromRate);
    $("stockTotalCost").addEventListener("input", () => {
      const q = Number($("stockQty").value) || 0;
      const tot = Number($("stockTotalCost").value) || 0;
      if (q > 0) $("stockBuyRate").value = round2(tot / q);
      updateStockMarginHint();
    });
    $("stockSellPrice").addEventListener("input", updateStockMarginHint);
    $("stockPurchaseForm").addEventListener("submit", handleStockPurchaseSubmit);

    // Product Edit Form
    $("productEditForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await dbUpdate("products", $("editProdId").value, {
          name: $("editProdName").value.trim(),
          category: $("editProdCategory").value,
          unit: $("editProdUnit").value,
          default_sell_price: round2(Number($("editProdSellPrice").value) || 0),
          low_stock_alert: Number($("editProdLowAlert").value) || 0
        });
        closeModal("productEditModal");
        await loadAllData();
        showToast("Product details updated!", "success");
      } catch (err) {
        showToast("Update failed: " + err.message, "error");
      }
    });

    // Sell / POS Form
    $("sellProductSelect").addEventListener("change", onSellProductChanged);
    $("sellQty").addEventListener("input", () => updateSellLinePreview("unitPrice"));
    $("sellUnitPrice").addEventListener("input", () => updateSellLinePreview("unitPrice"));
    $("sellLineTotal").addEventListener("input", () => updateSellLinePreview("lineTotal"));
    $("sellMaxBtn").addEventListener("click", () => {
      const prodId = $("sellProductSelect").value;
      const p = state.products.find((x) => x.id === prodId);
      if (!p) return;
      const sum = getProductStockSummary(p);
      const avail = round3(sum.remaining - getCartQtyForProduct(p.id));
      $("sellQty").value = avail;
      updateSellLinePreview("unitPrice");
    });

    $("addToBillForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const line = buildValidatedSellLine();
      if (!line) return;
      state.cart.push(line);
      $("sellQty").value = "";
      $("sellLineTotal").value = "";
      $("sellLineTotal").dataset.manualTotal = "";
      renderSellDropdown();
      renderBillCart();
      showToast(`Added ${line.productName} to bill.`, "success");
    });

    $("quickOneClickSaleBtn").addEventListener("click", async () => {
      if (!$("sellProductSelect").value && state.cart.length > 0) {
        await finalizeBillSale();
        return;
      }
      const line = buildValidatedSellLine();
      if (!line) return;
      state.cart.push(line);
      $("sellQty").value = "";
      $("sellLineTotal").value = "";
      $("sellLineTotal").dataset.manualTotal = "";
      renderBillCart();
      await finalizeBillSale();
    });

    $("billCartList").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-remove-cart]");
      if (!btn) return;
      const idx = Number(btn.getAttribute("data-remove-cart"));
      state.cart.splice(idx, 1);
      renderSellDropdown();
      renderBillCart();
    });

    $("clearCartBtn").addEventListener("click", () => {
      state.cart = [];
      renderSellDropdown();
      renderBillCart();
    });

    $("completeBillBtn").addEventListener("click", finalizeBillSale);

    // Sales History Filters
    $("salesSearchInput").addEventListener("input", renderSalesHistory);
    $("salesStatusFilter").addEventListener("change", renderSalesHistory);

    // Print Receipt
    $("printReceiptBtn").addEventListener("click", () => window.print());

    // Farmers Directory
    $("farmersSearchInput").addEventListener("input", renderFarmersDirectory);
    $("farmersDuesFilter").addEventListener("change", renderFarmersDirectory);
    $("addFarmerBtn").addEventListener("click", () => {
      $("farmerForm").reset();
      $("editFarmerId").value = "";
      $("farmerModalTitle").textContent = "Add Farmer / Producer";
      openModal("farmerModal");
    });
    $("farmerForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const id = $("editFarmerId").value;
      const payload = {
        name: $("farmerNameInput").value.trim(),
        contact: $("farmerContactInput").value.trim(),
        village: $("farmerVillageInput").value.trim(),
        notes: $("farmerNotesInput").value.trim()
      };
      try {
        if (id) {
          await dbUpdate("farmers", id, payload);
          showToast("Farmer updated!", "success");
        } else {
          await dbInsert("farmers", payload);
          showToast("Farmer added!", "success");
        }
        closeModal("farmerModal");
        await loadAllData();
      } catch (err) {
        showToast("Error saving farmer: " + err.message, "error");
      }
    });

    // Delegated Table & Alert Action Clicks
    document.body.addEventListener("click", async (e) => {
      const jumpBtn = e.target.closest("[data-jump-view]");
      if (jumpBtn) {
        switchView(jumpBtn.getAttribute("data-jump-view"));
        return;
      }

      const restockBtn = e.target.closest("[data-restock-prod]");
      if (restockBtn) {
        openAddStockModal({ productId: restockBtn.getAttribute("data-restock-prod") });
        return;
      }

      const sellBtn = e.target.closest("[data-sell-prod], [data-pick-sell-prod]");
      if (sellBtn) {
        const pid = sellBtn.getAttribute("data-sell-prod") || sellBtn.getAttribute("data-pick-sell-prod");
        switchView("sell");
        $("sellProductSelect").value = pid;
        onSellProductChanged();
        if ($("sellQty") && typeof $("sellQty").focus === "function") $("sellQty").focus();
        return;
      }

      const editProdBtn = e.target.closest("[data-edit-prod]");
      if (editProdBtn) {
        const p = state.products.find((x) => x.id === editProdBtn.getAttribute("data-edit-prod"));
        if (!p) return;
        $("editProdId").value = p.id;
        $("editProdName").value = p.name;
        $("editProdCategory").value = p.category;
        $("editProdUnit").value = p.unit;
        $("editProdSellPrice").value = p.default_sell_price;
        $("editProdLowAlert").value = p.low_stock_alert;
        openModal("productEditModal");
        return;
      }

      const delProdBtn = e.target.closest("[data-delete-prod]");
      if (delProdBtn) {
        const pid = delProdBtn.getAttribute("data-delete-prod");
        const p = state.products.find((x) => x.id === pid);
        if (!p) return;
        const sum = getProductStockSummary(p);
        openDeleteWarning({
          title: `Delete Stock "${p.name}"?`,
          message: `Warning: This will permanently delete "${p.name}" (${formatQty(sum.remaining, p.unit)} remaining) and all ${sum.batches.length} linked farmer purchase batch(es).`,
          details: "Existing past sales bills will stay in Sales History, but this product and its remaining stock will be removed.",
          confirmText: "Yes, Delete Stock",
          onConfirm: async () => {
            try {
              await dbDelete("products", pid);
              state.cart = state.cart.filter((item) => item.productId !== pid);
              await loadAllData();
              showToast(`Deleted stock "${p.name}".`, "success");
            } catch (err) {
              showToast("Delete failed: " + err.message, "error");
            }
          }
        });
        return;
      }

      const editBatchBtn = e.target.closest("[data-edit-batch]");
      if (editBatchBtn) {
        openAddStockModal({ batchId: editBatchBtn.getAttribute("data-edit-batch") });
        return;
      }

      const delBatchBtn = e.target.closest("[data-delete-batch]");
      if (delBatchBtn) {
        const bid = delBatchBtn.getAttribute("data-delete-batch");
        const b = state.batches.find((x) => x.id === bid);
        const p = b ? state.products.find((x) => x.id === b.product_id) : null;
        if (!b) return;
        openDeleteWarning({
          title: "Delete Farmer Purchase (Buy)?",
          message: `Warning: Delete purchase of ${formatQty(b.qty_bought, p ? p.unit : "")} ${p ? p.name : ""} from ${b.farmer_name} (${formatINR(b.total_buy_cost)})?`,
          details: `Remaining stock in this batch (${formatQty(b.qty_remaining, p ? p.unit : "")}) will be removed from inventory. Past sales history stays intact.`,
          confirmText: "Yes, Delete Buy Entry",
          onConfirm: async () => {
            try {
              await dbDelete("inventory_batches", bid);
              await loadAllData();
              showToast("Farmer purchase entry deleted.", "success");
            } catch (err) {
              showToast("Delete failed: " + err.message, "error");
            }
          }
        });
        return;
      }

      const toggleBatchPay = e.target.closest("[data-toggle-batch-pay], [data-mark-batch-paid]");
      if (toggleBatchPay) {
        const bid = toggleBatchPay.getAttribute("data-toggle-batch-pay") || toggleBatchPay.getAttribute("data-mark-batch-paid");
        const batch = state.batches.find((b) => b.id === bid);
        if (!batch) return;
        const nextStatus = toggleBatchPay.hasAttribute("data-mark-batch-paid")
          ? "paid"
          : (batch.payment_status === "paid" ? "pending" : "paid");
        await dbUpdate("inventory_batches", bid, { payment_status: nextStatus });
        await loadAllData();
        showToast(`Farmer payment marked as ${nextStatus.toUpperCase()}.`, "success");
        return;
      }

      const toggleSalePay = e.target.closest("[data-toggle-sale-pay], [data-mark-sale-paid]");
      if (toggleSalePay) {
        const sid = toggleSalePay.getAttribute("data-toggle-sale-pay") || toggleSalePay.getAttribute("data-mark-sale-paid");
        const sale = state.sales.find((s) => s.id === sid);
        if (!sale) return;
        const nextStatus = toggleSalePay.hasAttribute("data-mark-sale-paid")
          ? "paid"
          : (sale.payment_status === "paid" ? "pending" : "paid");
        const patch = { payment_status: nextStatus };
        if (nextStatus === "paid" && sale.payment_mode === "Pending") patch.payment_mode = "UPI";
        await dbUpdate("sales", sid, patch);
        await loadAllData();
        showToast(`Bill ${sale.bill_number} marked as ${nextStatus.toUpperCase()}.`, "success");
        return;
      }

      const receiptBtn = e.target.closest("[data-view-receipt]");
      if (receiptBtn) {
        openReceiptModal(receiptBtn.getAttribute("data-view-receipt"));
        return;
      }

      const voidBtn = e.target.closest("[data-void-sale]");
      if (voidBtn) {
        voidSale(voidBtn.getAttribute("data-void-sale"));
        return;
      }

      const buyFarmerBtn = e.target.closest("[data-buy-farmer]");
      if (buyFarmerBtn) {
        openAddStockModal({ farmerId: buyFarmerBtn.getAttribute("data-buy-farmer") });
        return;
      }

      const editFarmerBtn = e.target.closest("[data-edit-farmer]");
      if (editFarmerBtn) {
        const f = state.farmers.find((x) => x.id === editFarmerBtn.getAttribute("data-edit-farmer"));
        if (!f) return;
        $("editFarmerId").value = f.id;
        $("farmerNameInput").value = f.name;
        $("farmerContactInput").value = f.contact || "";
        $("farmerVillageInput").value = f.village || "";
        $("farmerNotesInput").value = f.notes || "";
        $("farmerModalTitle").textContent = "Edit Farmer Profile";
        openModal("farmerModal");
        return;
      }

      const delFarmerBtn = e.target.closest("[data-delete-farmer]");
      if (delFarmerBtn) {
        const fid = delFarmerBtn.getAttribute("data-delete-farmer");
        const f = state.farmers.find((x) => x.id === fid);
        if (!f) return;
        openDeleteWarning({
          title: `Delete Farmer "${f.name}"?`,
          message: `Warning: Remove "${f.name}" from Farmers Directory?`,
          details: "Existing purchase batches and cost records remain safe in your Purchase Ledger.",
          confirmText: "Yes, Delete Farmer",
          onConfirm: async () => {
            try {
              await dbDelete("farmers", fid);
              await loadAllData();
              showToast(`Farmer "${f.name}" removed from directory.`, "success");
            } catch (err) {
              showToast("Delete failed: " + err.message, "error");
            }
          }
        });
        return;
      }

      const togglePrintPay = e.target.closest("[data-toggle-print-pay]");
      if (togglePrintPay) {
        const pid = togglePrintPay.getAttribute("data-toggle-print-pay");
        const job = state.printJobs.find((j) => j.id === pid);
        if (!job) return;
        const nextStatus = job.payment_status === "paid" ? "pending" : "paid";
        const patch = { payment_status: nextStatus };
        if (nextStatus === "paid" && job.payment_mode === "Pending") patch.payment_mode = "Cash";
        await dbUpdate("print_jobs", pid, patch);
        await loadAllData();
        showToast(`Print job payment marked as ${nextStatus.toUpperCase()}.`, "success");
        return;
      }

      const editPrintBtn = e.target.closest("[data-edit-print]");
      if (editPrintBtn) {
        openPrintJobModal(editPrintBtn.getAttribute("data-edit-print"));
        return;
      }

      const delPrintBtn = e.target.closest("[data-delete-print]");
      if (delPrintBtn) {
        const pid = delPrintBtn.getAttribute("data-delete-print");
        const job = state.printJobs.find((j) => j.id === pid);
        if (!job) return;
        openDeleteWarning({
          title: "Delete Print / Form Entry?",
          message: `Warning: Delete "${job.work_title}" (${job.work_date} · ${formatINR(job.charge_amount)})?`,
          details: "This will remove the entry and its profit from your Print & Form Work reports.",
          confirmText: "Yes, Delete Entry",
          onConfirm: async () => {
            try {
              await dbDelete("print_jobs", pid);
              await loadAllData();
              showToast("Print work entry deleted.", "success");
            } catch (err) {
              showToast("Delete failed: " + err.message, "error");
            }
          }
        });
        return;
      }

      const viewPrintFileBtn = e.target.closest("[data-view-print-file]");
      if (viewPrintFileBtn) {
        const job = state.printJobs.find((j) => j.id === viewPrintFileBtn.getAttribute("data-view-print-file"));
        if (!job) return;
        $("attachModalTitle").textContent = job.file_name || "Attached Print File";
        $("attachModalBody").innerHTML = job.file_preview
          ? `<img src="${escapeHtml(job.file_preview)}" alt="Uploaded print preview" style="max-width:100%;max-height:65vh;border-radius:8px;border:1px solid #e2ddd0;">
             <p class="sub-text" style="margin-top:10px;">${escapeHtml(job.work_title)} · ${escapeHtml(job.work_date)}</p>`
          : `<p><strong>File Name:</strong> ${escapeHtml(job.file_name)}</p>
             <p class="sub-text">Document/PDF file attached as reference for <strong>${escapeHtml(job.work_title)}</strong> on ${escapeHtml(job.work_date)}.</p>`;
        openModal("attachmentModal");
      }
    });

    // Warning Modal Confirm Button
    $("confirmWarnProceedBtn").addEventListener("click", async () => {
      const cb = pendingConfirmCallback;
      pendingConfirmCallback = null;
      const restoreChecked = $("warnRestoreStockChk") ? $("warnRestoreStockChk").checked : true;
      closeModal("confirmWarningModal");
      if (typeof cb === "function") {
        await cb(restoreChecked);
      }
    });

    // Print & Form Work Controls
    $("openAddPrintJobBtn").addEventListener("click", () => openPrintJobModal());
    $("exportPrintCsvBtn").addEventListener("click", exportPrintCsv);
    $("printTypeFilter").addEventListener("change", () => {
      state.printTypeFilter = $("printTypeFilter").value || "all";
      renderPrintingSection();
    });
    $("printSearchInput").addEventListener("input", renderPrintingSection);
    $("printPeriodPills").addEventListener("click", (e) => {
      const pill = e.target.closest(".pill");
      if (!pill) return;
      document.querySelectorAll("#printPeriodPills .pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      state.printPeriod = pill.getAttribute("data-print-period");
      $("printCustomDateFilter").classList.toggle("hidden", state.printPeriod !== "custom");
      if (state.printPeriod !== "custom") renderPrintingSection();
    });
    $("applyPrintCustomDateBtn").addEventListener("click", () => {
      state.printDateFrom = $("printDateFrom").value;
      state.printDateTo = $("printDateTo").value;
      renderPrintingSection();
    });
    $("printChartModeTabs").addEventListener("click", (e) => {
      const tab = e.target.closest(".sub-tab");
      if (!tab) return;
      document.querySelectorAll("#printChartModeTabs .sub-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      state.printChartMode = tab.getAttribute("data-print-chart");
      renderPrintingSection();
    });
    $("printReportTabs").addEventListener("click", (e) => {
      const tab = e.target.closest(".sub-tab");
      if (!tab) return;
      document.querySelectorAll("#printReportTabs .sub-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      state.printReportTab = tab.getAttribute("data-print-tab");
      renderPrintingSection();
    });
    $("pjCharge").addEventListener("input", updatePjLiveProfit);
    $("pjCost").addEventListener("input", updatePjLiveProfit);
    $("pjFileUpload").addEventListener("change", async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const preview = await compressImageToDataUrl(file);
      state.pendingAttachment = { fileName: file.name, filePreview: preview };
      $("pjFileStatus").textContent = `Ready: ${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`;
    });
    $("printJobForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const editId = $("printJobEditId").value;
      const paymentMode = $("pjPaymentMode").value || "Cash";
      const charge = round2(Number($("pjCharge").value) || 0);
      const cost = round2(Number($("pjCost").value) || 0);
      const payload = {
        work_date: $("pjDate").value || todayISO(),
        service_type: $("pjServiceType").value || "Form Work",
        work_title: $("pjTitle").value.trim(),
        bw_pages: Math.max(0, parseInt($("pjBwPages").value, 10) || 0),
        color_pages: Math.max(0, parseInt($("pjColorPages").value, 10) || 0),
        customer_name: $("pjCustomerName").value.trim() || "Direct Customer",
        customer_contact: $("pjCustomerContact").value.trim(),
        charge_amount: charge,
        cost_amount: cost,
        profit_amount: round2(charge - cost),
        payment_mode: paymentMode,
        payment_status: paymentMode === "Pending" ? "pending" : "paid",
        file_name: state.pendingAttachment.fileName || "",
        file_preview: state.pendingAttachment.filePreview || "",
        notes: $("pjNotes").value.trim()
      };
      if (!payload.work_title) {
        showToast("Please describe the print or form work.", "error");
        return;
      }
      try {
        if (editId) {
          await dbUpdate("print_jobs", editId, payload);
          showToast("Print / form work updated!", "success");
        } else {
          await dbInsert("print_jobs", payload);
          showToast(`Saved print work! Net Profit: ${formatINR(payload.profit_amount)}`, "success");
        }
        closeModal("printJobModal");
        await loadAllData();
      } catch (err) {
        showToast("Could not save print work: " + err.message, "error");
      }
    });

    // Exports & Settings
    $("exportInventoryCsvBtn").addEventListener("click", exportInventoryCsv);
    $("exportSalesCsvBtn").addEventListener("click", exportSalesCsv);
    $("exportProfitCsvBtn").addEventListener("click", exportProfitCsv);

    $("exportJsonBtn").addEventListener("click", () => {
      const payload = {
        exportedAt: new Date().toISOString(),
        products: state.products,
        farmers: state.farmers,
        batches: state.batches,
        sales: state.sales,
        saleItems: state.saleItems,
        printJobs: state.printJobs
      };
      downloadFile(`gorkha-origins-backup-${todayISO()}.json`, JSON.stringify(payload, null, 2), "application/json");
      showToast("Full backup JSON downloaded.", "success");
    });

    $("importJsonInput").addEventListener("change", async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      await importJsonBackup(file);
      e.target.value = "";
    });

    $("loadSampleDataBtn").addEventListener("click", loadSampleSittongData);
    $("clearSampleOnlyBtn").addEventListener("click", clearSampleDataOnly);
    $("clearSampleSettingsBtn").addEventListener("click", clearSampleDataOnly);

    $("clearAllLocalBtn").addEventListener("click", async () => {
      if (!confirm("Delete ALL local inventory, farmer, sales, and print records from this browser?")) return;
      writeLocalDB({ products: [], farmers: [], batches: [], sales: [], saleItems: [], printJobs: [] });
      state.cart = [];
      await loadAllData();
      showToast("Local data cleared.", "info");
    });

    $("disconnectCloudOverrideBtn").addEventListener("click", async () => {
      if (!confirm("Clear browser Supabase override and return to setup screen?")) return;
      localStorage.removeItem(CLOUD_OVERRIDE_KEY);
      if (state.supabase) await state.supabase.auth.signOut();
      showAuthScreen();
      await initAuth();
    });
  }

  // Initialize
  document.addEventListener("DOMContentLoaded", async () => {
    bindEvents();
    await initAuth();
  });
})();
