/**
 * NutriCloud — Core UI Controller
 * Handles Light/Dark theme persistence, smooth 4-tab routing,
 * interactive Bento pill chart, hydration/BMI/meal state, and UI preview flows.
 * Ready for drop-in wiring to firebase-config.js and api-client.js.
 */

const TAB_META = {
  "tab-dashboard": {
    title: "Daily Health Overview",
    subtitle: "Synced via Cloud Firestore · Real-time metrics",
  },
  "tab-label": {
    title: "Food Label & Allergen Scanner",
    subtitle: "Powered by Google Cloud Vision OCR on Cloud Run",
  },
  "tab-plate": {
    title: "Meal Photo Macro Analyzer",
    subtitle: "Powered by Gemini Vision JSON Mode on Cloud Run",
  },
  "tab-voice": {
    title: "Voice Meal & Calorie Logger",
    subtitle: "Powered by Cloud Speech-to-Text + Gemini · 15s cap",
  },
};

const WEEKLY_DATA = {
  dec: [
    { day: "12", kcal: 1420, waterL: 1.8 },
    { day: "13", kcal: 1780, waterL: 2.1 },
    { day: "14", kcal: 1610, waterL: 1.9 },
    { day: "15", kcal: 1940, waterL: 2.2 },
    { day: "16", kcal: 1840, waterL: 2.0 },
    { day: "17", kcal: 1520, waterL: 1.7 },
    { day: "18", kcal: 1890, waterL: 2.3 },
    { day: "19", kcal: 1670, waterL: 1.8 },
    { day: "20", kcal: 1960, waterL: 2.4 },
  ],
  nov: [
    { day: "12", kcal: 1580, waterL: 1.6 },
    { day: "13", kcal: 1690, waterL: 1.9 },
    { day: "14", kcal: 1490, waterL: 1.7 },
    { day: "15", kcal: 2020, waterL: 2.1 },
    { day: "16", kcal: 2150, waterL: 2.4 },
    { day: "17", kcal: 1710, waterL: 2.0 },
    { day: "18", kcal: 1810, waterL: 1.9 },
    { day: "19", kcal: 1620, waterL: 1.8 },
    { day: "20", kcal: 1740, waterL: 2.1 },
  ],
};

// Local Reactive State (replaced by Firestore onSnapshot in dashboard.js)
const state = {
  displayName: localStorage.getItem("nutricloud-name") || "Guest Member",
  goalPreset: "maintain",
  allergens: new Set(["Palm Oil", "Added Sugar", "Peanuts"]),  
  activeMonth: "dec",
  selectedBarIdx: 4,
  waterMl: 1500,
  waterGoalMl: 2500,
  calGoal: 2200,
  weightKg: 68,
  heightCm: 173,
  meals: [
    { id: 1, name: "Oats, Banana & Whey Bowl", kcal: 420, protein: 30, carbs: 56, fat: 8, source: "manual", time: "08:30 AM" },
    { id: 2, name: "Dal Tadka, Rice & Salad", kcal: 680, protein: 24, carbs: 96, fat: 18, source: "photo", time: "01:15 PM" },
    { id: 3, name: "Grilled Paneer Wrap", kcal: 740, protein: 32, carbs: 58, fat: 28, source: "voice", time: "07:40 PM" },
  ],
  pendingPlateMeal: null,
  pendingVoiceItems: [],
  recording: false,
  recordSecondsLeft: 15,
  recordInterval: null,
};

const RING_CIRCUMFERENCE = 2 * Math.PI * 32; // ~201.06

/* ==========================================================================
   Toast Utility
   ========================================================================== */
export function showToast(message, icon = "bi-check-circle-fill") {
  const stack = document.getElementById("toastStack");
  const el = document.createElement("div");
  el.className = "nutri-toast";
  el.innerHTML = `<i class="bi ${icon}" style="color: var(--bar-active-top);"></i><span>${message}</span>`;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(-10px)";
    el.style.transition = "all 0.25s ease";
    setTimeout(() => el.remove(), 260);
  }, 2600);
}

/* ==========================================================================
   Theme Switcher (Light / Dark)
   ========================================================================== */
function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("nutricloud-theme", theme);
  const iconClass = theme === "dark" ? "bi-sun-fill" : "bi-moon-stars-fill";
  ["themeToggleDesktop", "themeToggleMobile"].forEach((id) => {
    const btn = document.getElementById(id);
    if (btn) btn.innerHTML = `<i class="bi ${iconClass}"></i>`;
  });
  document.querySelectorAll(".theme-seg-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.themeChoice === theme);
  });
}


function initTheme() {
  const saved = localStorage.getItem("nutricloud-theme");
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  applyTheme(saved || (prefersDark ? "dark" : "light"));

  ["themeToggleDesktop", "themeToggleMobile"].forEach((id) => {
    document.getElementById(id)?.addEventListener("click", () => {
      const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      applyTheme(next);
    });
  });
}

/* ==========================================================================
   Smooth 4-Tab Navigation
   ========================================================================== */
function switchTab(targetId) {
  document.querySelectorAll(".tab-pane-animated").forEach((pane) => {
    pane.classList.toggle("active", pane.id === targetId);
  });
  document.querySelectorAll("[data-tab-target]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tabTarget === targetId);
  });

  const meta = TAB_META[targetId];
  if (meta) {
    document.getElementById("pageTitle").textContent = meta.title;
    document.getElementById("pageSubtitle").textContent = meta.subtitle;
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function initTabs() {
  document.querySelectorAll("[data-tab-target]").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tabTarget));
  });
}

/* ==========================================================================
   Dashboard Renderers (Bento Chart, Rings, BMI, Meal Feed)
   ========================================================================== */
function renderWeeklyChart() {
  const container = document.getElementById("weeklyBars");
  const items = WEEKLY_DATA[state.activeMonth];
  const maxVal = Math.max(...items.map((d) => d.kcal), 2200);

  container.innerHTML = items
    .map((item, idx) => {
      const heightPct = Math.max(22, Math.round((item.kcal / maxVal) * 100));
      const isActive = idx === state.selectedBarIdx;
      return `
        <div class="pill-bar-col ${isActive ? "active" : ""}" data-idx="${idx}" style="--bar-h: ${heightPct}%;" role="listitem" tabindex="0">
          <span class="pill-tooltip tabular-nums">${item.kcal.toLocaleString()}</span>
          <div class="pill-bar ${isActive ? "is-active" : ""}"></div>
          <span class="pill-day-label tabular-nums">${item.day}</span>
        </div>
      `;
    })
    .join("");

  const activeItem = items[state.selectedBarIdx];
  document.getElementById("heroCalories").textContent = activeItem.kcal.toLocaleString();
  document.getElementById("heroAvg").textContent = activeItem.waterL.toFixed(2);

  container.querySelectorAll(".pill-bar-col").forEach((col) => {
    col.addEventListener("click", () => {
      state.selectedBarIdx = Number(col.dataset.idx);
      renderWeeklyChart();
    });
  });
}

function updateRing(circleId, pctId, value, goal) {
  const ratio = Math.min(value / Math.max(goal, 1), 1);
  const offset = RING_CIRCUMFERENCE * (1 - ratio);
  const circle = document.getElementById(circleId);
  if (circle) {
    circle.style.strokeDasharray = `${RING_CIRCUMFERENCE}`;
    circle.style.strokeDashoffset = `${offset}`;
  }
  const pctEl = document.getElementById(pctId);
  if (pctEl) pctEl.textContent = `${Math.round(ratio * 100)}%`;
}

function renderDashboardKPIs() {
  const totals = state.meals.reduce(
    (acc, m) => ({
      kcal: acc.kcal + m.kcal,
      protein: acc.protein + m.protein,
      carbs: acc.carbs + m.carbs,
      fat: acc.fat + m.fat,
    }),
    { kcal: 0, protein: 0, carbs: 0, fat: 0 }
  );

  // Sync today's bar with live totals
  WEEKLY_DATA.dec[4].kcal = totals.kcal;
  if (state.activeMonth === "dec" && state.selectedBarIdx === 4) {
    document.getElementById("heroCalories").textContent = totals.kcal.toLocaleString();
  }

  document.getElementById("calValue").textContent = totals.kcal.toLocaleString();
  document.getElementById("calGoalLabel").textContent = `/ ${state.calGoal.toLocaleString()} kcal`;
  updateRing("calRingProgress", "calRingPct", totals.kcal, state.calGoal);

  document.getElementById("waterValue").textContent = state.waterMl.toLocaleString();
  document.getElementById("waterGoalLabel").textContent = `/ ${state.waterGoalMl.toLocaleString()} ml`;
  updateRing("waterRingProgress", "waterRingPct", state.waterMl, state.waterGoalMl);

  document.getElementById("macroProteinVal").textContent = totals.protein;
  document.getElementById("macroSplitText").textContent = `C ${totals.carbs} · F ${totals.fat}`;

  const heightM = state.heightCm / 100;
  const bmi = (state.weightKg / (heightM * heightM)).toFixed(1);
  document.getElementById("weightValue").textContent = state.weightKg;
  document.getElementById("bmiBadge").textContent = `BMI ${bmi}`;

  renderMealFeed();
  renderWeeklyChart();
}

function renderMealFeed() {
  const list = document.getElementById("mealFeedList");
  document.getElementById("mealCountBadge").textContent = state.meals.length;

  if (!state.meals.length) {
    list.innerHTML = `<div class="text-center py-4 text-muted-theme small">No meals logged today yet.</div>`;
    return;
  }

  list.innerHTML = state.meals
    .map(
      (m) => `
      <div class="meal-row">
        <div class="min-w-0">
          <div class="fw-semibold small text-truncate">${m.name}</div>
          <div class="d-flex align-items-center gap-2 mt-1">
            <span class="source-chip source-${m.source}">${m.source}</span>
            <span class="text-muted-theme" style="font-size: 0.72rem;">P ${m.protein}g · C ${m.carbs}g · F ${m.fat}g</span>
          </div>
        </div>
        <div class="d-flex align-items-center gap-2 flex-shrink-0">
          <div class="text-end">
            <div class="fw-bold small tabular-nums">${m.kcal}</div>
            <div class="text-muted-theme" style="font-size: 0.68rem;">kcal</div>
          </div>
          <button class="water-sub-btn delete-meal-btn" data-id="${m.id}" title="Delete meal">
            <i class="bi bi-x"></i>
          </button>
        </div>
      </div>`
    )
    .join("");

  list.querySelectorAll(".delete-meal-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = Number(btn.dataset.id);
      state.meals = state.meals.filter((m) => m.id !== id);
      renderDashboardKPIs();
      showToast("Meal removed from today's log", "bi-trash3-fill");
    });
  });
}

function initDashboardControls() {
  document.getElementById("weeklyMonthSelect").addEventListener("change", (e) => {
    state.activeMonth = e.target.value;
    renderWeeklyChart();
  });

  document.getElementById("addWaterBtn").addEventListener("click", () => {
    state.waterMl = Math.min(state.waterMl + 250, 8000);
    renderDashboardKPIs();
    showToast("+250 ml hydration logged", "bi-droplet-fill");
  });

  document.getElementById("subWaterBtn").addEventListener("click", () => {
    if (state.waterMl >= 250) {
      state.waterMl -= 250;
      renderDashboardKPIs();
      showToast("Removed 250 ml", "bi-arrow-counterclockwise");
    }
  });

  document.getElementById("saveProfileBtn").addEventListener("click", () => {
    state.weightKg = Number(document.getElementById("inputWeight").value) || 68;
    state.heightCm = Number(document.getElementById("inputHeight").value) || 173;
    state.calGoal = Number(document.getElementById("inputCalGoal").value) || 2200;
    state.waterGoalMl = Number(document.getElementById("inputWaterGoal").value) || 2500;
    renderDashboardKPIs();
    showToast("Profile & daily targets updated");
  });

  document.getElementById("saveManualMealBtn").addEventListener("click", () => {
    const name = document.getElementById("manualName").value.trim();
    if (!name) return;
    state.meals.unshift({
      id: Date.now(),
      name,
      kcal: Number(document.getElementById("manualKcal").value) || 0,
      protein: Number(document.getElementById("manualProtein").value) || 0,
      carbs: Number(document.getElementById("manualCarbs").value) || 0,
      fat: Number(document.getElementById("manualFat").value) || 0,
      source: "manual",
      time: "Just now",
    });
    document.getElementById("manualName").value = "";
    renderDashboardKPIs();
    showToast(`"${name}" added to Dashboard`);
  });
}

/* ==========================================================================
   Tab 2: Label Scanner UI Interactions
   ========================================================================== */
function initLabelScanner() {
  const dropzone = document.getElementById("labelDropzone");
  const input = document.getElementById("labelInput");
  const previewWrap = document.getElementById("labelPreviewWrap");
  const previewImg = document.getElementById("labelPreviewImg");
  const beam = document.getElementById("labelScanBeam");

  document.querySelectorAll("#allergyChips .allergy-chip").forEach((chip) => {
    chip.addEventListener("click", () => chip.classList.toggle("active"));
  });

  dropzone.addEventListener("click", () => input.click());
  input.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    previewImg.src = URL.createObjectURL(file);
    previewWrap.classList.remove("d-none");
    dropzone.classList.add("d-none");
  });

  const runPreviewScan = () => {
    beam.classList.add("scanning");
    showToast("Running OCR scan...", "bi-upc-scan");

    // TODO: Replace timeout with api-client.js -> POST /api/scan-label
    setTimeout(() => {
      beam.classList.remove("scanning");
      document.getElementById("labelEmptyState").classList.add("d-none");
      document.getElementById("labelResultCard").classList.remove("d-none");

      const flags = [
        { name: "Refined Palmolein Oil", severity: "red", reason: "High saturated fat · matches Palm Oil watchlist" },
        { name: "Maltodextrin & Invert Syrup", severity: "red", reason: "Hidden high-glycemic added sugar" },
        { name: "INS 635 (Flavor Enhancer)", severity: "yellow", reason: "Ultra-processed savory additive" },
      ];

      document.getElementById("labelFlagsList").innerHTML = flags
        .map(
          (f) => `
          <div class="p-3 rounded-4 d-flex align-items-start gap-2" style="background: var(--bg-card-subtle);">
            <i class="bi bi-exclamation-triangle-fill mt-1" style="color: ${f.severity === "red" ? "var(--accent-danger)" : "var(--accent-macro)"};"></i>
            <div>
              <div class="fw-bold small">${f.name}</div>
              <div class="text-muted-theme" style="font-size: 0.76rem;">${f.reason}</div>
            </div>
          </div>`
        )
        .join("");

      document.getElementById("rawOcrText").textContent =
        "INGREDIENTS: Refined Wheat Flour (Maida), Refined Palmolein Oil, Sugar, Invert Sugar Syrup, Maltodextrin, Iodised Salt, Spices & Condiments, Flavour Enhancer (INS 635). Allergen Advice: Contains Wheat; made in a facility that processes Peanuts.";
      showToast("Scan complete — 3 flags found", "bi-shield-exclamation");
    }, 1200);
  };

  document.getElementById("scanLabelBtn").addEventListener("click", runPreviewScan);
  document.getElementById("labelDemoBtn").addEventListener("click", runPreviewScan);
}

/* ==========================================================================
   Tab 3: Plate Macro Analyzer UI Interactions
   ========================================================================== */
function initPlateAnalyzer() {
  const dropzone = document.getElementById("plateDropzone");
  const input = document.getElementById("plateInput");
  const previewWrap = document.getElementById("platePreviewWrap");
  const previewImg = document.getElementById("platePreviewImg");
  const beam = document.getElementById("plateScanBeam");

  const handleFile = (file) => {
    if (!file) return;
    previewImg.src = URL.createObjectURL(file);
    previewWrap.classList.remove("d-none");
    dropzone.classList.add("d-none");
  };

  dropzone.addEventListener("click", () => input.click());
  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    handleFile(e.dataTransfer.files?.[0]);
  });
  input.addEventListener("change", (e) => handleFile(e.target.files?.[0]));

  const runPlateEstimate = () => {
    beam.classList.add("scanning");
    showToast("Analyzing plate with Gemini Vision...", "bi-stars");

    // TODO: Replace timeout with api-client.js -> POST /api/analyze-meal
    setTimeout(() => {
      beam.classList.remove("scanning");
      const meal = {
        name: "Homestyle Dal, Steamed Rice & Paneer Bhurji",
        kcal: 540,
        protein: 24,
        carbs: 68,
        fat: 16,
        swaps: [
          "Replace half the white rice with cucumber-sprout salad to cut ~95 kcal.",
          "Add 1 small katori of low-fat curd for +7g extra protein and probiotics.",
        ],
      };
      state.pendingPlateMeal = meal;

      document.getElementById("plateEmptyState").classList.add("d-none");
      document.getElementById("plateResultCard").classList.remove("d-none");
      document.getElementById("plateDishName").textContent = meal.name;
      document.getElementById("plateKcal").textContent = meal.kcal;
      document.getElementById("plateProtein").textContent = `${meal.protein}g`;
      document.getElementById("plateCarbs").textContent = `${meal.carbs}g`;
      document.getElementById("plateFat").textContent = `${meal.fat}g`;
      document.getElementById("plateSwapsList").innerHTML = meal.swaps.map((s) => `<li class="mb-1">${s}</li>`).join("");
      showToast("Macros estimated successfully");
    }, 1250);
  };

  document.getElementById("analyzePlateBtn").addEventListener("click", runPlateEstimate);
  document.getElementById("plateDemoBtn").addEventListener("click", runPlateEstimate);

  document.getElementById("logPlateBtn").addEventListener("click", () => {
    if (!state.pendingPlateMeal) return;
    state.meals.unshift({
      id: Date.now(),
      ...state.pendingPlateMeal,
      source: "photo",
      time: "Just now",
    });
    renderDashboardKPIs();
    switchTab("tab-dashboard");
    showToast("Meal logged to Today's Dashboard", "bi-check2-circle");
  });
}

/* ==========================================================================
   Tab 4: Voice Meal Logger UI Interactions (15s Cap)
   ========================================================================== */
function renderVoiceItems() {
  const list = document.getElementById("voiceItemsList");
  const totalKcal = state.pendingVoiceItems.reduce((sum, item) => sum + item.kcal, 0);
  document.getElementById("voiceTotalKcal").textContent = `${totalKcal} kcal`;

  list.innerHTML = state.pendingVoiceItems
    .map(
      (item, idx) => `
      <div class="meal-row">
        <div>
          <div class="fw-semibold small">${item.name}</div>
          <div class="text-muted-theme" style="font-size: 0.72rem;">P ${item.protein}g · C ${item.carbs}g · F ${item.fat}g</div>
        </div>
        <div class="d-flex align-items-center gap-2">
          <span class="fw-bold small tabular-nums">${item.kcal} kcal</span>
          <button class="water-sub-btn remove-voice-item" data-idx="${idx}"><i class="bi bi-x"></i></button>
        </div>
      </div>`
    )
    .join("");

  list.querySelectorAll(".remove-voice-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.pendingVoiceItems.splice(Number(btn.dataset.idx), 1);
      renderVoiceItems();
    });
  });
}

function initVoiceLogger() {
  const micBtn = document.getElementById("voiceMicBtn");
  const wave = document.getElementById("voiceWaveBars");
  const timerEl = document.getElementById("voiceTimerDisplay");
  const statusEl = document.getElementById("voiceStatusText");
  const ring = document.getElementById("voiceRingProgress");
  const maxDash = 415;

  const populateSampleVoice = () => {
    document.getElementById("voiceEmptyState").classList.add("d-none");
    document.getElementById("voiceResultCard").classList.remove("d-none");
    document.getElementById("voiceTranscript").textContent =
      '"Two whole-wheat rotis, one bowl of moong dal, and a medium apple."';
    state.pendingVoiceItems = [
      { name: "2 Whole-Wheat Rotis", kcal: 210, protein: 6, carbs: 42, fat: 2 },
      { name: "1 Bowl Moong Dal", kcal: 165, protein: 11, carbs: 24, fat: 3 },
      { name: "1 Medium Apple", kcal: 95, protein: 0, carbs: 25, fat: 0 },
    ];
    renderVoiceItems();
    showToast("Voice meal parsed — review & confirm", "bi-mic-fill");
  };

  const stopRecording = (autoProcess = true) => {
    clearInterval(state.recordInterval);
    state.recording = false;
    state.recordSecondsLeft = 15;
    micBtn.classList.remove("recording");
    micBtn.innerHTML = `<i class="bi bi-mic-fill"></i>`;
    wave.classList.remove("active");
    ring.style.strokeDashoffset = "0";
    timerEl.textContent = "00:15";
    statusEl.textContent = "Tap to speak — 15-second free-tier clip cap";
    if (autoProcess) populateSampleVoice();
  };

  micBtn.addEventListener("click", () => {
    if (state.recording) {
      stopRecording(true);
      return;
    }
    state.recording = true;
    state.recordSecondsLeft = 15;
    micBtn.classList.add("recording");
    micBtn.innerHTML = `<i class="bi bi-stop-fill"></i>`;
    wave.classList.add("active");
    statusEl.textContent = "Listening... tap stop when finished";

    state.recordInterval = setInterval(() => {
      state.recordSecondsLeft -= 1;
      const sec = String(state.recordSecondsLeft).padStart(2, "0");
      timerEl.textContent = `00:${sec}`;
      ring.style.strokeDashoffset = `${maxDash * (1 - state.recordSecondsLeft / 15)}`;
      if (state.recordSecondsLeft <= 0) stopRecording(true);
    }, 1000);
  });

  document.getElementById("voiceDemoBtn").addEventListener("click", populateSampleVoice);

  document.getElementById("saveVoiceBtn").addEventListener("click", () => {
    if (!state.pendingVoiceItems.length) return;
    state.pendingVoiceItems.forEach((item) => {
      state.meals.unshift({ id: Date.now() + Math.random(), ...item, source: "voice", time: "Just now" });
    });
    state.pendingVoiceItems = [];
    renderDashboardKPIs();
    switchTab("tab-dashboard");
    showToast("Voice meal items saved to Dashboard", "bi-cloud-check-fill");
  });
}

/* ==========================================================================
   Bootstrap Init
   ========================================================================== */
document.addEventListener("DOMContentLoaded", () => {
  initTheme();
  initTabs();
  initDashboardControls();
  initLabelScanner();
  initPlateAnalyzer();
  initVoiceLogger();
  renderDashboardKPIs();
});

/* ==========================================================================
   Polished Profile Studio — Live BMI Gauge, Presets & Two-Way Allergen Sync
   ========================================================================== */
function getInitials(name) {
  const parts = (name || "NC").trim().split(/\s+/);
  return parts.length >= 2
    ? (parts[0][0] + parts[1][0]).toUpperCase()
    : parts[0].slice(0, 2).toUpperCase();
}

function getBmiMeta(bmi) {
  if (bmi < 18.5) return { label: "Underweight", bg: "var(--accent-water-track)", color: "var(--accent-water)" };
  if (bmi < 25) return { label: "Normal", bg: "var(--accent-green-soft)", color: "var(--accent-green)" };
  if (bmi < 30) return { label: "Overweight", bg: "var(--accent-macro-soft)", color: "var(--accent-macro)" };
  return { label: "Obese", bg: "var(--accent-danger-soft)", color: "var(--accent-danger)" };
}

function updateLiveBmiPreview() {
  const w = Number(document.getElementById("inputWeight").value) || 68;
  const h = Number(document.getElementById("inputHeight").value) || 173;
  const heightM = Math.max(h / 100, 1);
  const bmi = w / (heightM * heightM);
  const meta = getBmiMeta(bmi);

  document.getElementById("liveBmiValue").textContent = bmi.toFixed(1);
  const tag = document.getElementById("liveBmiTag");
  tag.textContent = meta.label;
  tag.style.background = meta.bg;
  tag.style.color = meta.color;

  // Map BMI 15..35 onto 4%..96% pointer track
  const pct = Math.min(96, Math.max(4, ((bmi - 15) / 20) * 100));
  document.getElementById("bmiPointer").style.left = `${pct}%`;

  const minHealthy = Math.round(18.5 * heightM * heightM);
  const maxHealthy = Math.round(24.9 * heightM * heightM);
  document.getElementById("liveIdealRange").textContent = `${minHealthy}–${maxHealthy} kg`;
}

function syncProfileIdentityUI() {
  const initials = getInitials(state.displayName);
  const heightM = state.heightCm / 100;
  const bmi = (state.weightKg / (heightM * heightM)).toFixed(1);
  const meta = getBmiMeta(Number(bmi));

  ["sidebarAvatar", "profileAvatarPreview"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = `${initials}<span class="avatar-status-dot"></span>`;
  });
  const mobAvatar = document.getElementById("mobileAvatar");
  if (mobAvatar) mobAvatar.textContent = initials;

  const sideName = document.getElementById("sidebarProfileName");
  const sideMeta = document.getElementById("sidebarProfileMeta");
  if (sideName) sideName.textContent = state.displayName;
  if (sideMeta) sideMeta.textContent = `BMI ${bmi} · ${state.calGoal.toLocaleString()} kcal`;

  // Update Dashboard Weight Card badge & status text
  const bmiBadge = document.getElementById("bmiBadge");
  const statusText = document.getElementById("weightStatusText");
  if (bmiBadge) {
    bmiBadge.textContent = `BMI ${bmi}`;
    bmiBadge.style.background = meta.bg;
    bmiBadge.style.color = meta.color;
  }
  if (statusText) statusText.textContent = meta.label;
}

function syncAllergyChipsUI() {
  document.querySelectorAll(".allergy-chip[data-allergen]").forEach((chip) => {
    chip.classList.toggle("active", state.allergens.has(chip.dataset.allergen));
  });
}

function initProfileStudio() {
  const nameInput = document.getElementById("inputDisplayName");
  const weightInput = document.getElementById("inputWeight");
  const heightInput = document.getElementById("inputHeight");
  const calInput = document.getElementById("inputCalGoal");
  const waterInput = document.getElementById("inputWaterGoal");

  nameInput.value = state.displayName;
  nameInput.addEventListener("input", () => {
    const initials = getInitials(nameInput.value || "Guest");
    document.getElementById("profileAvatarPreview").innerHTML = `${initials}<span class="avatar-status-dot"></span>`;
  });

  [weightInput, heightInput].forEach((el) => el.addEventListener("input", updateLiveBmiPreview));

  // Smart Goal Presets
  document.querySelectorAll(".goal-preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".goal-preset-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.goalPreset = btn.dataset.preset;

      const w = Number(weightInput.value) || 68;
      const baseKcal = Math.round((w * 31) / 50) * 50;
      const delta = state.goalPreset === "cut" ? -350 : state.goalPreset === "gain" ? 300 : 0;
      calInput.value = Math.max(1300, baseKcal + delta);
      waterInput.value = Math.round((w * 35) / 250) * 250;
    });
  });

  // Theme Segmented Buttons inside Profile
  document.querySelectorAll(".theme-seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice));
  });

  // Two-way Allergen Sync between Profile Modal and Tab 2 Label Scanner
  document.querySelectorAll(".allergy-chip[data-allergen]").forEach((chip) => {
    chip.addEventListener("click", () => {
      const key = chip.dataset.allergen;
      if (state.allergens.has(key)) state.allergens.delete(key);
      else state.allergens.add(key);
      syncAllergyChipsUI();
    });
  });

  // Connect Cloud Placeholder (wired in firebase-config.js next)
  document.getElementById("googleSignInPreviewBtn")?.addEventListener("click", () => {
    showToast("Firebase Auth wiring comes in the next checklist step", "bi-cloud-arrow-up-fill");
  });

  // Save Profile Button (replaces the earlier basic listener)
  document.getElementById("saveProfileBtn").addEventListener("click", () => {
    state.displayName = nameInput.value.trim() || "Guest Member";
    state.weightKg = Number(weightInput.value) || 68;
    state.heightCm = Number(heightInput.value) || 173;
    state.calGoal = Number(calInput.value) || 2200;
    state.waterGoalMl = Number(waterInput.value) || 2500;
    localStorage.setItem("nutricloud-name", state.displayName);

    renderDashboardKPIs();
    syncProfileIdentityUI();
    showToast("Health profile & targets saved", "bi-person-check-fill");
  });

  updateLiveBmiPreview();
  syncProfileIdentityUI();
  syncAllergyChipsUI();
}