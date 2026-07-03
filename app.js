/* =========================================================
   DairyLedger — app.js
   Complete client-side logic. No backend, no frameworks.
   Data persisted entirely in localStorage.
   ========================================================= */

(function () {
  "use strict";

  /* =======================================================
     STORAGE KEYS & STATE
     ======================================================= */
  const STORAGE_KEY = "dairyledger_data_v1";

  /**
   * Shape of state.customers[i]:
   *  { id, name, mobile, address, litres, rate, createdAt }
   *
   * Shape of state.entries:
   *  key = `${customerId}_${year}_${month}` -> array of 31 day objects
   *  day object: { date, litres, rate, amount }
   *  We store entries keyed by customer, with a nested map by "YYYY-MM"
   *  state.entries[customerId]["YYYY-MM"] = [ {date,litres,rate,amount}, ... ]
   *  (Older saved data may still carry a leftover "session" field per day from
   *  a previous version of the app — it's simply ignored now, never read or
   *  written, and harmless to leave sitting in already-stored JSON.)
   *
   * Shape of state.payments[customerId] = [ {id, date, amount, notes} ]
   */
  let state = {
    customers: [],
    entries: {},
    payments: {}
  };

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        state.customers = parsed.customers || [];
        state.entries = parsed.entries || {};
        state.payments = parsed.payments || {};
      }
    } catch (e) {
      console.error("Failed to load data:", e);
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      console.error("Failed to save data:", e);
      showToast("Storage error — could not save data", "error");
    }
  }

  function uid(prefix) {
    return prefix + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  /* =======================================================
     UTILITIES
     ======================================================= */
  function fmtMoney(n) {
    n = Number(n) || 0;
    return "₹" + n.toLocaleString("en-IN", { maximumFractionDigits: 2, minimumFractionDigits: 0 });
  }
  function fmtLitres(n) {
    n = Number(n) || 0;
    return (Math.round(n * 100) / 100).toString() + " L";
  }
  function daysInMonth(year, month /* 1-12 */) {
    return new Date(year, month, 0).getDate();
  }
  function monthKey(year, month) {
    return year + "-" + String(month).padStart(2, "0");
  }
  function initials(name) {
    if (!name) return "?";
    const parts = name.trim().split(/\s+/);
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str == null ? "" : String(str);
    return div.innerHTML;
  }
  function todayStr() {
    const d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }

  /* =======================================================
     DERIVED DATA HELPERS
     ======================================================= */
  function getCustomer(id) {
    return state.customers.find((c) => c.id === id);
  }

  function getMonthEntries(customerId, year, month) {
    const cust = getCustomer(customerId);
    const key = monthKey(year, month);
    if (!state.entries[customerId]) state.entries[customerId] = {};
    if (!state.entries[customerId][key]) {
      // initialize full month with auto-filled litres/rate from customer fixed values
      const dim = daysInMonth(year, month);
      const arr = [];
      for (let d = 1; d <= dim; d++) {
        arr.push({
          date: d,
          litres: cust ? cust.litres : 0,
          rate: cust ? cust.rate : 0,
          amount: round2((cust ? cust.litres : 0) * (cust ? cust.rate : 0))
        });
      }
      state.entries[customerId][key] = arr;
    }
    return state.entries[customerId][key];
  }

  // Read-only counterpart to getMonthEntries: never creates/saves a month that
  // doesn't already exist. Used anywhere we're just reporting on data (totals,
  // dashboard, reports, printed bills) so that opening a report for a month the
  // user never actually visited doesn't silently fabricate and persist a full
  // month of entries for it. The preview still reflects the customer's standing
  // fixed litres/rate (so an unvisited month still bills correctly by default,
  // matching how the live entry table auto-fills) — it just isn't saved to state
  // unless the user actually opens and edits that month.
  function peekMonthEntries(customerId, year, month) {
    const key = monthKey(year, month);
    const existing = state.entries[customerId] && state.entries[customerId][key];
    if (existing) return existing;
    const cust = getCustomer(customerId);
    const dim = daysInMonth(year, month);
    const arr = [];
    for (let d = 1; d <= dim; d++) {
      const litres = cust ? cust.litres : 0;
      const rate = cust ? cust.rate : 0;
      arr.push({ date: d, litres, rate, amount: round2(litres * rate) });
    }
    return arr;
  }

  // ---- Option 3: "Change Customer Master Milk Litre" propagation ----
  // Updates the customer's standing fixed litres AND retroactively/prospectively
  // rewrites already-saved month entries from a given cutoff date forward,
  // depending on which of the four strategies the user picked:
  //   "today"     -> from today's date forward (current month + all future)
  //   "selected"  -> from a specific user-chosen date forward
  //   "nextmonth" -> the 1st of next month forward; this month is untouched
  //   "allfuture" -> identical cutoff to "nextmonth" (this month untouched,
  //                  every future month updates) — kept as a distinct option
  //                  since it reads more clearly to a non-technical user and
  //                  emphasizes "every month from here on", not just one.
  // In every case the customer master record (c.litres) is updated so any
  // month that doesn't exist yet in state.entries will auto-fill correctly
  // when it's first opened later.
  function applyLitresChangeFromDate(customerId, newLitres, strategy, selectedDateISO) {
    const c = getCustomer(customerId);
    if (!c) return { monthsTouched: 0 };

    const today = new Date();
    let cutoffYear, cutoffMonth, cutoffDate;

    if (strategy === "today") {
      cutoffYear = today.getFullYear();
      cutoffMonth = today.getMonth() + 1;
      cutoffDate = today.getDate();
    } else if (strategy === "selected") {
      const d = new Date(selectedDateISO + "T00:00:00");
      cutoffYear = d.getFullYear();
      cutoffMonth = d.getMonth() + 1;
      cutoffDate = d.getDate();
    } else {
      // "nextmonth" and "allfuture" both start at day 1 of next calendar month
      const nextMonthDate = new Date(today.getFullYear(), today.getMonth() + 1, 1);
      cutoffYear = nextMonthDate.getFullYear();
      cutoffMonth = nextMonthDate.getMonth() + 1;
      cutoffDate = 1;
    }
    const cutoffKey = monthKey(cutoffYear, cutoffMonth);

    let monthsTouched = 0;
    const monthMap = state.entries[customerId] || {};
    Object.keys(monthMap).forEach((key) => {
      // Only months at/after the cutoff month can possibly be affected.
      if (key < cutoffKey) return;
      const entries = monthMap[key];
      let touchedThisMonth = false;
      entries.forEach((e) => {
        // Within the exact cutoff month, only days >= the cutoff date change.
        // Every month strictly after the cutoff month updates in full.
        const withinCutoffMonth = key === cutoffKey;
        if (withinCutoffMonth && e.date < cutoffDate) return;
        e.litres = newLitres;
        e.amount = round2(newLitres * (Number(e.rate) || 0));
        touchedThisMonth = true;
      });
      if (touchedThisMonth) monthsTouched++;
    });

    // Always update the standing fixed value so months not yet opened
    // (including the cutoff month itself, if it was never visited) default
    // correctly the first time they're viewed.
    c.litres = newLitres;

    return { monthsTouched, cutoffYear, cutoffMonth, cutoffDate };
  }

  function round2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  function monthTotals(customerId, year, month) {
    const entries = peekMonthEntries(customerId, year, month);
    let litres = 0,
      amount = 0;
    entries.forEach((e) => {
      litres += Number(e.litres) || 0;
      amount += Number(e.amount) || 0;
    });
    return { litres: round2(litres), amount: round2(amount) };
  }

  function monthPaid(customerId, year, month) {
    const list = state.payments[customerId] || [];
    const key = monthKey(year, month);
    let paid = 0;
    list.forEach((p) => {
      if (p.date && p.date.slice(0, 7) === key) paid += Number(p.amount) || 0;
    });
    return round2(paid);
  }

  function totalPaidAllTime(customerId) {
    const list = state.payments[customerId] || [];
    return round2(list.reduce((sum, p) => sum + (Number(p.amount) || 0), 0));
  }

  function totalDueAllTime(customerId) {
    // total amount across ALL recorded months for this customer
    const monthMap = state.entries[customerId] || {};
    let total = 0;
    Object.keys(monthMap).forEach((key) => {
      monthMap[key].forEach((e) => {
        total += Number(e.amount) || 0;
      });
    });
    return round2(total);
  }

  function totalLitresAllTime(customerId) {
    const monthMap = state.entries[customerId] || {};
    let total = 0;
    Object.keys(monthMap).forEach((key) => {
      monthMap[key].forEach((e) => {
        total += Number(e.litres) || 0;
      });
    });
    return round2(total);
  }

  function customerBalance(customerId) {
    const due = totalDueAllTime(customerId);
    const paid = totalPaidAllTime(customerId);
    return round2(due - paid);
  }

  function globalTotals() {
    let totalLitres = 0,
      totalAmount = 0,
      totalPaid = 0;
    state.customers.forEach((c) => {
      const due = totalDueAllTime(c.id);
      totalAmount += due;
      totalPaid += totalPaidAllTime(c.id);
      const monthMap = state.entries[c.id] || {};
      Object.keys(monthMap).forEach((key) => {
        monthMap[key].forEach((e) => (totalLitres += Number(e.litres) || 0));
      });
    });
    return {
      customers: state.customers.length,
      litres: round2(totalLitres),
      amount: round2(totalAmount),
      paid: round2(totalPaid),
      balance: round2(totalAmount - totalPaid)
    };
  }

  /* =======================================================
     TOAST
     ======================================================= */
  let toastTimer = null;
  function showToast(msg, type) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.className = "toast show" + (type === "error" ? " toast-error" : type === "success" ? " toast-success" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.remove("show");
    }, 2400);
  }

  /* =======================================================
     CONFIRM MODAL
     ======================================================= */
  let confirmIsOpen = false;
  function confirmAction(title, message, okLabel) {
    return new Promise((resolve) => {
      // Guard: if a confirm dialog is already open, force-close it first
      // so dialogs can never stack or get stuck.
      const overlay = document.getElementById("confirmOverlay");
      if (confirmIsOpen) {
        overlay.hidden = true;
        confirmIsOpen = false;
      }
      confirmIsOpen = true;

      document.getElementById("confirmTitle").textContent = title;
      document.getElementById("confirmMessage").textContent = message;
      const okBtn = document.getElementById("confirmOk");
      const cancelBtn = document.getElementById("confirmCancel");
      okBtn.textContent = okLabel || "Delete";
      overlay.hidden = false;

      function cleanup(result) {
        overlay.hidden = true;
        confirmIsOpen = false;
        okBtn.removeEventListener("click", onOk);
        cancelBtn.removeEventListener("click", onCancel);
        overlay.removeEventListener("click", onOverlayClick);
        document.removeEventListener("keydown", onKeydown);
        resolve(result);
      }
      function onOk() {
        cleanup(true);
      }
      function onCancel() {
        cleanup(false);
      }
      function onOverlayClick(e) {
        if (e.target === overlay) cleanup(false); // click on backdrop, not the card
      }
      function onKeydown(e) {
        if (e.key === "Escape") cleanup(false);
      }
      okBtn.addEventListener("click", onOk);
      cancelBtn.addEventListener("click", onCancel);
      overlay.addEventListener("click", onOverlayClick);
      document.addEventListener("keydown", onKeydown);
    });
  }

  /* =======================================================
     LITRES CHANGE STRATEGY MODAL (Option 3)
     ======================================================= */
  let strategyModalIsOpen = false;
  // Resolves to { strategy: "today"|"selected"|"nextmonth"|"allfuture", date: "YYYY-MM-DD"|null }
  // or null if the user cancels.
  function askLitresStrategy(oldLitres, newLitres) {
    return new Promise((resolve) => {
      const overlay = document.getElementById("litresStrategyOverlay");
      if (strategyModalIsOpen) {
        overlay.hidden = true;
        strategyModalIsOpen = false;
      }
      strategyModalIsOpen = true;

      document.getElementById("litresStrategySubtitle").textContent =
        `Fixed milk litres is changing from ${fmtLitres(oldLitres)} to ${fmtLitres(newLitres)}. Choose when this should take effect.`;

      // Reset to default selection each time it opens
      const radios = overlay.querySelectorAll('input[name="litresStrategy"]');
      radios.forEach((r) => (r.checked = r.value === "today"));
      const dateField = document.getElementById("strategyDateField");
      const dateInput = document.getElementById("strategyDateInput");
      dateInput.value = todayStr();
      dateField.hidden = true;

      const okBtn = document.getElementById("strategyOk");
      const cancelBtn = document.getElementById("strategyCancel");
      overlay.hidden = false;

      function syncDateFieldVisibility() {
        const selected = overlay.querySelector('input[name="litresStrategy"]:checked');
        dateField.hidden = !selected || selected.value !== "selected";
      }
      radios.forEach((r) => r.addEventListener("change", syncDateFieldVisibility));
      syncDateFieldVisibility();

      function cleanup(result) {
        overlay.hidden = true;
        strategyModalIsOpen = false;
        radios.forEach((r) => r.removeEventListener("change", syncDateFieldVisibility));
        okBtn.removeEventListener("click", onOk);
        cancelBtn.removeEventListener("click", onCancel);
        overlay.removeEventListener("click", onOverlayClick);
        document.removeEventListener("keydown", onKeydown);
        resolve(result);
      }
      function onOk() {
        const selected = overlay.querySelector('input[name="litresStrategy"]:checked');
        const strategy = selected ? selected.value : "today";
        if (strategy === "selected" && !dateInput.value) {
          showToast("Please choose a start date", "error");
          return;
        }
        cleanup({ strategy, date: strategy === "selected" ? dateInput.value : null });
      }
      function onCancel() {
        cleanup(null);
      }
      function onOverlayClick(e) {
        if (e.target === overlay) cleanup(null);
      }
      function onKeydown(e) {
        if (e.key === "Escape") cleanup(null);
      }
      okBtn.addEventListener("click", onOk);
      cancelBtn.addEventListener("click", onCancel);
      overlay.addEventListener("click", onOverlayClick);
      document.addEventListener("keydown", onKeydown);
    });
  }

  /* =======================================================
     NAVIGATION / ROUTER
     ======================================================= */
  const screens = document.querySelectorAll(".screen");
  const navButtons = document.querySelectorAll(".nav-btn");
  const bottomNav = document.getElementById("bottomNav");
  const fab = document.getElementById("fabAdd");
  const topbarBrand = document.getElementById("topbarBrand");
  const topbarTitle = document.getElementById("topbarTitle");
  const topbarSubtitle = document.getElementById("topbarSubtitle");
  const backBtn = document.getElementById("backBtn");
  const topbarAction = document.getElementById("topbarAction");

  let currentScreen = "dashboard";
  let navHistory = [];
  let activeCustomerId = null;

  const TOP_LEVEL_SCREENS = ["dashboard", "customers", "payments", "reports", "settings"];

  function showScreen(name, opts) {
    opts = opts || {};
    screens.forEach((s) => s.classList.remove("active"));
    const target = document.getElementById("screen-" + name);
    if (target) target.classList.add("active");

    const isTopLevel = TOP_LEVEL_SCREENS.includes(name);

    // bottom nav highlight + visibility
    if (isTopLevel) {
      navButtons.forEach((b) => b.classList.toggle("active", b.dataset.nav === name));
      bottomNav.style.display = "flex";
    } else {
      bottomNav.style.display = "none";
    }

    // top bar
    if (name === "dashboard") {
      topbarBrand.hidden = false;
      topbarTitle.hidden = true;
      backBtn.hidden = true;
      topbarAction.hidden = true;
      fab.hidden = true;
    } else {
      topbarBrand.hidden = true;
      topbarTitle.hidden = false;
      topbarTitle.textContent = opts.title || titleFor(name);
      backBtn.hidden = isTopLevel; // top-level screens: no back, but show on sub-screens
      topbarAction.hidden = true;
      fab.hidden = name !== "customers";
    }

    currentScreen = name;
    document.getElementById("screenArea").scrollTop = 0;
  }

  function titleFor(name) {
    const map = {
      customers: "Customers",
      payments: "Payments",
      reports: "Reports",
      settings: "Settings",
      "customer-form": "Add Customer",
      "customer-detail": "Customer Details"
    };
    return map[name] || "DairyLedger";
  }

  function navigateTo(name, opts) {
    if (!TOP_LEVEL_SCREENS.includes(currentScreen) && TOP_LEVEL_SCREENS.includes(name)) {
      navHistory = []; // reset history when jumping via bottom nav
    }
    if (TOP_LEVEL_SCREENS.includes(name)) {
      navHistory = [name];
    } else {
      navHistory.push(name);
    }
    showScreen(name, opts);
    afterNavigate(name, opts);
  }

  function goBack() {
    navHistory.pop(); // remove current
    const prev = navHistory[navHistory.length - 1] || "dashboard";
    showScreen(prev);
    afterNavigate(prev);
  }

  function afterNavigate(name, opts) {
    if (name === "dashboard") renderDashboard();
    if (name === "customers") renderCustomerList();
    if (name === "customer-form") {} // handled by openers
    if (name === "customer-detail") renderCustomerDetail(activeCustomerId);
    if (name === "payments") renderBalanceList();
    if (name === "reports") {} // handled by tile click
    if (name === "settings") {}
  }

  backBtn.addEventListener("click", goBack);

  navButtons.forEach((btn) => {
    btn.addEventListener("click", () => navigateTo(btn.dataset.nav));
  });

  // generic delegated [data-nav] handler (links inside screens)
  document.addEventListener("click", (e) => {
    const navEl = e.target.closest("[data-nav]");
    if (navEl && !navEl.classList.contains("nav-btn")) {
      navigateTo(navEl.dataset.nav);
    }
  });

  /* =======================================================
     DASHBOARD RENDERING
     ======================================================= */
  const SUMMARY_DEFS = [
    { key: "customers", label: "Total Customers", icon: "👥", tone: "green", fmt: (v) => v },
    { key: "litres", label: "Total Litres", icon: "🥛", tone: "blue", fmt: fmtLitres },
    { key: "amount", label: "Total Amount", icon: "💰", tone: "green", fmt: fmtMoney },
    { key: "paid", label: "Paid Amount", icon: "✅", tone: "green", fmt: fmtMoney },
    { key: "balance", label: "Balance Amount", icon: "⚠️", tone: "amber", fmt: fmtMoney }
  ];

  function iconSvgFor(key) {
    // simple inline glyphs already provided as emoji in SUMMARY_DEFS; kept simple intentionally
    return "";
  }

  function renderDashboard() {
    const totals = globalTotals();
    document.getElementById("heroDate").textContent = new Date().toLocaleDateString("en-IN", {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric"
    });

    const grid = document.getElementById("summaryGrid");
    grid.innerHTML = SUMMARY_DEFS.map((def, i) => {
      const val = totals[def.key];
      const isFull = def.key === "balance" || def.key === "amount" ? false : false;
      return `
        <div class="summary-card tone-${def.tone}${isFull ? " full" : ""}">
          <div class="icon">${def.icon}</div>
          <div class="label">${def.label}</div>
          <div class="value num">${def.fmt(val)}</div>
        </div>`;
    }).join("");

    // recent customers (last 5 added, most recent first)
    const recent = [...state.customers].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 5);
    const list = document.getElementById("dashboardRecentList");
    const emptyEl = document.getElementById("dashboardEmpty");

    if (state.customers.length === 0) {
      list.innerHTML = "";
      emptyEl.hidden = false;
      document.querySelector("#screen-dashboard .section-row").style.display = "none";
    } else {
      emptyEl.hidden = true;
      document.querySelector("#screen-dashboard .section-row").style.display = "flex";
      list.innerHTML = recent.map((c) => customerCardHtml(c, true)).join("");
    }
  }

  /* =======================================================
     CUSTOMER CARD HTML
     ======================================================= */
  function customerCardHtml(c, compact) {
    const bal = customerBalance(c.id);
    const balClass = bal > 0 ? "due" : "zero";
    return `
      <div class="customer-card" data-customer-id="${c.id}">
        <div class="cc-top" data-open-detail="${c.id}">
          <div class="cc-avatar">${escapeHtml(initials(c.name))}</div>
          <div class="cc-info">
            <div class="cc-name">${escapeHtml(c.name)}</div>
            <div class="cc-mobile">${escapeHtml(c.mobile)}</div>
          </div>
          <div class="cc-balance-pill ${balClass}">${bal > 0 ? fmtMoney(bal) + " due" : "Settled"}</div>
        </div>
        ${
          compact
            ? ""
            : `
        <div class="cc-meta">
          <div class="cc-meta-chip"><div class="chip-label">Litres/day</div><div class="chip-value">${fmtLitres(c.litres)}</div></div>
          <div class="cc-meta-chip"><div class="chip-label">Rate</div><div class="chip-value">${fmtMoney(c.rate)}</div></div>
          <div class="cc-meta-chip"><div class="chip-label">Balance</div><div class="chip-value">${fmtMoney(bal)}</div></div>
        </div>
        <div class="cc-actions">
          <button class="btn btn-ghost" data-open-detail="${c.id}">View</button>
          <button class="btn btn-outline" data-edit-customer="${c.id}">Edit</button>
          <button class="btn btn-danger" data-delete-customer="${c.id}">Delete</button>
        </div>`
        }
      </div>`;
  }

  /* =======================================================
     CUSTOMER LIST SCREEN
     ======================================================= */
  function renderCustomerList(filterText) {
    const listEl = document.getElementById("customerList");
    const emptyEl = document.getElementById("customersEmpty");
    let list = [...state.customers].sort((a, b) => a.name.localeCompare(b.name));

    if (filterText) {
      const f = filterText.trim().toLowerCase();
      list = list.filter((c) => c.name.toLowerCase().includes(f) || c.mobile.includes(f));
    }

    if (list.length === 0) {
      listEl.innerHTML = "";
      emptyEl.hidden = false;
    } else {
      emptyEl.hidden = true;
      listEl.innerHTML = list.map((c) => customerCardHtml(c, false)).join("");
    }
  }

  document.getElementById("customerSearch").addEventListener("input", (e) => {
    renderCustomerList(e.target.value);
  });

  // Delegated handlers for customer list interactions
  document.addEventListener("click", async (e) => {
    const openEl = e.target.closest("[data-open-detail]");
    if (openEl) {
      activeCustomerId = openEl.dataset.openDetail;
      navigateTo("customer-detail");
      return;
    }
    const editEl = e.target.closest("[data-edit-customer]");
    if (editEl) {
      openCustomerForm(editEl.dataset.editCustomer);
      return;
    }
    const delEl = e.target.closest("[data-delete-customer]");
    if (delEl) {
      const id = delEl.dataset.deleteCustomer;
      const cust = getCustomer(id);
      const ok = await confirmAction(
        "Delete customer?",
        `This will permanently delete ${cust ? cust.name : "this customer"} along with all their entries and payment history.`,
        "Delete"
      );
      if (ok) {
        state.customers = state.customers.filter((c) => c.id !== id);
        delete state.entries[id];
        delete state.payments[id];
        saveState();
        showToast("Customer deleted", "success");
        renderCustomerList(document.getElementById("customerSearch").value);
        renderDashboard();
      }
      return;
    }
    const addBtn = e.target.closest('[data-action="add-customer"]');
    if (addBtn) {
      openCustomerForm(null);
    }
  });

  /* =======================================================
     CUSTOMER FORM (add/edit)
     ======================================================= */
  const customerForm = document.getElementById("customerForm");

  function openCustomerForm(customerId) {
    customerForm.reset();
    document.getElementById("customerId").value = customerId || "";
    if (customerId) {
      const c = getCustomer(customerId);
      if (c) {
        document.getElementById("custName").value = c.name;
        document.getElementById("custMobile").value = c.mobile;
        document.getElementById("custAddress").value = c.address || "";
        document.getElementById("custLitres").value = c.litres;
        document.getElementById("custRate").value = c.rate;
      }
      document.getElementById("saveCustomerBtn").textContent = "Update customer";
    } else {
      document.getElementById("saveCustomerBtn").textContent = "Save customer";
    }
    navigateTo("customer-form", { title: customerId ? "Edit Customer" : "Add Customer" });
  }

  fab.addEventListener("click", () => openCustomerForm(null));
  document.getElementById("cancelCustomerForm").addEventListener("click", goBack);

  // Native HTML5 constraints (required/pattern/step/min) silently block the
  // "submit" event from ever firing when violated — our submit handler below
  // would simply never run, with no feedback to the user. We listen for the
  // "invalid" event (which DOES fire in that case) on each field so a mistake
  // like a fractional value tripping a step mismatch always surfaces a clear
  // toast instead of the form just doing nothing when tapped.
  customerForm.querySelectorAll("input").forEach((input) => {
    input.addEventListener("invalid", () => {
      const field = input.previousElementSibling ? input.previousElementSibling.textContent : "a field";
      if (input.validity.valueMissing) {
        showToast(`${field} is required`, "error");
      } else if (input.validity.patternMismatch || input.validity.stepMismatch || input.validity.rangeUnderflow) {
        showToast(`Please check the value entered for ${field}`, "error");
      } else {
        showToast(`${field} has an invalid value`, "error");
      }
    });
  });

  customerForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const id = document.getElementById("customerId").value;
    const name = document.getElementById("custName").value.trim();
    const mobile = document.getElementById("custMobile").value.trim();
    const address = document.getElementById("custAddress").value.trim();
    const litres = parseFloat(document.getElementById("custLitres").value) || 0;
    const rate = parseFloat(document.getElementById("custRate").value) || 0;

    if (!name || !mobile) {
      showToast("Please fill in all required fields", "error");
      return;
    }
    if (!/^\d{10}$/.test(mobile)) {
      showToast("Mobile number must be 10 digits", "error");
      return;
    }

    if (id) {
      const c = getCustomer(id);
      if (!c) return;

      // Option 3: if the fixed litres value actually changed on an existing
      // customer, ask when the change should take effect before touching any
      // saved entry data. A no-op change (same value re-saved) skips the
      // prompt entirely — nothing to propagate.
      const litresChanged = round2(litres) !== round2(c.litres);
      let propagationResult = null;
      if (litresChanged) {
        const choice = await askLitresStrategy(c.litres, litres);
        if (!choice) return; // user cancelled — abandon the whole save, not just the litres part
        propagationResult = applyLitresChangeFromDate(id, litres, choice.strategy, choice.date);
      }

      c.name = name;
      c.mobile = mobile;
      c.address = address;
      c.rate = rate;
      if (!litresChanged) c.litres = litres; // applyLitresChangeFromDate already set this when it ran

      saveState();
      goBack();
      renderCustomerList();
      renderDashboard();

      if (litresChanged && propagationResult) {
        const monthWord = propagationResult.monthsTouched === 1 ? "month" : "months";
        showToast(
          propagationResult.monthsTouched > 0
            ? `Customer updated — ${propagationResult.monthsTouched} ${monthWord} recalculated`
            : "Customer updated",
          "success"
        );
      } else {
        showToast("Customer updated", "success");
      }
      return;
    }

    // New customer (no history to propagate against)
    if (state.customers.some((c) => c.mobile === mobile)) {
      showToast("A customer with this mobile number already exists", "error");
      return;
    }
    state.customers.push({
      id: uid("cust"),
      name,
      mobile,
      address,
      litres,
      rate,
      createdAt: Date.now()
    });
    saveState();
    goBack();
    renderCustomerList();
    renderDashboard();
    showToast("Customer added", "success");
  });

  /* =======================================================
     CUSTOMER DETAIL SCREEN
     ======================================================= */
  const MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];

  function populateMonthYearSelects() {
    const monthSel = document.getElementById("entryMonth");
    const yearSel = document.getElementById("entryYear");
    if (monthSel.options.length === 0) {
      monthSel.innerHTML = MONTH_NAMES.map((m, i) => `<option value="${i + 1}">${m}</option>`).join("");
    }
    if (yearSel.options.length === 0) {
      const curYear = new Date().getFullYear();
      const years = [];
      for (let y = curYear - 3; y <= curYear + 1; y++) years.push(y);
      yearSel.innerHTML = years.map((y) => `<option value="${y}">${y}</option>`).join("");
    }
  }

  function renderCustomerDetail(customerId) {
    const c = getCustomer(customerId);
    if (!c) {
      goBack();
      return;
    }
    populateMonthYearSelects();
    const now = new Date();
    document.getElementById("entryMonth").value = now.getMonth() + 1;
    document.getElementById("entryYear").value = now.getFullYear();

    document.getElementById("topbarTitle").textContent = c.name;

    const bal = customerBalance(c.id);
    const totalLitres = totalLitresAllTime(c.id);
    const totalAmount = totalDueAllTime(c.id);
    const totalPaid = totalPaidAllTime(c.id);
    document.getElementById("detailProfile").innerHTML = `
      <div class="dp-top">
        <div class="dp-avatar">${escapeHtml(initials(c.name))}</div>
        <div>
          <div class="dp-name">${escapeHtml(c.name)}</div>
          <div class="dp-mobile">📞 ${escapeHtml(c.mobile)}</div>
          ${c.address ? `<div class="dp-address">${escapeHtml(c.address)}</div>` : ""}
        </div>
      </div>
      <div class="dp-stats">
        <div class="dp-stat"><div class="ds-label">Litres/day</div><div class="ds-value">${fmtLitres(c.litres)}</div></div>
        <div class="dp-stat"><div class="ds-label">Rate</div><div class="ds-value">${fmtMoney(c.rate)}</div></div>
        <div class="dp-stat"><div class="ds-label">Total Litres</div><div class="ds-value">${fmtLitres(totalLitres)}</div></div>
        <div class="dp-stat"><div class="ds-label">Total Amount</div><div class="ds-value">${fmtMoney(totalAmount)}</div></div>
        <div class="dp-stat"><div class="ds-label">Paid</div><div class="ds-value">${fmtMoney(totalPaid)}</div></div>
        <div class="dp-stat"><div class="ds-label">Balance</div><div class="ds-value">${fmtMoney(bal)}</div></div>
      </div>
      <div class="dp-actions">
        <button class="btn" data-edit-customer="${c.id}">✏️ Edit</button>
        <button class="btn danger-ghost" data-delete-customer="${c.id}">🗑️ Delete</button>
      </div>
      <div class="dp-actions">
        <button class="btn" id="dpPrintBillBtn">🖨️ Print Bill</button>
        <button class="btn" id="dpDownloadPdfBtn">⬇️ Download PDF</button>
      </div>
    `;
    document.getElementById("dpPrintBillBtn").addEventListener("click", printBillForCurrentDetailView);
    document.getElementById("dpDownloadPdfBtn").addEventListener("click", downloadPdfForCurrentDetailView);

    // default tab = entries
    document.querySelectorAll("#detailTabs .tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === "entries"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === "tab-entries"));

    renderEntryTable(c.id, now.getFullYear(), now.getMonth() + 1);
    renderPaymentHistory(c.id);
    document.getElementById("paymentDate").value = todayStr();
  }

  document.querySelectorAll("#detailTabs .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#detailTabs .tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === "tab-" + btn.dataset.tab));
    });
  });

  function currentSelectedMonth() {
    return {
      year: parseInt(document.getElementById("entryYear").value, 10),
      month: parseInt(document.getElementById("entryMonth").value, 10)
    };
  }

  document.getElementById("entryMonth").addEventListener("change", () => {
    const { year, month } = currentSelectedMonth();
    renderEntryTable(activeCustomerId, year, month);
  });
  document.getElementById("entryYear").addEventListener("change", () => {
    const { year, month } = currentSelectedMonth();
    renderEntryTable(activeCustomerId, year, month);
  });

  /* ---------- Entry Table ---------- */
  function renderEntryTable(customerId, year, month) {
    const entries = getMonthEntries(customerId, year, month);
    const tbody = document.getElementById("entryTableBody");

    tbody.innerHTML = entries
      .map((e, idx) => {
        const dateObj = new Date(year, month - 1, e.date);
        const isWeekend = dateObj.getDay() === 0 || dateObj.getDay() === 6;
        const dayLabel = dateObj.toLocaleDateString("en-IN", { weekday: "short" });
        return `
        <tr class="${isWeekend ? "weekend-row" : ""}" data-row="${idx}">
          <td class="col-date" data-label="Date">${e.date} <span class="day-abbr">${dayLabel}</span></td>
          <td class="col-num" data-label="Litres"><input type="number" step="0.01" min="0" value="${e.litres}" data-field="litres" data-row="${idx}"></td>
          <td class="col-num" data-label="Rate ₹"><input type="number" step="0.01" min="0" value="${e.rate}" data-field="rate" data-row="${idx}"></td>
          <td class="col-num amount-cell" data-label="Amount ₹" data-amount-cell="${idx}">₹${fmtMoney(e.amount).replace("₹", "")}</td>
        </tr>`;
      })
      .join("");

    renderMonthSummary(customerId, year, month);
  }

  // Live edit handling: input -> recalc amount -> auto save (debounced)
  let saveDebounceTimer = null;
  document.getElementById("entryTableBody").addEventListener("input", (e) => {
    const input = e.target;
    if (!input.dataset.field) return;
    const row = parseInt(input.dataset.row, 10);
    const { year, month } = currentSelectedMonth();
    const entries = getMonthEntries(activeCustomerId, year, month);
    const entry = entries[row];
    if (!entry) return;

    const field = input.dataset.field;
    if (field === "litres") {
      entry.litres = parseFloat(input.value) || 0;
    } else if (field === "rate") {
      entry.rate = parseFloat(input.value) || 0;
    }
    entry.amount = round2((Number(entry.litres) || 0) * (Number(entry.rate) || 0));

    input.classList.add("dirty");

    // update amount cell live
    const amountCell = document.querySelector(`[data-amount-cell="${row}"]`);
    if (amountCell) amountCell.textContent = "₹" + fmtMoney(entry.amount).replace("₹", "");

    renderMonthSummary(activeCustomerId, year, month);

    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = setTimeout(() => {
      saveState();
      document.querySelectorAll(".entry-table input.dirty").forEach((el) => el.classList.remove("dirty"));
      renderDashboard();
      renderCustomerDetailHeaderOnly(activeCustomerId);
    }, 500);
  });

  function renderMonthSummary(customerId, year, month) {
    const totals = monthTotals(customerId, year, month);
    const paid = monthPaid(customerId, year, month);
    const overallBalance = customerBalance(customerId);
    document.getElementById("monthSummary").innerHTML = `
      <div class="stat"><span>Monthly Litres</span><strong class="num">${fmtLitres(totals.litres)}</strong></div>
      <div class="stat"><span>Monthly Amount</span><strong class="num">${fmtMoney(totals.amount)}</strong></div>
      <div class="stat paid"><span>Paid This Month</span><strong class="num">${fmtMoney(paid)}</strong></div>
      <div class="stat balance"><span>Overall Balance</span><strong class="num">${fmtMoney(overallBalance)}</strong></div>
    `;
  }

  // ---- Option 2: "Update Entire Month" ----
  // Overwrites every day (1 through the last day of the currently selected
  // month) to a single new litres value, recalculates each day's amount
  // against its existing rate, persists, and re-renders the table + summary
  // + dashboard. Scoped only to the month currently open in this screen —
  // it does not touch any other month or the customer's standing fixed
  // litres (that's what Option 3 / Change Customer Master Milk Litre is for).
  document.getElementById("updateEntireMonthBtn").addEventListener("click", () => {
    const input = document.getElementById("bulkUpdateLitres");
    const newLitres = parseFloat(input.value);
    if (!activeCustomerId) return;
    if (isNaN(newLitres) || newLitres < 0) {
      showToast("Enter a valid litres value first", "error");
      return;
    }
    const { year, month } = currentSelectedMonth();
    const entries = getMonthEntries(activeCustomerId, year, month);
    entries.forEach((e) => {
      e.litres = newLitres;
      e.amount = round2(newLitres * (Number(e.rate) || 0));
    });
    saveState();
    renderEntryTable(activeCustomerId, year, month);
    renderDashboard();
    renderCustomerDetailHeaderOnly(activeCustomerId);
    input.value = "";
    showToast(`${MONTH_NAMES[month - 1]} ${year} updated to ${fmtLitres(newLitres)}/day`, "success");
  });

  // Print Bill / Download PDF — generates the same exact-spec monthly bill as the
  // Customer Report, but for whichever customer + month/year is currently open here.
  // Bound once (these buttons are static HTML, not re-rendered per month change).
  function printBillForCurrentDetailView() {
    if (!activeCustomerId) return;
    const { year, month } = currentSelectedMonth();
    printMonthlyCustomerBill(activeCustomerId, year, month);
  }
  function downloadPdfForCurrentDetailView() {
    if (!activeCustomerId) return;
    const { year, month } = currentSelectedMonth();
    downloadMonthlyCustomerBillPdf(activeCustomerId, year, month);
  }
  document.getElementById("detailPrintBillBtn").addEventListener("click", printBillForCurrentDetailView);
  document.getElementById("detailDownloadPdfBtn").addEventListener("click", downloadPdfForCurrentDetailView);

  /* ---------- Payments (per-customer) ---------- */
  document.querySelectorAll("#paymentForm input").forEach((input) => {
    input.addEventListener("invalid", () => {
      const field = input.previousElementSibling ? input.previousElementSibling.textContent : "a field";
      showToast(`Please check the value entered for ${field}`, "error");
    });
  });
  document.getElementById("paymentForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const date = document.getElementById("paymentDate").value;
    const amount = parseFloat(document.getElementById("paymentAmount").value) || 0;
    const notes = document.getElementById("paymentNotes").value.trim();

    if (!date || amount <= 0) {
      showToast("Enter a valid date and amount", "error");
      return;
    }
    if (!state.payments[activeCustomerId]) state.payments[activeCustomerId] = [];
    state.payments[activeCustomerId].push({ id: uid("pay"), date, amount, notes });
    saveState();
    showToast("Payment recorded", "success");
    e.target.reset();
    document.getElementById("paymentDate").value = todayStr();

    renderPaymentHistory(activeCustomerId);
    const { year, month } = currentSelectedMonth();
    renderMonthSummary(activeCustomerId, year, month);
    renderCustomerDetailHeaderOnly(activeCustomerId);
    renderDashboard();
  });

  function renderCustomerDetailHeaderOnly(customerId) {
    const c = getCustomer(customerId);
    if (!c) return;
    const bal = customerBalance(c.id);
    const totalLitres = totalLitresAllTime(c.id);
    const totalAmount = totalDueAllTime(c.id);
    const totalPaid = totalPaidAllTime(c.id);
    const stats = document.querySelectorAll("#detailProfile .dp-stats .dp-stat .ds-value");
    // Order matches the markup in renderCustomerDetail: Litres/day, Rate,
    // Total Litres, Total Amount, Paid, Balance. Litres/day and Rate (indices
    // 0-1) never change from here — only editing the customer record changes
    // those, which re-renders the whole header via renderCustomerDetail, not
    // this lightweight partial-update path.
    if (stats[2]) stats[2].textContent = fmtLitres(totalLitres);
    if (stats[3]) stats[3].textContent = fmtMoney(totalAmount);
    if (stats[4]) stats[4].textContent = fmtMoney(totalPaid);
    if (stats[5]) stats[5].textContent = fmtMoney(bal);
  }

  function renderPaymentHistory(customerId) {
    const list = (state.payments[customerId] || []).slice().sort((a, b) => (a.date < b.date ? 1 : -1));
    const el = document.getElementById("paymentHistory");
    if (list.length === 0) {
      el.innerHTML = `<div class="empty-state" style="padding:24px 10px;"><div class="empty-illustration">💳</div><p>No payments recorded yet.</p></div>`;
      return;
    }
    el.innerHTML = list
      .map(
        (p) => `
        <div class="payment-row">
          <div>
            <div class="pr-date">${formatDateNice(p.date)}</div>
            ${p.notes ? `<div class="pr-notes">${escapeHtml(p.notes)}</div>` : ""}
          </div>
          <div class="pr-amount num">${fmtMoney(p.amount)}</div>
        </div>`
      )
      .join("");
  }

  function formatDateNice(isoDate) {
    if (!isoDate) return "";
    const d = new Date(isoDate + "T00:00:00");
    return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
  }

  /* =======================================================
     PAYMENTS SCREEN (global balance list)
     ======================================================= */
  function renderBalanceList(filterText) {
    let list = [...state.customers];
    if (filterText) {
      const f = filterText.trim().toLowerCase();
      list = list.filter((c) => c.name.toLowerCase().includes(f) || c.mobile.includes(f));
    }
    list.sort((a, b) => customerBalance(b.id) - customerBalance(a.id));

    const el = document.getElementById("balanceList");
    if (list.length === 0) {
      el.innerHTML = `<div class="empty-state"><div class="empty-illustration">💳</div><h3>No customers</h3><p>Add a customer first to manage payments.</p></div>`;
      return;
    }
    el.innerHTML = list
      .map((c) => {
        const bal = customerBalance(c.id);
        return `
        <div class="balance-row" data-open-detail="${c.id}">
          <div class="cc-avatar">${escapeHtml(initials(c.name))}</div>
          <div class="br-info">
            <div class="br-name">${escapeHtml(c.name)}</div>
            <div class="br-sub">${escapeHtml(c.mobile)}</div>
          </div>
          <div class="br-amount num ${bal > 0 ? "due" : "clear"}">${bal > 0 ? fmtMoney(bal) : "Settled"}</div>
        </div>`;
      })
      .join("");
  }

  document.getElementById("paymentsCustomerSearch").addEventListener("input", (e) => {
    renderBalanceList(e.target.value);
  });

  /* =======================================================
     REPORTS
     ======================================================= */
  document.querySelectorAll(".report-tile").forEach((tile) => {
    tile.addEventListener("click", () => openReport(tile.dataset.report));
  });

  function openReport(type) {
    const out = document.getElementById("reportOutput");
    if (state.customers.length === 0) {
      out.innerHTML = `<div class="empty-state"><div class="empty-illustration">📊</div><h3>No data yet</h3><p>Add customers and entries to generate reports.</p></div>`;
      return;
    }
    if (type === "monthly") renderMonthlyReport(out);
    if (type === "customer") renderCustomerReportSelector(out);
    if (type === "balance") renderBalanceReport(out);
  }

  function renderMonthlyReport(out) {
    const now = new Date();
    out.innerHTML = `
      <div class="report-select-row">
        <select id="repMonth">${MONTH_NAMES.map((m, i) => `<option value="${i + 1}" ${i + 1 === now.getMonth() + 1 ? "selected" : ""}>${m}</option>`).join("")}</select>
        <select id="repYear">${yearOptionsHtml(now.getFullYear())}</select>
      </div>
      <div id="repMonthlyOutput"></div>
    `;
    function draw() {
      const month = parseInt(document.getElementById("repMonth").value, 10);
      const year = parseInt(document.getElementById("repYear").value, 10);
      let totalLitres = 0,
        totalAmount = 0,
        totalPaid = 0;
      const rows = state.customers.map((c) => {
        const t = monthTotals(c.id, year, month);
        const paid = monthPaid(c.id, year, month);
        totalLitres += t.litres;
        totalAmount += t.amount;
        totalPaid += paid;
        return { name: c.name, litres: t.litres, amount: t.amount, paid };
      });
      document.getElementById("repMonthlyOutput").innerHTML = `
        <div class="report-card" id="monthlyReportCard">
          <h4>${MONTH_NAMES[month - 1]} ${year} — Collection Summary</h4>
          <table class="report-table">
            <thead><tr><th>Customer</th><th class="col-num">Litres</th><th class="col-num">Amount</th><th class="col-num">Paid</th></tr></thead>
            <tbody>
              ${rows.map((r) => `<tr><td>${escapeHtml(r.name)}</td><td class="col-num num">${fmtLitres(r.litres)}</td><td class="col-num num">${fmtMoney(r.amount)}</td><td class="col-num num">${fmtMoney(r.paid)}</td></tr>`).join("")}
            </tbody>
          </table>
          <div class="pa-totals" style="margin-top:12px;font-size:13px;">
            <strong>Total Litres:</strong> ${fmtLitres(round2(totalLitres))} &nbsp;|&nbsp;
            <strong>Total Amount:</strong> ${fmtMoney(round2(totalAmount))} &nbsp;|&nbsp;
            <strong>Total Paid:</strong> ${fmtMoney(round2(totalPaid))} &nbsp;|&nbsp;
            <strong>Balance:</strong> ${fmtMoney(round2(totalAmount - totalPaid))}
          </div>
          <div class="report-actions">
            <button class="btn btn-ghost" id="printMonthlyBtn">🖨️ Print</button>
            <button class="btn btn-primary" id="pdfMonthlyBtn">⬇️ Download PDF</button>
          </div>
        </div>
      `;
      document.getElementById("printMonthlyBtn").addEventListener("click", () => {
        printReport(
          `${MONTH_NAMES[month - 1]} ${year} — Collection Summary`,
          ["Customer", "Litres", "Amount", "Paid"],
          rows.map((r) => [r.name, fmtLitres(r.litres), fmtMoney(r.amount), fmtMoney(r.paid)]),
          [
            ["Total Litres", fmtLitres(round2(totalLitres))],
            ["Total Amount", fmtMoney(round2(totalAmount))],
            ["Total Paid", fmtMoney(round2(totalPaid))],
            ["Balance", fmtMoney(round2(totalAmount - totalPaid))]
          ]
        );
      });
      document.getElementById("pdfMonthlyBtn").addEventListener("click", () => {
        downloadGenericReportPdf(
          `${MONTH_NAMES[month - 1]} ${year} - Collection Summary`,
          ["Customer", "Litres", "Amount", "Paid"],
          rows.map((r) => [r.name, fmtLitres(r.litres), fmtMoney(r.amount), fmtMoney(r.paid)]),
          [
            ["Total Litres", fmtLitres(round2(totalLitres))],
            ["Total Amount", fmtMoney(round2(totalAmount))],
            ["Total Paid", fmtMoney(round2(totalPaid))],
            ["Balance", fmtMoney(round2(totalAmount - totalPaid))]
          ],
          `DairyLedger_Monthly_${MONTH_NAMES[month - 1]}_${year}`,
          ["left", "right", "right", "right"]
        );
      });
    }
    document.getElementById("repMonth").addEventListener("change", draw);
    document.getElementById("repYear").addEventListener("change", draw);
    draw();
  }

  function renderCustomerReportSelector(out) {
    out.innerHTML = `
      <div class="report-select-row">
        <select id="repCustomerSelect">${state.customers
          .slice()
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
          .join("")}</select>
      </div>
      <div class="report-select-row">
        <select id="repCustMonth">${MONTH_NAMES.map((m, i) => `<option value="${i + 1}" ${i + 1 === new Date().getMonth() + 1 ? "selected" : ""}>${m}</option>`).join("")}</select>
        <select id="repCustYear">${yearOptionsHtml(new Date().getFullYear())}</select>
      </div>
      <div id="repCustomerOutput"></div>
    `;
    function draw() {
      const id = document.getElementById("repCustomerSelect").value;
      const c = getCustomer(id);
      if (!c) return;
      const monthMap = state.entries[id] || {};
      const monthKeys = Object.keys(monthMap).sort();
      let totalLitres = 0,
        totalAmount = 0;
      const rows = monthKeys.map((key) => {
        const arr = monthMap[key];
        const litres = round2(arr.reduce((s, e) => s + (Number(e.litres) || 0), 0));
        const amount = round2(arr.reduce((s, e) => s + (Number(e.amount) || 0), 0));
        totalLitres += litres;
        totalAmount += amount;
        const [y, m] = key.split("-");
        return { label: `${MONTH_NAMES[parseInt(m, 10) - 1]} ${y}`, litres, amount };
      });
      const paid = totalPaidAllTime(id);
      const balance = customerBalance(id);

      document.getElementById("repCustomerOutput").innerHTML = `
        <div class="report-card" id="customerReportCard">
          <h4>${escapeHtml(c.name)} — Full Ledger</h4>
          <p style="font-size:12.5px;color:var(--ink-soft);margin-bottom:10px;">📞 ${escapeHtml(c.mobile)} &nbsp;•&nbsp; Fixed: ${fmtLitres(c.litres)}/day @ ${fmtMoney(c.rate)}</p>
          <table class="report-table">
            <thead><tr><th>Month</th><th class="col-num">Litres</th><th class="col-num">Amount</th></tr></thead>
            <tbody>
              ${rows.length ? rows.map((r) => `<tr><td>${r.label}</td><td class="col-num num">${fmtLitres(r.litres)}</td><td class="col-num num">${fmtMoney(r.amount)}</td></tr>`).join("") : `<tr><td colspan="3" style="text-align:center;color:var(--ink-faint);">No entries recorded</td></tr>`}
            </tbody>
          </table>
          <div class="pa-totals" style="margin-top:12px;font-size:13px;">
            <strong>Total Amount:</strong> ${fmtMoney(round2(totalAmount))} &nbsp;|&nbsp;
            <strong>Total Paid:</strong> ${fmtMoney(paid)} &nbsp;|&nbsp;
            <strong>Balance:</strong> ${fmtMoney(balance)}
          </div>
          <p style="margin-top:14px; font-size:12px; color:var(--ink-soft);">Print Bill / Download PDF generates the itemised bill for the month selected above (${MONTH_NAMES[parseInt(document.getElementById("repCustMonth").value, 10) - 1]} ${document.getElementById("repCustYear").value}).</p>
          <div class="report-actions">
            <button class="btn btn-ghost" id="printCustBtn">🖨️ Print Bill</button>
            <button class="btn btn-primary" id="pdfCustBtn">⬇️ Download PDF</button>
          </div>
        </div>
      `;
      document.getElementById("printCustBtn").addEventListener("click", () => {
        const month = parseInt(document.getElementById("repCustMonth").value, 10);
        const year = parseInt(document.getElementById("repCustYear").value, 10);
        printMonthlyCustomerBill(id, year, month);
      });
      document.getElementById("pdfCustBtn").addEventListener("click", () => {
        const month = parseInt(document.getElementById("repCustMonth").value, 10);
        const year = parseInt(document.getElementById("repCustYear").value, 10);
        downloadMonthlyCustomerBillPdf(id, year, month);
      });
    }
    document.getElementById("repCustomerSelect").addEventListener("change", draw);
    document.getElementById("repCustMonth").addEventListener("change", draw);
    document.getElementById("repCustYear").addEventListener("change", draw);
    if (state.customers.length) draw();
  }

  function renderBalanceReport(out) {
    let totalBalance = 0;
    const rows = state.customers
      .map((c) => {
        const bal = customerBalance(c.id);
        totalBalance += bal;
        return { name: c.name, mobile: c.mobile, bal };
      })
      .sort((a, b) => b.bal - a.bal);

    out.innerHTML = `
      <div class="report-card" id="balanceReportCard">
        <h4>Balance Report — All Customers</h4>
        <table class="report-table">
          <thead><tr><th>Customer</th><th>Mobile</th><th class="col-num">Balance</th></tr></thead>
          <tbody>
            ${rows.map((r) => `<tr><td>${escapeHtml(r.name)}</td><td>${escapeHtml(r.mobile)}</td><td class="col-num num">${fmtMoney(r.bal)}</td></tr>`).join("")}
          </tbody>
        </table>
        <div class="pa-totals" style="margin-top:12px;font-size:13px;">
          <strong>Total Outstanding Balance:</strong> ${fmtMoney(round2(totalBalance))}
        </div>
        <div class="report-actions">
          <button class="btn btn-ghost" id="printBalBtn">🖨️ Print</button>
          <button class="btn btn-primary" id="pdfBalBtn">⬇️ Download PDF</button>
        </div>
      </div>
    `;
    document.getElementById("printBalBtn").addEventListener("click", () =>
      printReport(
        "Balance Report — All Customers",
        ["Customer", "Mobile", "Balance"],
        rows.map((r) => [r.name, r.mobile, fmtMoney(r.bal)]),
        [["Total Outstanding Balance", fmtMoney(round2(totalBalance))]]
      )
    );
    document.getElementById("pdfBalBtn").addEventListener("click", () =>
      downloadGenericReportPdf(
        "Balance Report - All Customers",
        ["Customer", "Mobile", "Balance"],
        rows.map((r) => [r.name, r.mobile, fmtMoney(r.bal)]),
        [["Total Outstanding Balance", fmtMoney(round2(totalBalance))]],
        "DairyLedger_BalanceReport",
        ["left", "left", "right"]
      )
    );
  }

  function yearOptionsHtml(selectedYear) {
    const years = [];
    for (let y = selectedYear - 3; y <= selectedYear + 1; y++) years.push(y);
    return years.map((y) => `<option value="${y}" ${y === selectedYear ? "selected" : ""}>${y}</option>`).join("");
  }

  /* =======================================================
     PRINT / PDF (uses browser print dialog — "Save as PDF")
     ======================================================= */
  function printReport(title, headers, rows, totalsPairs, subtitle) {
    const printArea = document.getElementById("printArea");
    printArea.innerHTML = `
      <h2>DairyLedger</h2>
      <h3 style="margin:0 0 4px;color:#1B2B22;">${escapeHtml(title)}</h3>
      ${subtitle ? `<p style="margin:0 0 8px;color:#555;font-size:12px;">${escapeHtml(subtitle)}</p>` : ""}
      <p style="font-size:11px;color:#777;margin-bottom:6px;">Generated on ${new Date().toLocaleString("en-IN")}</p>
      <table>
        <thead><tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead>
        <tbody>${rows.map((r) => `<tr>${r.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`).join("")}</tbody>
      </table>
      <div class="pa-totals">
        ${totalsPairs.map(([label, val]) => `<div><strong>${escapeHtml(label)}:</strong> ${escapeHtml(val)}</div>`).join("")}
      </div>
    `;
    window.print();
  }

  // Generic, multi-page table PDF export (Monthly Report / Balance Report),
  // sharing the same dependency-free PDF writer as the customer bill. Unlike
  // the bill (fixed 5 columns, max 31 rows, guaranteed one page), these
  // reports can have an arbitrary number of customers, so this version
  // actually paginates onto additional A4 pages rather than truncating.
  function downloadGenericReportPdf(title, headers, rows, totalsPairs, filenameBase, colAligns) {
    const PAGE_W = 595;
    const PAGE_H = 842;
    const marginX = 40;
    const contentW = PAGE_W - marginX * 2;
    const rowH = 16;
    const colCount = headers.length;
    // Column alignment is explicit (not inferred from position), since a
    // middle column can be text (e.g. "Mobile") rather than numeric — using
    // position alone previously right-aligned and clipped phone numbers.
    // Defaults to "left" for col 0, "right" for the rest if not specified.
    const aligns = colAligns || headers.map((_, i) => (i === 0 ? "left" : "right"));
    // first column (label) gets extra width, the rest share the remainder evenly
    const firstColW = contentW * 0.4;
    const otherColW = (contentW - firstColW) / (colCount - 1 || 1);
    const colWidths = headers.map((_, i) => (i === 0 ? firstColW : otherColW));
    const colX = [marginX];
    for (let i = 0; i < colWidths.length; i++) colX.push(colX[i] + colWidths[i]);

    const doc = createPdfDoc(); // note: PAGE_W/H match; we only need one doc's worth of ops since this writer is single-page by design
    // Since our minimal writer supports one content stream per build(), we
    // generate one PDF per page and merge isn't worth the complexity here —
    // instead we lay everything out on a single tall logical page only if it
    // fits, and otherwise fall back to the browser print dialog for very long
    // reports (more customers than fit on one A4 page).
    const maxRowsPerPage = Math.floor((PAGE_H - 220) / rowH);

    if (rows.length > maxRowsPerPage) {
      // Too long for our simple single-page writer — use the browser's native
      // print-to-PDF instead, which natively paginates across multiple pages.
      showToast("Large report — opening print dialog for multi-page PDF", "success");
      printReport(title, headers, rows, totalsPairs);
      return;
    }

    let y = 44;
    doc.text(PAGE_W / 2, y, "DairyLedger", { size: 13, bold: true, align: "center" });
    y += 16;
    doc.text(PAGE_W / 2, y, sanitizeForPdf(title), { size: 10, align: "center" });
    y += 14;
    doc.text(marginX, y, "Generated: " + new Date().toLocaleDateString("en-IN"), { size: 7.5 });
    y += 12;
    doc.line(marginX, y, PAGE_W - marginX, y, 1);
    y += 14;

    const tableTop = y - 11;
    doc.rect(marginX, tableTop, contentW, rowH, 0.88);
    headers.forEach((h, i) => {
      const align = aligns[i];
      const padX = align === "right" ? colWidths[i] - 6 : 4;
      const safeHeader = doc.truncateToWidth(sanitizeForPdf(h), colWidths[i] - 10, 8.3, true);
      doc.text(colX[i] + padX, y, safeHeader, { size: 8.3, bold: true, align });
    });
    y += rowH;

    rows.forEach((r) => {
      r.forEach((cell, i) => {
        const align = aligns[i];
        const padX = align === "right" ? colWidths[i] - 6 : 4;
        const safeCell = doc.truncateToWidth(sanitizeForPdf(cell), colWidths[i] - 10, 8.1, false);
        doc.text(colX[i] + padX, y, safeCell, { size: 8.1, align });
      });
      y += rowH;
    });
    const tableBottom = y - 11;
    doc.rect(marginX, tableTop, contentW, tableBottom - tableTop);
    doc.line(marginX, tableTop + rowH, marginX + contentW, tableTop + rowH, 0.7);
    for (let i = 1; i < colX.length - 1; i++) doc.line(colX[i], tableTop, colX[i], tableBottom, 0.4);

    y += 14;
    totalsPairs.forEach(([label, val]) => {
      doc.text(marginX, y, sanitizeForPdf(label) + ":", { size: 8.6, bold: true });
      doc.text(marginX + 130, y, sanitizeForPdf(val), { size: 8.6 });
      y += 13;
    });

    const pdfString = doc.build();
    downloadPdfBlob(pdfString, `${filenameBase}_${new Date().toISOString().slice(0, 10)}.pdf`);
    showToast("PDF downloaded", "success");
  }

  /* -------------------------------------------------------
     MONTHLY CUSTOMER BILL — exact-spec printable bill.
     One row per date (1..N for the chosen month), header with
     customer/month/year/rate, summary block, and a signature
     footer. Triggered by both "Print Bill" and "Download PDF"
     (the system print dialog's "Save as PDF" produces the PDF —
     no external library needed, and it matches what gets printed).
     ------------------------------------------------------- */
  function printMonthlyCustomerBill(customerId, year, month) {
    const c = getCustomer(customerId);
    if (!c) {
      showToast("Customer not found", "error");
      return;
    }
    const entries = peekMonthEntries(customerId, year, month);
    const totals = monthTotals(customerId, year, month);
    const paid = monthPaid(customerId, year, month);
    const balance = round2(totals.amount - paid);

    const rowsHtml = entries
      .map((e) => {
        const dateLabel = String(e.date).padStart(2, "0");
        return `
        <tr>
          <td>${dateLabel}</td>
          <td>${fmtNum(e.litres)}</td>
          <td>${fmtNum(e.rate)}</td>
          <td>${fmtNum(e.amount)}</td>
        </tr>`;
      })
      .join("");

    const printArea = document.getElementById("printArea");
    printArea.innerHTML = `
      <div class="bill">
        <div class="bill-org-header">
          <h1>Milk Collection Management System</h1>
          <div class="bill-tagline">Monthly Milk Bill</div>
        </div>

        <table class="bill-meta">
          <tr>
            <td class="bill-meta-label">Customer Name:</td>
            <td class="bill-meta-value">${escapeHtml(c.name)}</td>
            <td class="bill-meta-label">Month:</td>
            <td class="bill-meta-value">${escapeHtml(MONTH_NAMES[month - 1])}</td>
          </tr>
          <tr>
            <td class="bill-meta-label">Mobile Number:</td>
            <td class="bill-meta-value">${escapeHtml(c.mobile)}</td>
            <td class="bill-meta-label">Year:</td>
            <td class="bill-meta-value">${escapeHtml(String(year))}</td>
          </tr>
          <tr>
            <td class="bill-meta-label">Address:</td>
            <td class="bill-meta-value">${escapeHtml(c.address || "—")}</td>
            <td class="bill-meta-label">Milk Rate:</td>
            <td class="bill-meta-value">₹${fmtNum(c.rate)} / Litre</td>
          </tr>
        </table>

        <table class="bill-table">
          <thead>
            <tr>
              <th>Date</th>
              <th>Litres</th>
              <th>Rate</th>
              <th>Amount</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
            <tr class="bill-total-row">
              <td>Total</td>
              <td>${fmtNum(totals.litres)}</td>
              <td>—</td>
              <td>${fmtNum(totals.amount)}</td>
            </tr>
          </tbody>
        </table>

        <table class="bill-summary">
          <tr>
            <td class="bill-summary-label">Total Litres</td>
            <td class="bill-summary-value">${fmtNum(totals.litres)} L</td>
          </tr>
          <tr>
            <td class="bill-summary-label">Total Amount</td>
            <td class="bill-summary-value">₹${fmtNum(totals.amount)}</td>
          </tr>
          <tr>
            <td class="bill-summary-label">Paid Amount</td>
            <td class="bill-summary-value">₹${fmtNum(paid)}</td>
          </tr>
          <tr class="bill-balance-row">
            <td class="bill-summary-label">Balance Amount</td>
            <td class="bill-summary-value">₹${fmtNum(balance)}</td>
          </tr>
        </table>

        <div class="bill-footer">
          <div class="bill-generated">Generated Date: ${new Date().toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })}</div>
          <div class="bill-signatures">
            <div class="bill-sign-block">
              <div class="bill-sign-line"></div>
              <div class="bill-sign-label">Customer Signature</div>
            </div>
            <div class="bill-sign-block">
              <div class="bill-sign-line"></div>
              <div class="bill-sign-label">Authorized Signature</div>
            </div>
          </div>
        </div>
      </div>
    `;
    window.print();
  }

  // Plain number formatter for bill cells (no ₹ symbol baked in, 2dp trimmed to whole where exact)
  function fmtNum(n) {
    n = round2(n);
    return n % 1 === 0 ? String(n) : n.toFixed(2);
  }

  /* =======================================================
     MINIMAL PDF WRITER (no library, no CDN, fully offline)
     -------------------------------------------------------
     Hand-rolled, dependency-free generator that writes a valid
     single-page A4 PDF directly as a string, using only core
     PDF primitives: a Helvetica text stream + simple line/rect
     drawing. This is enough for a structured bill layout
     without pulling in jsPDF or any other library — which
     matters here because this app must keep working with zero
     network access (it's an offline-first PWA).
     ======================================================= */
  function createPdfDoc() {
    // A4 in PDF points: 595.28 x 841.89. We use 595 x 842 for simplicity.
    const PAGE_W = 595;
    const PAGE_H = 842;
    const ops = []; // content-stream operators, built up as we "draw"

    function esc(str) {
      // Escape PDF string literal special characters: \ ( )
      return String(str).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    }

    // y is measured from the TOP of the page (like CSS/HTML), but PDF
    // coordinates measure from the BOTTOM-left — we flip here so every
    // caller below can just think in normal top-down screen coordinates.
    function flip(y) {
      return PAGE_H - y;
    }

    function text(x, y, str, opts) {
      opts = opts || {};
      const size = opts.size || 9;
      const isBold = !!opts.bold;
      const bold = isBold ? "F2" : "F1";
      const align = opts.align || "left";
      let drawX = x;
      if (align === "right" || align === "center") {
        // Rough average glyph width for Helvetica; bold runs noticeably wider,
        // so without this adjustment right-aligned bold text (e.g. table
        // headers, totals) can overshoot its column and clip at the edge.
        const charW = size * (isBold ? 0.62 : 0.5);
        const strW = String(str).length * charW;
        drawX = align === "right" ? x - strW : x - strW / 2;
      }
      ops.push(`BT /${bold} ${size} Tf ${drawX.toFixed(2)} ${flip(y).toFixed(2)} Td (${esc(str)}) Tj ET`);
    }

    // Estimated rendered width of a string at a given size/weight, using the
    // same rough average-glyph-width approximation as the alignment logic
    // above (Helvetica has no fixed character width, so this errs slightly
    // generous on purpose — better to truncate one character early than to
    // let a long value collide with whatever is drawn after it).
    function estimateWidth(str, size, isBold) {
      const charW = size * (isBold ? 0.62 : 0.52);
      return String(str).length * charW;
    }

    // Truncates str with a trailing "…" so it fits within maxWidth points at
    // the given size/weight. Used anywhere a value of unknown/variable length
    // (customer name, address, session name) is drawn into a fixed-width slot
    // next to other content — without this, a long value just overflows
    // left-to-right indefinitely and visually collides with neighboring text.
    function truncateToWidth(str, maxWidth, size, isBold) {
      str = String(str);
      if (estimateWidth(str, size, isBold) <= maxWidth) return str;
      let truncated = str;
      while (truncated.length > 1 && estimateWidth(truncated + "\u2026", size, isBold) > maxWidth) {
        truncated = truncated.slice(0, -1);
      }
      return truncated + "\u2026";
    }

    function line(x1, y1, x2, y2, widthPt) {
      ops.push(`${(widthPt || 0.6).toFixed(2)} w`);
      ops.push(`${x1.toFixed(2)} ${flip(y1).toFixed(2)} m ${x2.toFixed(2)} ${flip(y2).toFixed(2)} l S`);
    }

    function rect(x, y, w, h, fillGray) {
      if (fillGray !== undefined) {
        ops.push(`${fillGray.toFixed(2)} g`);
        ops.push(`${x.toFixed(2)} ${flip(y + h).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
        ops.push(`0 g`); // reset fill to black for subsequent text
      } else {
        ops.push(`${x.toFixed(2)} ${flip(y + h).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re S`);
      }
    }

    function build() {
      const content = ops.join("\n");
      const objects = [];
      // 1: Catalog, 2: Pages, 3: Page, 4: Contents stream, 5: Font Helvetica, 6: Font Helvetica-Bold
      objects.push("<< /Type /Catalog /Pages 2 0 R >>");
      objects.push("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R >>`
      );
      const streamBytes = content.length;
      objects.push(`<< /Length ${streamBytes} >>\nstream\n${content}\nendstream`);
      objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
      objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");

      let pdf = "%PDF-1.4\n";
      const offsets = [0];
      objects.forEach((obj, i) => {
        offsets.push(pdf.length);
        pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
      });
      const xrefStart = pdf.length;
      pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
      for (let i = 1; i <= objects.length; i++) {
        pdf += String(offsets[i]).padStart(10, "0") + " 00000 n \n";
      }
      pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
      return pdf;
    }

    return { text, line, rect, build, truncateToWidth, PAGE_W, PAGE_H };
  }

  function downloadPdfBlob(pdfString, filename) {
    // PDF is binary-safe text here (Latin-1 range only, since we only ever
    // write ASCII/₹-free strings into it — see sanitizeForPdf below) so we
    // can build the Blob directly from the string bytes.
    const bytes = new Uint8Array(pdfString.length);
    for (let i = 0; i < pdfString.length; i++) bytes[i] = pdfString.charCodeAt(i) & 0xff;
    const blob = new Blob([bytes], { type: "application/pdf" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  // The built-in Helvetica font only supports Latin-1 (no ₹ glyph), so PDF
  // text uses "Rs." instead of ₹ — the on-screen/print bill keeps the real
  // ₹ symbol, this substitution is only for the hand-written PDF path.
  // Accented Latin letters (common in real names/addresses, e.g. "Müller",
  // "Café") are transliterated to their plain-ASCII base letter rather than
  // silently deleted, so a name doesn't get mangled into something else.
  const PDF_TRANSLITERATE_MAP = {
    "À": "A", "Á": "A", "Â": "A", "Ã": "A", "Ä": "A", "Å": "A",
    "à": "a", "á": "a", "â": "a", "ã": "a", "ä": "a", "å": "a",
    "Ç": "C", "ç": "c",
    "È": "E", "É": "E", "Ê": "E", "Ë": "E",
    "è": "e", "é": "e", "ê": "e", "ë": "e",
    "Ì": "I", "Í": "I", "Î": "I", "Ï": "I",
    "ì": "i", "í": "i", "î": "i", "ï": "i",
    "Ñ": "N", "ñ": "n",
    "Ò": "O", "Ó": "O", "Ô": "O", "Õ": "O", "Ö": "O",
    "ò": "o", "ó": "o", "ô": "o", "õ": "o", "ö": "o",
    "Ù": "U", "Ú": "U", "Û": "U", "Ü": "U",
    "ù": "u", "ú": "u", "û": "u", "ü": "u",
    "Ý": "Y", "ý": "y", "ÿ": "y",
    "ß": "ss"
  };
  function sanitizeForPdf(str) {
    const transliterated = String(str).replace(/[À-ÿ]/g, (ch) => PDF_TRANSLITERATE_MAP[ch] || ch);
    return transliterated.replace(/₹/g, "Rs.").replace(/[^\x20-\x7E]/g, "");
  }

  function downloadMonthlyCustomerBillPdf(customerId, year, month) {
    const c = getCustomer(customerId);
    if (!c) {
      showToast("Customer not found", "error");
      return;
    }
    const entries = peekMonthEntries(customerId, year, month);
    const totals = monthTotals(customerId, year, month);
    const paid = monthPaid(customerId, year, month);
    const balance = round2(totals.amount - paid);

    const doc = createPdfDoc();
    const marginX = 40;
    const pageW = doc.PAGE_W;
    const contentW = pageW - marginX * 2;
    let y = 44;

    // ---- Header ----
    doc.text(pageW / 2, y, "Milk Collection Management System", { size: 15, bold: true, align: "center" });
    y += 16;
    doc.text(pageW / 2, y, "Monthly Milk Bill", { size: 9, align: "center" });
    y += 8;
    doc.line(marginX, y, pageW - marginX, y, 1.2);
    y += 18;

    // ---- Meta info (two columns) ----
    const col1X = marginX;
    const col1ValueX = col1X + 95;
    const col2X = marginX + contentW / 2 + 10;
    // Available width for the left column's value text before it would run
    // into the second column's label (e.g. a long address colliding with
    // "Milk Rate:") — leave an 8pt gap as breathing room between columns.
    const col1ValueMaxWidth = col2X - col1ValueX - 8;
    const metaRows = [
      ["Customer Name:", sanitizeForPdf(c.name), "Month:", MONTH_NAMES[month - 1]],
      ["Mobile Number:", sanitizeForPdf(c.mobile), "Year:", String(year)],
      ["Address:", sanitizeForPdf(c.address || "-"), "Milk Rate:", "Rs." + fmtNum(c.rate) + " / Litre"]
    ];
    metaRows.forEach((row) => {
      doc.text(col1X, y, row[0], { size: 9, bold: true });
      doc.text(col1ValueX, y, doc.truncateToWidth(row[1], col1ValueMaxWidth, 9, false), { size: 9 });
      doc.text(col2X, y, row[2], { size: 9, bold: true });
      doc.text(col2X + 60, y, row[3], { size: 9 });
      y += 14;
    });
    y += 6;

    // ---- Table ----
    // Four columns only: Date, Litres, Rate, Amount. Date gets a modest fixed
    // width; the other three share the remainder evenly since none of them
    // needs to be wider than the others now that there's no free-text
    // Session column competing for space.
    const numColW = (contentW - 60) / 3;
    const colWidths = [60, numColW, numColW, numColW];
    const colX = [marginX];
    for (let i = 0; i < colWidths.length; i++) colX.push(colX[i] + colWidths[i]);
    const headers = ["Date", "Litres", "Rate", "Amount"];
    const rowH = 13.6;

    function tableRow(cells, opts) {
      opts = opts || {};
      if (opts.headerBg) doc.rect(marginX, y - 9.6, contentW, rowH, 0.88);
      cells.forEach((cellText, i) => {
        const align = i === 0 ? "left" : "right";
        const padX = align === "right" ? colWidths[i] - 4 : 4;
        const maxTextWidth = colWidths[i] - 8; // leave 4pt padding on each side
        const safeText = doc.truncateToWidth(String(cellText), maxTextWidth, 8.3, !!opts.bold);
        doc.text(colX[i] + padX, y, safeText, { size: 8.3, bold: !!opts.bold, align });
      });
      y += rowH;
    }

    const tableTop = y - 9.6;
    tableRow(headers, { headerBg: true, bold: true });
    entries.forEach((e) => {
      // Auto page-break safety net: if a customer's table would somehow run
      // past the page (shouldn't happen for any real month length, max 31
      // rows fits comfortably), stop drawing further rows rather than corrupt
      // the layout — the on-screen Print Bill path remains the reference for
      // edge cases since browser print natively paginates.
      if (y > doc.PAGE_H - 170) return;
      tableRow([String(e.date).padStart(2, "0"), fmtNum(e.litres), fmtNum(e.rate), fmtNum(e.amount)], {});
    });
    tableRow(["Total", fmtNum(totals.litres), "-", fmtNum(totals.amount)], { bold: true });
    const tableBottom = y - 9.6;

    // table borders + column separators
    doc.rect(marginX, tableTop, contentW, tableBottom - tableTop);
    doc.line(marginX, tableTop + rowH, marginX + contentW, tableTop + rowH, 0.8); // under header
    doc.line(marginX, tableBottom - rowH, marginX + contentW, tableBottom - rowH, 0.8); // above total
    for (let i = 1; i < colX.length - 1; i++) {
      doc.line(colX[i], tableTop, colX[i], tableBottom, 0.5);
    }
    y += 16;

    // ---- Summary box (right-aligned, like the on-screen bill) ----
    const sumW = 230;
    const sumX = pageW - marginX - sumW;
    const sumRows = [
      ["Total Litres", fmtNum(totals.litres) + " L"],
      ["Total Amount", "Rs." + fmtNum(totals.amount)],
      ["Paid Amount", "Rs." + fmtNum(paid)],
      ["Balance Amount", "Rs." + fmtNum(balance)]
    ];
    const sumTop = y - 9.6;
    sumRows.forEach((row, i) => {
      doc.text(sumX + 6, y, row[0], { size: 8.6, bold: i === 3 });
      doc.text(sumX + sumW - 6, y, row[1], { size: 8.6, bold: true, align: "right" });
      y += rowH;
    });
    const sumBottom = y - 9.6;
    doc.rect(sumX, sumTop, sumW, sumBottom - sumTop);
    for (let i = 1; i < sumRows.length; i++) {
      doc.line(sumX, sumTop + rowH * i, sumX + sumW, sumTop + rowH * i, 0.4);
    }
    doc.line(sumX + sumW / 2, sumTop, sumX + sumW / 2, sumBottom, 0.4);
    y += 26;

    // ---- Footer ----
    const genDate = new Date().toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
    doc.text(marginX, y, "Generated Date: " + genDate, { size: 7.6 });
    y += 36;
    doc.line(marginX, y, marginX + 200, y, 0.7);
    doc.line(pageW - marginX - 200, y, pageW - marginX, y, 0.7);
    y += 11;
    doc.text(marginX + 100, y, "Customer Signature", { size: 8, align: "center" });
    doc.text(pageW - marginX - 100, y, "Authorized Signature", { size: 8, align: "center" });

    const pdfString = doc.build();
    const safeName = sanitizeForPdf(c.name).replace(/[^a-zA-Z0-9]+/g, "_") || "customer";
    const filename = `DairyLedger_${safeName}_${MONTH_NAMES[month - 1]}_${year}.pdf`;
    downloadPdfBlob(pdfString, filename);
    showToast("PDF downloaded", "success");
  }

  /* =======================================================
     SETTINGS — BACKUP / RESTORE / CLEAR
     ======================================================= */
  document.getElementById("backupBtn").addEventListener("click", () => {
    const dataStr = JSON.stringify(state, null, 2);
    const blob = new Blob([dataStr], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const stamp = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `dairyledger_backup_${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast("Backup downloaded", "success");
  });

  document.getElementById("restoreInput").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const parsed = JSON.parse(reader.result);
        if (!parsed || !Array.isArray(parsed.customers)) {
          throw new Error("Invalid backup file format");
        }
        const ok = await confirmAction(
          "Restore data?",
          "This will replace all current data with the contents of the backup file. This cannot be undone.",
          "Restore"
        );
        if (ok) {
          state.customers = parsed.customers || [];
          state.entries = parsed.entries || {};
          state.payments = parsed.payments || {};
          saveState();
          showToast("Data restored successfully", "success");
          renderDashboard();
        }
      } catch (err) {
        showToast("Invalid backup file", "error");
      }
      e.target.value = "";
    };
    reader.readAsText(file);
  });

  document.getElementById("clearDataBtn").addEventListener("click", async () => {
    const ok = await confirmAction(
      "Clear all data?",
      "This will permanently delete every customer, entry, and payment record from this device. This cannot be undone.",
      "Clear everything"
    );
    if (ok) {
      state = { customers: [], entries: {}, payments: {} };
      saveState();
      showToast("All data cleared", "success");
      navigateTo("dashboard");
      renderDashboard();
    }
  });

  /* =======================================================
     THEME (Light / Dark / System)
     ======================================================= */
  const THEME_KEY = "dairyledger_theme";

  function applyTheme(pref) {
    // pref is "light", "dark", or "system"
    if (pref === "system") {
      document.documentElement.removeAttribute("data-theme");
    } else {
      document.documentElement.setAttribute("data-theme", pref);
    }
    document.querySelectorAll(".theme-opt").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.theme === pref);
    });
    // keep the browser UI (status bar / address bar) color in sync
    const isDark = pref === "dark" || (pref === "system" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    const metaTags = document.querySelectorAll('meta[name="theme-color"]');
    metaTags.forEach((m) => {
      m.setAttribute("content", isDark ? "#0F3D24" : "#2E7D4F");
    });
  }

  function loadTheme() {
    let pref = "system";
    try {
      pref = localStorage.getItem(THEME_KEY) || "system";
    } catch (e) {
      /* localStorage unavailable; default to system */
    }
    applyTheme(pref);
  }

  function setTheme(pref) {
    try {
      localStorage.setItem(THEME_KEY, pref);
    } catch (e) {
      showToast("Could not save theme preference", "error");
    }
    applyTheme(pref);
  }

  document.querySelectorAll(".theme-opt").forEach((btn) => {
    btn.addEventListener("click", () => setTheme(btn.dataset.theme));
  });

  // If the user has chosen "System", keep theme-color meta in sync when OS theme flips live
  if (window.matchMedia) {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      let pref = "system";
      try {
        pref = localStorage.getItem(THEME_KEY) || "system";
      } catch (e) {}
      if (pref === "system") applyTheme("system");
    });
  }

  /* =======================================================
     PWA — INSTALL PROMPT (Add to Home Screen)
     ======================================================= */
  let deferredInstallPrompt = null;
  const installCard = document.getElementById("installCard");
  const installBtn = document.getElementById("installAppBtn");

  window.addEventListener("beforeinstallprompt", (e) => {
    // Chrome/Edge/Android fire this when the app is installable but not yet installed.
    e.preventDefault();
    deferredInstallPrompt = e;
    if (installCard) installCard.hidden = false;
  });

  if (installBtn) {
    installBtn.addEventListener("click", async () => {
      if (!deferredInstallPrompt) {
        showToast("App is already installed or not installable here", "error");
        return;
      }
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      if (choice && choice.outcome === "accepted") {
        showToast("DairyLedger installed", "success");
      }
      deferredInstallPrompt = null;
      installCard.hidden = true;
    });
  }

  window.addEventListener("appinstalled", () => {
    if (installCard) installCard.hidden = true;
    deferredInstallPrompt = null;
  });

  // iOS Safari has no beforeinstallprompt event; show a one-time manual instruction instead.
  function isIosSafari() {
    const ua = window.navigator.userAgent;
    const isIos = /iPad|iPhone|iPod/.test(ua) && !window.MSStream;
    const isInStandaloneMode = window.navigator.standalone === true;
    return isIos && !isInStandaloneMode;
  }
  if (isIosSafari() && installCard) {
    installCard.hidden = false;
    if (installBtn) {
      installBtn.querySelector("small").textContent = "Tap the Share icon, then \"Add to Home Screen\"";
      installBtn.addEventListener("click", () => {
        showToast("Tap Share ⬆️ then \"Add to Home Screen\"", "success");
      });
    }
  }

  /* =======================================================
     INIT
     ======================================================= */
  function init() {
    loadTheme();
    loadState();
    navHistory = ["dashboard"];
    showScreen("dashboard");
    renderDashboard();

    // Support PWA shortcuts (manifest "shortcuts" deep-link via ?action=)
    const params = new URLSearchParams(window.location.search);
    const action = params.get("action");
    if (action === "add-customer") {
      openCustomerForm(null);
    } else if (action === "dashboard") {
      navigateTo("dashboard");
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
