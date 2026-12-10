/**
 * ============================================================================
 * NutriCloud — Production Controller (frontend/js/main.js)
 * Zero dummy data · Permission + Email Consent Gate · Live Firebase Sync
 * ============================================================================
 */
import { initIntroScreens } from "./intro.js";
import {
  isFirebaseConfigured,
  initAuthSession,
  registerWithEmail,
  loginWithEmail,
  connectGoogleAccount,
  disconnectAccount,
  getAuthIdToken,
} from "./firebase-config.js";
import {
  getTodayDateKey,
  subscribeDashboard,
  saveConsentProfileToCloud,
  saveProfileToCloud,
  saveWaterToCloud,
  addMealToCloud,
  deleteMealFromCloud,
} from "./dashboard.js";



/* ============================================================================
   FULL-PAGE SKELETON CONTROLLER
   ============================================================================ */
const SKEL_START_TIME = performance.now();
const SKEL_MIN_VISIBLE_MS = 380;
const SKEL_FAILSAFE_MS = 2800;
let skeletonHidden = false;
let skelDelayTimer = null;
let skelCleanupTimer = null;
let failsafeTimer = null;
let tabSkeletonTimer = null;

function clearSkeletonTimers() {
  window.clearTimeout(skelDelayTimer);
  window.clearTimeout(skelCleanupTimer);
  window.clearTimeout(tabSkeletonTimer);
}




function syncSkeletonTab(tabId) {
  const activeTab =
    tabId ||
    document.querySelector(".tab-pane-animated.active")?.id ||
    "tab-dashboard";

  document.querySelectorAll("#appSkeletonLoader .skel-tab-pane").forEach((pane) => {
    pane.classList.toggle("d-none", pane.dataset.skelTab !== activeTab);
  });
}



export function showPageSkeleton(tabId) {
  const el = document.getElementById("appSkeletonLoader");
  if (!el) return;
  clearSkeletonTimers();
  syncSkeletonTab(tabId);
  skeletonHidden = false;
  el.classList.remove("d-none", "is-hidden");
  document.body.classList.add("app-loading");
}


window.previewNutriSkeleton = (durationMs = 2000, tabId) => {
  showPageSkeleton(tabId);
  window.setTimeout(() => hidePageSkeleton(), durationMs);
};

export function hidePageSkeleton() {
  if (skeletonHidden) return;
  const el = document.getElementById("appSkeletonLoader");
  if (!el) {
    document.body.classList.remove("app-loading");
    return;
  }
 
  window.clearTimeout(failsafeTimer); 
  skeletonHidden = true;
  const elapsed = performance.now() - SKEL_START_TIME;
  const remaining = Math.max(0, SKEL_MIN_VISIBLE_MS - elapsed);

  skelDelayTimer = window.setTimeout(() => {
    el.classList.add("is-hidden");
    document.body.classList.remove("app-loading");

    skelCleanupTimer = window.setTimeout(() => {
      if (skeletonHidden) el.classList.add("d-none");
    }, 360);
  }, remaining);
}





function triggerTabSkeleton(tabId, durationMs = 350) {
  showPageSkeleton(tabId);
  tabSkeletonTimer = window.setTimeout(() => {
    hidePageSkeleton(true);
  }, durationMs);
}

/*window.previewNutriSkeleton = (durationMs = 2000, tabId) => {
  showPageSkeleton(tabId);
  window.setTimeout(() => hidePageSkeleton(), durationMs);
};*/


// DevTools helper to preview the skeleton anytime
window.previewNutriSkeleton = (durationMs = 2000, tabId) => {
  showPageSkeleton(tabId);
  tabSkeletonTimer = window.setTimeout(() => hidePageSkeleton(true), durationMs);
};




/* ============================================================================
   SECTION 1: CLOUD RUN AI BACKEND HOOKS (LEFT BLANK UNTIL FASTAPI DEPLOY)
   ============================================================================ */
const BACKEND_CONFIG = {
  apiBaseUrl: "",
  endpoints: {
    scanLabel: "",
    analyzeMeal: "",
    logVoice: "",
  },
};

async function callScanLabelBackend(_imageFile, _activeAllergens) {
  if (!BACKEND_CONFIG.endpoints.scanLabel) return null;
  const _token = await getAuthIdToken();
  return null;
}

async function callAnalyzePlateBackend(_imageFile) {
  if (!BACKEND_CONFIG.endpoints.analyzeMeal) return null;
  const _token = await getAuthIdToken();
  return null;
}

async function callLogVoiceBackend(_audioBlob) {
  if (!BACKEND_CONFIG.endpoints.logVoice) return null;
  const _token = await getAuthIdToken();
  return null;
}

/* ============================================================================
   SECTION 2: METADATA & ZERO-DUMMY INITIAL STATE
   ============================================================================ */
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

const RING_CIRCUMFERENCE = 2 * Math.PI * 32;

function buildLastNDays(count = 9) {
  const days = [];
  const today = new Date();
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset);
    days.push({
      dateKey: getTodayDateKey(d),
      day: String(d.getDate()).padStart(2, "0"),
      monthShort: d.toLocaleString("en-US", { month: "short" }),
      kcal: 0,
      waterL: 0,
    });
  }
  return days;
}

const state = {
  // Firebase Auth & Consent State
  user: null,
  uid: null,
  email: "",
  consentAccepted: false,
  profileLoaded: false,
  unsubscribeCloud: null,
  authMode: "signup", // "signup" | "signin"
  openProfileAfterAuth: false,

  // Real User Profile (All null/empty until saved by user)
  displayName: "",
  goalPreset: "",
  allergens: new Set(),
  weightKg: null,
  heightCm: null,
  calGoal: null,
  waterGoalMl: null,
  weightHistory: [],

  // Live Daily Data
  waterMl: 0,
  meals: [],
  rollingDays: buildLastNDays(9),
  selectedBarIdx: 8,

  // Transient Tab UI State
  selectedLabelFile: null,
  selectedPlateFile: null,
  labelPreviewUrl: null,
  platePreviewUrl: null,
  pendingPlateMeal: null,
  pendingVoiceItems: [],
  recording: false,
  recordSecondsLeft: 15,
  recordInterval: null,
};

/* ============================================================================
   SECTION 3: UTILITIES
   ============================================================================ */
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseOptionalNumber(val, min, max) {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, n));
}

export function showToast(message, icon = "bi-check-circle-fill") {
  const stack = document.getElementById("toastStack");
  if (!stack) return;

  const el = document.createElement("div");
  el.className = "nutri-toast";
  el.innerHTML = `<i class="bi ${icon}" style="color: var(--bar-active-top);"></i><span>${escapeHtml(message)}</span>`;
  stack.appendChild(el);

  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(-10px)";
    el.style.transition = "all 0.25s ease";
    setTimeout(() => el.remove(), 260);
  }, 2600);
}

function getModalInstance(id) {
  const el = document.getElementById(id);
  return el ? bootstrap.Modal.getOrCreateInstance(el) : null;
}

/* ============================================================================
   SECTION 4: PROFILE PERMISSION & EMAIL CONSENT GATEKEEPER
   ============================================================================ */
function hasProfilePermission() {
  return Boolean(state.uid && state.consentAccepted);
}

/**
 * Blocks any functional action until the visitor creates/signs into
 * a Firebase email profile and grants explicit data consent.
 */
function requireProfilePermission(actionDescription = "use NutriCloud features", openProfileOnSuccess = false) {
  if (!isFirebaseConfigured) {
    showToast("Paste your Firebase credentials into frontend/js/firebase-config.js first", "bi-exclamation-triangle-fill");
    return false;
  }

  if (hasProfilePermission()) return true;

  state.openProfileAfterAuth = openProfileOnSuccess;
  const reasonEl = document.getElementById("authGateReason");
  if (reasonEl) {
    reasonEl.textContent = `Create a profile with your email & consent to ${actionDescription}.`;
  }

  setAuthModalMode("signup");
  hideAuthError();
  getModalInstance("authConsentModal")?.show();
  return false;
}

function showAuthError(msg) {
  const box = document.getElementById("authErrorAlert");
  if (!box) return;
  box.textContent = msg;
  box.classList.remove("d-none");
}

function hideAuthError() {
  document.getElementById("authErrorAlert")?.classList.add("d-none");
}

function mapFirebaseAuthError(err) {
  const code = err?.code || "";
  if (code === "auth/email-already-in-use") return "This email already has a profile. Switch to Sign In.";
  if (code === "auth/invalid-email") return "Please enter a valid email address.";
  if (code === "auth/weak-password") return "Password must be at least 6 characters.";
  if (code === "auth/invalid-credential" || code === "auth/wrong-password" || code === "auth/user-not-found") {
    return "Invalid email or password. Please check your credentials.";
  }
  if (code === "auth/operation-not-allowed") {
    return "Enable Email/Password sign-in inside Firebase Console -> Authentication.";
  }
  return err?.message || "Authentication failed. Please try again.";
}

function setAuthModalMode(mode) {
  state.authMode = mode;
  const isSignup = mode === "signup";

  document.getElementById("authModeSignup")?.classList.toggle("active", isSignup);
  document.getElementById("authModeSignin")?.classList.toggle("active", !isSignup);
  document.getElementById("authNameGroup")?.classList.toggle("d-none", !isSignup);

  const submitBtn = document.getElementById("authSubmitBtn");
  if (submitBtn) {
    submitBtn.innerHTML = isSignup
      ? `<i class="bi bi-person-check-fill me-1"></i> Grant Permission &amp; Create Profile`
      : `<i class="bi bi-box-arrow-in-right me-1"></i> Sign In to My Profile`;
  }
  hideAuthError();
}

function initAuthConsentModal() {
  document.getElementById("authModeSignup")?.addEventListener("click", () => setAuthModalMode("signup"));
  document.getElementById("authModeSignin")?.addEventListener("click", () => setAuthModalMode("signin"));

  const form = document.getElementById("authConsentForm");
  const submitBtn = document.getElementById("authSubmitBtn");
  const googleBtn = document.getElementById("authGoogleBtn");

  form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    hideAuthError();

    const name = document.getElementById("authDisplayName").value.trim();
    const email = document.getElementById("authEmail").value.trim();
    const password = document.getElementById("authPassword").value;
    const consented = document.getElementById("authConsentCheck").checked;

    if (!email || !email.includes("@")) {
      showAuthError("Please enter a valid email address.");
      return;
    }
    if (!password || password.length < 6) {
      showAuthError("Password must be at least 6 characters.");
      return;
    }
    if (!consented) {
      showAuthError("Please check the Permission & Data Consent box to continue.");
      return;
    }
    if (state.authMode === "signup" && !name) {
      showAuthError("Please enter your full name to create your profile.");
      return;
    }

    submitBtn.disabled = true;
    try {
      const user =
        state.authMode === "signup"
          ? await registerWithEmail(email, password, name)
          : await loginWithEmail(email, password);

      await saveConsentProfileToCloud(user.uid, {
        email: user.email || email,
        displayName: name || user.displayName || email.split("@")[0],
      });

      state.consentAccepted = true;
      getModalInstance("authConsentModal")?.hide();
      form.reset();
      showToast("Profile connected & permission saved", "bi-shield-check");

      if (state.openProfileAfterAuth || state.authMode === "signup") {
        state.openProfileAfterAuth = false;
        setTimeout(() => getModalInstance("profileModal")?.show(), 320);
      }
    } catch (err) {
      showAuthError(mapFirebaseAuthError(err));
    } finally {
      submitBtn.disabled = false;
    }
  });

  googleBtn?.addEventListener("click", async () => {
    hideAuthError();
    const consented = document.getElementById("authConsentCheck").checked;
    if (!consented) {
      showAuthError("Please check the Permission & Data Consent box before continuing with Google.");
      return;
    }

    googleBtn.disabled = true;
    try {
      const user = await connectGoogleAccount();
      await saveConsentProfileToCloud(user.uid, {
        email: user.email || "",
        displayName: user.displayName || user.email?.split("@")[0] || "Member",
      });

      state.consentAccepted = true;
      getModalInstance("authConsentModal")?.hide();
      showToast("Google profile connected & synced", "bi-google");

      if (state.openProfileAfterAuth) {
        state.openProfileAfterAuth = false;
        setTimeout(() => getModalInstance("profileModal")?.show(), 320);
      }
    } catch (err) {
      if (err?.code !== "auth/popup-closed-by-user") {
        showAuthError(mapFirebaseAuthError(err));
      }
    } finally {
      googleBtn.disabled = false;
    }
  });
}

/* ============================================================================
   SECTION 5: FIREBASE SESSION & REALTIME FIRESTORE SYNC
   ============================================================================ */


function clearAuthFormCredentials() {
  const form = document.getElementById("authConsentForm");
  form?.reset();
  ["authDisplayName", "authEmail", "authPassword"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = "";
  });
  const consentCheck = document.getElementById("authConsentCheck");
  if (consentCheck) consentCheck.checked = false;
}


function resetVisitorState() {
  state.user = null;
  state.uid = null;
  state.email = "";
  state.consentAccepted = false;
  state.profileLoaded = false;
  state.displayName = "";
  state.goalPreset = "";
  state.allergens = new Set();
  state.weightKg = null;
  state.heightCm = null;
  state.calGoal = null;
  state.waterGoalMl = null;
  state.weightHistory = [];
  state.waterMl = 0;
  state.meals = [];
  state.rollingDays = buildLastNDays(9);
   

  clearAuthFormCredentials();
  getModalInstance("profileModal")?.hide();
  getModalInstance("manualMealModal")?.hide();

  syncAllergyChipsUI();
  syncProfileFormInputs();
  renderDashboardKPIs();
}

function initFirebaseCloudSync() {
  if (!isFirebaseConfigured) {
    resetVisitorState();
    hidePageSkeleton();
    return;
  }




  initAuthSession((user) => {
    if (state.unsubscribeCloud) {
      state.unsubscribeCloud();
      state.unsubscribeCloud = null;
    }

    if (!user) {
      resetVisitorState();
      hidePageSkeleton();
      return;
    }

    state.user = user;
    state.uid = user.uid;
    state.email = user.email || "";
    state.displayName = user.displayName || user.email?.split("@")[0] || "Member";

    state.unsubscribeCloud = subscribeDashboard(user.uid, {
      onProfile(profile) {
        state.profileLoaded = true;
        if (profile) {
          state.displayName = profile.displayName || state.displayName;
          state.email = profile.email || state.email;
          state.consentAccepted = Boolean(profile.consentAccepted);
          state.weightKg = parseOptionalNumber(profile.weight_kg, 20, 300);
          state.heightCm = parseOptionalNumber(profile.height_cm, 80, 260);
          state.calGoal = parseOptionalNumber(profile.daily_calorie_goal, 500, 10000);
          state.waterGoalMl = parseOptionalNumber(profile.water_goal_ml, 500, 10000);
          state.goalPreset = profile.goal_preset || "";
          state.allergens = new Set(Array.isArray(profile.allergies) ? profile.allergies : []);
          state.weightHistory = Array.isArray(profile.weight_history) ? profile.weight_history : [];
        } else {
          state.consentAccepted = false;
          state.weightKg = null;
          state.heightCm = null;
          state.calGoal = null;
          state.waterGoalMl = null;
          state.weightHistory = [];
          state.allergens = new Set();
        }

        syncAllergyChipsUI();
        syncProfileFormInputs();
        renderDashboardKPIs();
         hidePageSkeleton();
      },

      onTodaySummary(summary) {
        state.waterMl = Math.max(0, Number(summary.water_ml) || 0);
        const todaySlot = state.rollingDays[state.rollingDays.length - 1];
        if (todaySlot) todaySlot.waterL = Number((state.waterMl / 1000).toFixed(2));
        renderDashboardKPIs();
      },

      onMeals(cloudMeals) {
        state.meals = cloudMeals.map((m) => ({
          id: String(m.id),
          name: String(m.name || "Meal"),
          kcal: Number(m.kcal) || 0,
          protein: Number(m.protein) || 0,
          carbs: Number(m.carbs) || 0,
          fat: Number(m.fat) || 0,
          source: ["manual", "photo", "voice"].includes(m.source) ? m.source : "manual",
          swaps: Array.isArray(m.swaps) ? m.swaps : [],
        }));
        renderDashboardKPIs();
      },

      onWeeklyHistory(days) {
        const freshWindow = buildLastNDays(9);
        const byDate = new Map(days.map((d) => [String(d.date || d.id), d]));
        freshWindow.forEach((slot) => {
          const docData = byDate.get(slot.dateKey);
          if (docData) {
            slot.kcal = Math.max(0, Number(docData.total_calories) || 0);
            slot.waterL = Number(((Math.max(0, Number(docData.water_ml) || 0)) / 1000).toFixed(2));
          }
        });
        state.rollingDays = freshWindow;
        renderWeeklyChart();
      },
    });
  },
  () => {
      // Runs automatically when the 1-hour session expires
      resetVisitorState();
      showToast("1-hour session expired. Please sign in again.", "bi-clock-history");
    }
  );
}

/* ============================================================================
   SECTION 6: THEME SWITCHER & 4-TAB SLIDING DOCK NAVIGATION
   ============================================================================ */
let themeInitialized = false;

export function applyTheme(theme) {
  const safeTheme = theme === "dark" ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", safeTheme);
  document.body.removeAttribute("data-theme"); // Clear any stray attribute on <body>
  localStorage.setItem("nutricloud-theme", safeTheme);

  const iconClass = safeTheme === "dark" ? "bi-sun-fill" : "bi-moon-stars-fill";

  // Keep Splash, Desktop, and Mobile icons synced (even if multiple buttons exist)
  document
    .querySelectorAll("#themeToggleDesktop, #themeToggleMobile, #introThemeBtn")
    .forEach((btn) => {
      btn.innerHTML = `<i class="bi ${iconClass}"></i>`;
    });

  document.querySelectorAll(".theme-seg-btn[data-theme-choice]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.themeChoice === safeTheme);
  });
}

export function toggleTheme() {
  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  applyTheme(isDark ? "light" : "dark");
}




function initTheme() {
 const saved = localStorage.getItem("nutricloud-theme");
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  applyTheme(saved || (prefersDark ? "dark" : "light"));

  // Prevent duplicate listeners from double-flipping the theme on one click
  if (themeInitialized) return;
  themeInitialized = true;

  document.addEventListener("click", (e) => {
    if (e.target.closest("#themeToggleDesktop, #themeToggleMobile")) {
      toggleTheme();
      return;
    }

    const segBtn = e.target.closest(".theme-seg-btn[data-theme-choice]");
    if (segBtn) {
      applyTheme(segBtn.dataset.themeChoice);
    }
  });
}


function syncDockIndicator(instant = false) {
  const dock = document.getElementById("mobileDock");
  const indicator = document.getElementById("dockIndicator");
  const activeBtn = dock?.querySelector(".dock-btn.active");
  if (!dock || !indicator || !activeBtn || activeBtn.offsetWidth === 0) return;

  if (instant) indicator.classList.add("no-animate");
  indicator.style.width = `${activeBtn.offsetWidth}px`;
  indicator.style.transform = `translate3d(${activeBtn.offsetLeft}px, 0, 0)`;

  if (instant) {
    void indicator.offsetWidth;
    indicator.classList.remove("no-animate");
  }
}

function switchTab(targetId) {
  document.querySelectorAll(".tab-pane-animated").forEach((pane) => {
    pane.classList.toggle("active", pane.id === targetId);
  });

  document.querySelectorAll("[data-tab-target]").forEach((btn) => {
    const isActive = btn.dataset.tabTarget === targetId;
    btn.classList.toggle("active", isActive);
    if (isActive) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });

  const meta = TAB_META[targetId];
  if (meta) {
    document.getElementById("pageTitle").textContent = meta.title;
    document.getElementById("pageSubtitle").textContent = meta.subtitle;
  }

  const activeDockBtn = document.querySelector(`#mobileDock .dock-btn[data-tab-target="${targetId}"]`);
  const mobileTabLabel = document.getElementById("mobileActiveTabLabel");
  if (activeDockBtn && mobileTabLabel) {
    mobileTabLabel.textContent = activeDockBtn.dataset.shortLabel || "Dashboard";
  }

  syncDockIndicator(false);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function initTabs(){

    
  document.querySelectorAll("[data-tab-target]").forEach((btn) => {
    btn.addEventListener("click", () =>{
      const targetId = btn.dataset.tabTarget;
      if (!targetId) return;

      const currentId = document.querySelector(".tab-pane-animated.active")?.id;
      switchTab(targetId);

      if (currentId !== targetId) {
        triggerTabSkeleton(targetId, 260); // Use 1500 temporarily while testing
      }
    });
  });

  const reposition = () => requestAnimationFrame(() => syncDockIndicator(true));
  reposition();
  window.addEventListener("load", reposition);
  document.fonts?.ready.then(reposition);
  window.addEventListener("resize", reposition);
  window.addEventListener("orientationchange", reposition);

  const dock = document.getElementById("mobileDock");
  if (dock && "ResizeObserver" in window) {
    new ResizeObserver(() => syncDockIndicator(true)).observe(dock);
  }
}

/* ============================================================================
   SECTION 7: TAB 1 — DASHBOARD, WEIGHT CARD & LIVE CONTROLS
   ============================================================================ */
function renderWeeklyChart() {
  const container = document.getElementById("weeklyBars");
  if (!container) return;

  const items = state.rollingDays;
  const maxVal = Math.max(...items.map((d) => d.kcal), state.calGoal || 0, 1500);

  container.innerHTML = items
    .map((item, idx) => {
      const heightPct = item.kcal > 0 ? Math.max(22, Math.round((item.kcal / maxVal) * 100)) : 16;
      const isActive = idx === state.selectedBarIdx;
      return `
        <div class="pill-bar-col ${isActive ? "active" : ""}" data-idx="${idx}" style="--bar-h: ${heightPct}%;" role="listitem" tabindex="0">
          <span class="pill-tooltip tabular-nums">${item.kcal.toLocaleString()}</span>
          <div class="pill-bar ${isActive ? "is-active" : ""}"></div>
          <span class="pill-day-label tabular-nums">${item.day}</span>
        </div>`;
    })
    .join("");

  const activeItem = items[state.selectedBarIdx] || items[items.length - 1];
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
  const ratio = goal && goal > 0 ? Math.min(Math.max(value, 0) / goal, 1) : 0;
  const offset = RING_CIRCUMFERENCE * (1 - ratio);
  const circle = document.getElementById(circleId);
  if (circle) {
    circle.style.strokeDasharray = `${RING_CIRCUMFERENCE}`;
    circle.style.strokeDashoffset = `${offset}`;
  }
  const pctEl = document.getElementById(pctId);
  if (pctEl) pctEl.textContent = `${Math.round(ratio * 100)}%`;
}

function renderWeightCard() {
  const weightEl = document.getElementById("weightValue");
  const statusRow = document.getElementById("weightStatusRow");
  const bmiBadge = document.getElementById("bmiBadge");
  const splinePath = document.getElementById("weightSplinePath");
  const areaPath = document.getElementById("weightAreaPath");

  if (state.weightKg === null) {
    weightEl.textContent = "--";
    statusRow.innerHTML = `<span id="weightStatusText">${hasProfilePermission() ? "Tap to add weight" : "Tap to set"}</span>`;
    bmiBadge.textContent = "Not set";
    bmiBadge.style.background = "var(--bg-card-subtle)";
    bmiBadge.style.color = "var(--text-muted)";

    if (splinePath && areaPath) {
      splinePath.classList.add("spline-empty");
      splinePath.setAttribute("d", "M4,44 L96,44");
      areaPath.setAttribute("d", "");
    }
    return;
  }

  weightEl.textContent = state.weightKg;

  if (state.heightCm !== null) {
    const hM = state.heightCm / 100;
    const bmi = state.weightKg / (hM * hM);
    const meta = getBmiMeta(bmi);
    bmiBadge.textContent = `BMI ${bmi.toFixed(1)}`;
    bmiBadge.style.background = meta.bg;
    bmiBadge.style.color = meta.color;
    statusRow.innerHTML = `kg · <span id="weightStatusText">${meta.label}</span>`;
  } else {
    bmiBadge.textContent = "Add height";
    bmiBadge.style.background = "var(--bg-card-subtle)";
    bmiBadge.style.color = "var(--text-secondary)";
    statusRow.innerHTML = `kg · <span id="weightStatusText">Saved</span>`;
  }

  // Render real weight history spline (flat real baseline if only 1 point logged)
  if (splinePath && areaPath) {
    splinePath.classList.remove("spline-empty");
    const points = state.weightHistory.length
      ? state.weightHistory.slice(-7).map((p) => Number(p.weight_kg))
      : [state.weightKg];

    if (points.length === 1) {
      splinePath.setAttribute("d", "M4,28 L96,28");
      areaPath.setAttribute("d", "M4,28 L96,28 L96,52 L4,52 Z");
    } else {
      const minW = Math.min(...points) - 1;
      const maxW = Math.max(...points) + 1;
      const span = Math.max(maxW - minW, 1);
      const coords = points.map((w, i) => {
        const x = 4 + (i / (points.length - 1)) * 92;
        const y = 44 - ((w - minW) / span) * 34;
        return [Number(x.toFixed(1)), Number(y.toFixed(1))];
      });
      const lineD = coords.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x},${y}`).join(" ");
      splinePath.setAttribute("d", lineD);
      areaPath.setAttribute("d", `${lineD} L96,52 L4,52 Z`);
    }
  }
}

function renderMealFeed() {
  const list = document.getElementById("mealFeedList");
  if (!list) return;

  document.getElementById("mealCountBadge").textContent = state.meals.length;

  if (!state.meals.length) {
    list.innerHTML = `
      <div class="text-center py-4 text-muted-theme small">
        <i class="bi bi-journal-plus fs-4 d-block mb-1 opacity-50"></i>
        ${hasProfilePermission() ? "No meals logged today yet. Tap <strong>Add</strong> to log a meal." : "Create your profile to start logging meals."}
      </div>`;
    return;
  }

  list.innerHTML = state.meals
    .map(
      (m) => `
      <div class="meal-row">
        <div class="min-w-0">
          <div class="fw-semibold small text-truncate">${escapeHtml(m.name)}</div>
          <div class="d-flex align-items-center gap-2 mt-1">
            <span class="source-chip source-${m.source}">${escapeHtml(m.source)}</span>
            <span class="text-muted-theme" style="font-size: 0.72rem;">P ${m.protein}g · C ${m.carbs}g · F ${m.fat}g</span>
          </div>
        </div>
        <div class="d-flex align-items-center gap-2 flex-shrink-0">
          <div class="text-end">
            <div class="fw-bold small tabular-nums">${m.kcal}</div>
            <div class="text-muted-theme" style="font-size: 0.68rem;">kcal</div>
          </div>
          <button type="button" class="water-sub-btn delete-meal-btn" data-id="${escapeHtml(m.id)}" title="Delete meal">
            <i class="bi bi-x"></i>
          </button>
        </div>
      </div>`
    )
    .join("");

  list.querySelectorAll(".delete-meal-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!requireProfilePermission("manage your meal log")) return;
      const id = String(btn.dataset.id);
      const removed = state.meals.find((m) => String(m.id) === id);
      if (!removed) return;

      try {
        await deleteMealFromCloud(state.uid, removed.id, removed.kcal);
        showToast("Meal deleted", "bi-trash3-fill");
      } catch (err) {
        console.error(err);
        showToast("Could not delete meal", "bi-exclamation-triangle-fill");
      }
    });
  });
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

  const todaySlot = state.rollingDays[state.rollingDays.length - 1];
  if (todaySlot) {
    todaySlot.kcal = totals.kcal;
    todaySlot.waterL = Number((state.waterMl / 1000).toFixed(2));
  }

  document.getElementById("calValue").textContent = totals.kcal.toLocaleString();
  document.getElementById("calGoalLabel").textContent = state.calGoal ? `/ ${state.calGoal.toLocaleString()} kcal` : "/ -- kcal";
  updateRing("calRingProgress", "calRingPct", totals.kcal, state.calGoal);

  document.getElementById("waterValue").textContent = state.waterMl.toLocaleString();
  document.getElementById("waterGoalLabel").textContent = state.waterGoalMl ? `/ ${state.waterGoalMl.toLocaleString()} ml` : "/ -- ml";
  updateRing("waterRingProgress", "waterRingPct", state.waterMl, state.waterGoalMl);

  document.getElementById("macroProteinVal").textContent = totals.protein;
  document.getElementById("macroSplitText").textContent = `C ${totals.carbs} · F ${totals.fat}`;

  renderWeightCard();
  syncProfileIdentityUI();
  renderMealFeed();
  renderWeeklyChart();
}

function initDashboardControls() {
  const select = document.getElementById("weeklyMonthSelect");
  if (select) {
    const label = new Date().toLocaleString("en-US", { month: "long", year: "numeric" });
    select.innerHTML = `<option value="rolling">${label} (9d)</option>`;
  }

  // Gate Quick Meal modal behind Profile Permission
  document.getElementById("manualMealModal")?.addEventListener("show.bs.modal", (e) => {
    if (!requireProfilePermission("log meals")) {
      e.preventDefault();
    }
  });

  document.getElementById("addWaterBtn")?.addEventListener("click", async () => {
    if (!requireProfilePermission("log daily hydration")) return;
    try {
      await saveWaterToCloud(state.uid, Math.min(state.waterMl + 250, 15000));
      showToast("+250 ml synced", "bi-droplet-fill");
    } catch (err) {
      console.error(err);
      showToast("Failed to save hydration", "bi-exclamation-triangle-fill");
    }
  });

  document.getElementById("subWaterBtn")?.addEventListener("click", async () => {
    if (!requireProfilePermission("update daily hydration")) return;
    if (state.waterMl <= 0) return;
    try {
      await saveWaterToCloud(state.uid, Math.max(0, state.waterMl - 250));
      showToast("Removed 250 ml", "bi-arrow-counterclockwise");
    } catch (err) {
      console.error(err);
    }
  });

  document.getElementById("saveManualMealBtn")?.addEventListener("click", async () => {
    if (!requireProfilePermission("log meals")) return;
    const nameInput = document.getElementById("manualName");
    const name = nameInput.value.trim().slice(0, 160);
    if (!name) {
      showToast("Please enter a meal name", "bi-exclamation-circle-fill");
      return;
    }

    try {
      await addMealToCloud(state.uid, {
        name,
        kcal: parseOptionalNumber(document.getElementById("manualKcal").value, 0, 10000) || 0,
        protein: parseOptionalNumber(document.getElementById("manualProtein").value, 0, 1000) || 0,
        carbs: parseOptionalNumber(document.getElementById("manualCarbs").value, 0, 1000) || 0,
        fat: parseOptionalNumber(document.getElementById("manualFat").value, 0, 1000) || 0,
        source: "manual",
      });
      nameInput.value = "";
      showToast(`"${name}" saved to Cloud Firestore`);
    } catch (err) {
      console.error(err);
      showToast("Failed to save meal", "bi-exclamation-triangle-fill");
    }
  });
}

/* ============================================================================
   SECTION 8: TABS 2, 3 & 4 — PERMISSION-GATED AI TOOLS
   ============================================================================ */
function initLabelScanner() {
  const dropzone = document.getElementById("labelDropzone");
  const input = document.getElementById("labelInput");
  const previewWrap = document.getElementById("labelPreviewWrap");
  const previewImg = document.getElementById("labelPreviewImg");
  const clearBtn = document.getElementById("labelClearBtn");
  const beam = document.getElementById("labelScanBeam");

  const openPicker = () => {
    if (!requireProfilePermission("scan food labels")) return;
    input.click();
  };

  dropzone.addEventListener("click", openPicker);
  input.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) {
      showToast("Image must be under 4 MB", "bi-exclamation-circle-fill");
      return;
    }
    if (state.labelPreviewUrl) URL.revokeObjectURL(state.labelPreviewUrl);
    state.selectedLabelFile = file;
    state.labelPreviewUrl = URL.createObjectURL(file);
    previewImg.src = state.labelPreviewUrl;
    previewWrap.classList.remove("d-none");
    dropzone.classList.add("d-none");
  });

  clearBtn?.addEventListener("click", () => {
    if (state.labelPreviewUrl) URL.revokeObjectURL(state.labelPreviewUrl);
    state.selectedLabelFile = null;
    state.labelPreviewUrl = null;
    input.value = "";
    previewWrap.classList.add("d-none");
    dropzone.classList.remove("d-none");
  });

  document.getElementById("scanLabelBtn").addEventListener("click", async () => {
    if (!requireProfilePermission("scan packaged food labels")) return;
    if (!state.selectedLabelFile) {
      showToast("Upload a food label photo first", "bi-camera-fill");
      return;
    }
    beam.classList.add("scanning");
    try {
      const response = await callScanLabelBackend(state.selectedLabelFile, [...state.allergens]);
      if (!response) showToast("Deploy Cloud Run Vision API to activate live OCR", "bi-plug-fill");
    } finally {
      beam.classList.remove("scanning");
    }
  });
}

function initPlateAnalyzer() {
  const dropzone = document.getElementById("plateDropzone");
  const input = document.getElementById("plateInput");
  const previewWrap = document.getElementById("platePreviewWrap");
  const previewImg = document.getElementById("platePreviewImg");
  const clearBtn = document.getElementById("plateClearBtn");
  const beam = document.getElementById("plateScanBeam");

  const setFile = (file) => {
    if (!file || !requireProfilePermission("analyze meal photos")) return;
    if (file.size > 4 * 1024 * 1024) {
      showToast("Image must be under 4 MB", "bi-exclamation-circle-fill");
      return;
    }
    if (state.platePreviewUrl) URL.revokeObjectURL(state.platePreviewUrl);
    state.selectedPlateFile = file;
    state.platePreviewUrl = URL.createObjectURL(file);
    previewImg.src = state.platePreviewUrl;
    previewWrap.classList.remove("d-none");
    dropzone.classList.add("d-none");
  };

  dropzone.addEventListener("click", () => {
    if (!requireProfilePermission("analyze meal photos")) return;
    input.click();
  });
  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    setFile(e.dataTransfer.files?.[0]);
  });
  input.addEventListener("change", (e) => setFile(e.target.files?.[0]));

  clearBtn?.addEventListener("click", () => {
    if (state.platePreviewUrl) URL.revokeObjectURL(state.platePreviewUrl);
    state.selectedPlateFile = null;
    state.platePreviewUrl = null;
    input.value = "";
    previewWrap.classList.add("d-none");
    dropzone.classList.remove("d-none");
  });

  document.getElementById("analyzePlateBtn").addEventListener("click", async () => {
    if (!requireProfilePermission("estimate meal macros")) return;
    if (!state.selectedPlateFile) {
      showToast("Upload a meal photo first", "bi-camera-fill");
      return;
    }
    beam.classList.add("scanning");
    try {
      const response = await callAnalyzePlateBackend(state.selectedPlateFile);
      if (!response) showToast("Deploy Cloud Run Gemini API to activate live macro analysis", "bi-plug-fill");
    } finally {
      beam.classList.remove("scanning");
    }
  });

  document.getElementById("logPlateBtn").addEventListener("click", async () => {
    if (!requireProfilePermission("log analyzed meals") || !state.pendingPlateMeal) return;
    await addMealToCloud(state.uid, { ...state.pendingPlateMeal, source: "photo" });
    state.pendingPlateMeal = null;
    switchTab("tab-dashboard");
    showToast("Plate meal logged to Firestore", "bi-check2-circle");
  });
}

function initVoiceLogger() {
  const micBtn = document.getElementById("voiceMicBtn");
  const wave = document.getElementById("voiceWaveBars");
  const timerEl = document.getElementById("voiceTimerDisplay");
  const statusEl = document.getElementById("voiceStatusText");
  const ring = document.getElementById("voiceRingProgress");
  const maxDash = 415;

  let mediaRecorder = null;
  let audioChunks = [];

  const resetMicUI = () => {
    clearInterval(state.recordInterval);
    state.recording = false;
    state.recordSecondsLeft = 15;
    micBtn.classList.remove("recording");
    micBtn.innerHTML = `<i class="bi bi-mic-fill"></i>`;
    wave.classList.remove("active");
    ring.style.strokeDashoffset = "0";
    timerEl.textContent = "00:15";
    statusEl.textContent = "Tap to speak — 15-second free-tier clip cap";
  };

  const stopRecording = () => {
    resetMicUI();
    if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
  };

  micBtn.addEventListener("click", async () => {
    if (!requireProfilePermission("record voice meal logs")) return;
    if (state.recording) {
      stopRecording();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      showToast("Microphone requires HTTPS or localhost", "bi-mic-mute-fill");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      audioChunks = [];
      mediaRecorder = new MediaRecorder(stream);
      mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) audioChunks.push(e.data);
      };
      mediaRecorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(audioChunks, { type: mediaRecorder.mimeType || "audio/webm" });
        const response = await callLogVoiceBackend(blob);
        if (!response) showToast("Deploy Cloud Run Speech API to transcribe voice logs", "bi-plug-fill");
      };

      mediaRecorder.start();
      state.recording = true;
      state.recordSecondsLeft = 15;
      micBtn.classList.add("recording");
      micBtn.innerHTML = `<i class="bi bi-stop-fill"></i>`;
      wave.classList.add("active");
      statusEl.textContent = "Listening... tap stop when finished";

      state.recordInterval = setInterval(() => {
        state.recordSecondsLeft -= 1;
        timerEl.textContent = `00:${String(state.recordSecondsLeft).padStart(2, "0")}`;
        ring.style.strokeDashoffset = `${maxDash * (1 - state.recordSecondsLeft / 15)}`;
        if (state.recordSecondsLeft <= 0) stopRecording();
      }, 1000);
    } catch {
      showToast("Microphone access was denied", "bi-mic-mute-fill");
      resetMicUI();
    }
  });

  document.getElementById("saveVoiceBtn").addEventListener("click", async () => {
    if (!requireProfilePermission("save voice meals") || !state.pendingVoiceItems.length) return;
    await Promise.all(state.pendingVoiceItems.map((item) => addMealToCloud(state.uid, { ...item, source: "voice" })));
    state.pendingVoiceItems = [];
    switchTab("tab-dashboard");
    showToast("Voice meal saved to Firestore", "bi-cloud-check-fill");
  });
}

/* ============================================================================
   SECTION 9: REFINED PROFILE STUDIO (CONNECTED TO FIREBASE)
   ============================================================================ */
function getInitials(name) {
  const parts = (name || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "";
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
  const w = parseOptionalNumber(document.getElementById("inputWeight").value, 20, 300);
  const h = parseOptionalNumber(document.getElementById("inputHeight").value, 80, 260);
  const valEl = document.getElementById("liveBmiValue");
  const tagEl = document.getElementById("liveBmiTag");
  const ptrEl = document.getElementById("bmiPointer");
  const rangeEl = document.getElementById("liveIdealRange");

  if (h !== null) {
    const hM = h / 100;
    rangeEl.textContent = `${Math.round(18.5 * hM * hM)}–${Math.round(24.9 * hM * hM)} kg`;
  } else {
    rangeEl.textContent = "Enter height";
  }

  if (w === null || h === null) {
    valEl.textContent = "--";
    tagEl.textContent = "Not set";
    tagEl.style.background = "var(--bg-card)";
    tagEl.style.color = "var(--text-muted)";
    ptrEl.classList.add("d-none");
    return;
  }

  const bmi = w / ((h / 100) ** 2);
  const meta = getBmiMeta(bmi);
  valEl.textContent = bmi.toFixed(1);
  tagEl.textContent = meta.label;
  tagEl.style.background = meta.bg;
  tagEl.style.color = meta.color;
  ptrEl.classList.remove("d-none");
  ptrEl.style.left = `${Math.min(96, Math.max(4, ((bmi - 15) / 20) * 100))}%`;
}

function syncProfileFormInputs() {
  const map = {
    inputDisplayName: state.displayName || "",
    inputWeight: state.weightKg ?? "",
    inputHeight: state.heightCm ?? "",
    inputCalGoal: state.calGoal ?? "",
    inputWaterGoal: state.waterGoalMl ?? "",
  };
  Object.entries(map).forEach(([id, val]) => {
    const el = document.getElementById(id);
    if (el) el.value = val;
  });

  document.querySelectorAll(".goal-preset-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.preset === state.goalPreset);
  });

  updateLiveBmiPreview();
}

function syncProfileIdentityUI() {
  const signedIn = hasProfilePermission();
  const initials = getInitials(state.displayName || state.email);
  const avatarInner = signedIn && initials ? escapeHtml(initials) : `<i class="bi bi-person-fill"></i>`;
  const dotClass = signedIn ? "avatar-status-dot" : "avatar-status-dot status-offline";

  const sidebarAvatar = document.getElementById("sidebarAvatar");
  if (sidebarAvatar) sidebarAvatar.innerHTML = `${avatarInner}<span class="${dotClass}"></span>`;

  const profilePreview = document.getElementById("profileAvatarPreview");
  if (profilePreview) profilePreview.innerHTML = `${avatarInner}<span class="${dotClass}"></span>`;

  const mobAvatar = document.getElementById("mobileAvatar");
  if (mobAvatar) mobAvatar.innerHTML = avatarInner;

  const sideName = document.getElementById("sidebarProfileName");
  const sideMeta = document.getElementById("sidebarProfileMeta");
  if (sideName) sideName.textContent = signedIn ? state.displayName || "Member" : "Visitor";

  if (sideMeta) {
    if (!signedIn) {
      sideMeta.textContent = "Create profile to sync";
    } else if (state.weightKg && state.heightCm) {
      const bmi = (state.weightKg / ((state.heightCm / 100) ** 2)).toFixed(1);
      sideMeta.textContent = state.calGoal ? `BMI ${bmi} · ${state.calGoal.toLocaleString()} kcal` : `BMI ${bmi}`;
    } else {
      sideMeta.textContent = state.email || "Tap to add metrics";
    }
  }

  const emailEl = document.getElementById("profileEmailText");
  const consentEl = document.getElementById("profileConsentStatus");
  if (emailEl) emailEl.textContent = state.email || "Not signed in";
  if (consentEl) {
    consentEl.textContent = state.consentAccepted
      ? "Data consent granted · Private Firestore sync"
      : "Consent required";
  }
}

function syncAllergyChipsUI() {
  document.querySelectorAll(".allergy-chip[data-allergen]").forEach((chip) => {
    chip.classList.toggle("active", state.allergens.has(chip.dataset.allergen));
  });
}

function initProfileStudio() {
  const profileModalEl = document.getElementById("profileModal");
  const nameInput = document.getElementById("inputDisplayName");
  const weightInput = document.getElementById("inputWeight");
  const heightInput = document.getElementById("inputHeight");
  const calInput = document.getElementById("inputCalGoal");
  const waterInput = document.getElementById("inputWaterGoal");

  // Intercept Profile Modal for Visitors -> Open Permission & Email Consent Gate instead
  profileModalEl?.addEventListener("show.bs.modal", (e) => {
    if (!requireProfilePermission("manage your health profile and BMI", true)) {
      e.preventDefault();
      return;
    }
    syncProfileFormInputs();
    syncProfileIdentityUI();
    syncAllergyChipsUI();
  });

  nameInput?.addEventListener("input", () => {
    const initials = getInitials(nameInput.value);
    const preview = document.getElementById("profileAvatarPreview");
    if (preview) {
      preview.innerHTML = `${initials ? escapeHtml(initials) : `<i class="bi bi-person-fill"></i>`}<span class="avatar-status-dot"></span>`;
    }
  });

  [weightInput, heightInput].forEach((el) => el?.addEventListener("input", updateLiveBmiPreview));

  // Smart Calorie & Hydration Presets (Uses user's real weight or prompts if empty)
  document.querySelectorAll(".goal-preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const w = parseOptionalNumber(weightInput.value, 20, 300);
      if (w === null) {
        showToast("Enter your weight first to calculate target presets", "bi-info-circle-fill");
        weightInput.focus();
        return;
      }

      document.querySelectorAll(".goal-preset-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.goalPreset = btn.dataset.preset;

      const baseKcal = Math.round((w * 31) / 50) * 50;
      const delta = state.goalPreset === "cut" ? -350 : state.goalPreset === "gain" ? 300 : 0;
      calInput.value = Math.max(1200, baseKcal + delta);
      waterInput.value = Math.round((w * 35) / 250) * 250;
    });
  });

  document.querySelectorAll(".theme-seg-btn[data-theme-choice]").forEach((btn) => {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice));
  });

  // Two-Way Allergen Sync (Permission-Gated)
  document.querySelectorAll(".allergy-chip[data-allergen]").forEach((chip) => {
    chip.addEventListener("click", async () => {
      if (!requireProfilePermission("save your allergen watchlist")) return;

      const key = chip.dataset.allergen;
      if (state.allergens.has(key)) state.allergens.delete(key);
      else state.allergens.add(key);
      syncAllergyChipsUI();

      if (chip.closest("#allergyChips") && state.uid) {
        await saveProfileToCloud(state.uid, {
          displayName: state.displayName,
          email: state.email,
          weightKg: state.weightKg,
          heightCm: state.heightCm,
          calGoal: state.calGoal,
          waterGoalMl: state.waterGoalMl,
          goalPreset: state.goalPreset,
          allergies: [...state.allergens],
        });
      }
    });
  });

  // Sign Out
  document.getElementById("profileSignOutBtn")?.addEventListener("click", async () => {
    await disconnectAccount();
    getModalInstance("profileModal")?.hide();
    showToast("Signed out — browsing in Visitor mode", "bi-box-arrow-right");
  });

  // Save Refined Profile to Firebase
  document.getElementById("saveProfileBtn")?.addEventListener("click", async () => {
    if (!requireProfilePermission("save your health profile")) return;

    const cleanName = nameInput.value.trim().slice(0, 40);
    if (!cleanName) {
      showToast("Please enter your display name", "bi-exclamation-circle-fill");
      nameInput.focus();
      return;
    }

    const saveBtn = document.getElementById("saveProfileBtn");
    saveBtn.disabled = true;

    try {
      await saveProfileToCloud(state.uid, {
        displayName: cleanName,
        email: state.email,
        weightKg: parseOptionalNumber(weightInput.value, 20, 300),
        heightCm: parseOptionalNumber(heightInput.value, 80, 260),
        calGoal: parseOptionalNumber(calInput.value, 500, 10000),
        waterGoalMl: parseOptionalNumber(waterInput.value, 500, 10000),
        goalPreset: state.goalPreset || "maintain",
        allergies: [...state.allergens],
      });

      getModalInstance("profileModal")?.hide();
      showToast("Profile & BMI synced to Firebase", "bi-person-check-fill");
    } catch (err) {
      console.error("Save profile error:", err);
      showToast("Could not save profile — check Firestore rules", "bi-exclamation-triangle-fill");
    } finally {
      saveBtn.disabled = false;
    }
  });
}

/* ============================================================================
   SECTION 10: BOOTSTRAP
   ============================================================================ */
document.addEventListener("DOMContentLoaded", () => {
  initTheme();
  failsafeTimer = window.setTimeout(() => hidePageSkeleton(), SKEL_FAILSAFE_MS);
  initIntroScreens({ onThemeToggle: toggleTheme });
  initTabs();
  initAuthConsentModal();
  initDashboardControls();
  initLabelScanner();
  initPlateAnalyzer();
  initVoiceLogger();
  initProfileStudio();
  renderDashboardKPIs();
  initFirebaseCloudSync();
});