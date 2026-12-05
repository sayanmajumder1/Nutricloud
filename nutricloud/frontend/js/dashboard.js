/**
 * ============================================================================
 * NutriCloud — Cloud Firestore Dashboard & Profile Data Layer
 * Path: frontend/js/dashboard.js
 * ============================================================================
 */

import {
  doc,
  collection,
  getDoc,
  setDoc,
  query,
  orderBy,
  limit,
  onSnapshot,
  runTransaction,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { db, isFirebaseConfigured } from "./firebase-config.js";

const ALLOWED_SOURCES = new Set(["manual", "photo", "voice"]);
const ALLOWED_PRESETS = new Set(["cut", "maintain", "gain"]);
const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function clampNumber(value, min, max, fallback = null) {
  if (value === null || value === undefined || value === "") return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

export function getTodayDateKey(dateObj = new Date()) {
  const year = dateObj.getFullYear();
  const month = String(dateObj.getMonth() + 1).padStart(2, "0");
  const day = String(dateObj.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function resolveDateKey(dateKey) {
  return DATE_KEY_PATTERN.test(String(dateKey || "")) ? dateKey : getTodayDateKey();
}

function isCloudReady(uid) {
  return Boolean(isFirebaseConfigured && db && uid);
}

/**
 * Attaches real-time Firestore listeners for an authenticated user.
 */
export function subscribeDashboard(uid, callbacks = {}) {
  if (!isCloudReady(uid)) return () => {};

  const todayKey = getTodayDateKey();
  const profileRef = doc(db, "users", uid, "profile", "metrics");
  const todayLogRef = doc(db, "users", uid, "daily_logs", todayKey);

  const entriesQuery = query(
    collection(db, "users", uid, "daily_logs", todayKey, "entries"),
    orderBy("createdAt", "desc")
  );

  const historyQuery = query(
    collection(db, "users", uid, "daily_logs"),
    orderBy("date", "desc"),
    limit(9)
  );

  const handleError = (scope) => (err) => {
    console.error(`NutriCloud Firestore [${scope}] error:`, err);
    callbacks.onError?.(scope, err);
  };

  const unsubProfile = onSnapshot(
    profileRef,
    (snap) => {
      callbacks.onProfile?.(snap.exists() ? snap.data() : null);
    },
    handleError("profile")
  );

  const unsubToday = onSnapshot(
    todayLogRef,
    (snap) => {
      callbacks.onTodaySummary?.(
        snap.exists()
          ? snap.data()
          : { date: todayKey, water_ml: 0, total_calories: 0 }
      );
    },
    handleError("todaySummary")
  );

  const unsubEntries = onSnapshot(
    entriesQuery,
    (snapshot) => {
      const meals = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
      callbacks.onMeals?.(meals);
    },
    handleError("mealEntries")
  );

  const unsubHistory = onSnapshot(
    historyQuery,
    (snapshot) => {
      const days = snapshot.docs.map((d) => ({ id: d.id, ...d.data() })).reverse();
      callbacks.onWeeklyHistory?.(days);
    },
    handleError("weeklyHistory")
  );

  return () => {
    unsubProfile();
    unsubToday();
    unsubEntries();
    unsubHistory();
  };
}

/**
 * Creates or updates the user's consent record and email profile immediately
 * after granting permission on the onboarding gate.
 */
export async function saveConsentProfileToCloud(uid, { email, displayName }) {
  if (!isCloudReady(uid)) return;

  const profileRef = doc(db, "users", uid, "profile", "metrics");
  const snap = await getDoc(profileRef);
  const existing = snap.exists() ? snap.data() : {};

  const cleanName = String(displayName || existing.displayName || email?.split("@")[0] || "Member")
    .trim()
    .slice(0, 40);

  await setDoc(
    profileRef,
    {
      displayName: cleanName,
      email: String(email || existing.email || "").trim().slice(0, 120),
      consentAccepted: true,
      consentAcceptedAt: existing.consentAcceptedAt || serverTimestamp(),
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}

/**
 * Saves user profile details, body metrics, targets, allergens, and appends
 * today's real weight entry to `weight_history` (up to 30 entries) for the Weight Card spline.
 */
export async function saveProfileToCloud(uid, profile = {}) {
  if (!isCloudReady(uid)) return;

  const profileRef = doc(db, "users", uid, "profile", "metrics");
  const snap = await getDoc(profileRef);
  const existing = snap.exists() ? snap.data() : {};

  const weightKg = clampNumber(profile.weightKg, 20, 300, null);
  const heightCm = clampNumber(profile.heightCm, 80, 260, null);
  const calGoal = clampNumber(profile.calGoal, 500, 10000, null);
  const waterGoalMl = clampNumber(profile.waterGoalMl, 500, 10000, null);
  const cleanName = String(profile.displayName || existing.displayName || "Member").trim().slice(0, 40) || "Member";
  const cleanEmail = String(profile.email || existing.email || "").trim().slice(0, 120);
  const cleanAllergies = Array.isArray(profile.allergies)
    ? [...new Set(profile.allergies.map((a) => String(a).trim()).filter(Boolean))].slice(0, 20)
    : [];

  // Maintain real weight history without fabricated points
  const todayKey = getTodayDateKey();
  let weightHistory = Array.isArray(existing.weight_history) ? [...existing.weight_history] : [];
  if (weightKg !== null) {
    const idx = weightHistory.findIndex((item) => item.date === todayKey);
    if (idx >= 0) weightHistory[idx] = { date: todayKey, weight_kg: weightKg };
    else weightHistory.push({ date: todayKey, weight_kg: weightKg });
    weightHistory = weightHistory.slice(-30);
  }

  await setDoc(
    profileRef,
    {
      displayName: cleanName,
      email: cleanEmail,
      consentAccepted: true,
      weight_kg: weightKg,
      height_cm: heightCm,
      daily_calorie_goal: calGoal,
      water_goal_ml: waterGoalMl,
      goal_preset: ALLOWED_PRESETS.has(profile.goalPreset) ? profile.goalPreset : "maintain",
      allergies: cleanAllergies,
      weight_history: weightHistory,
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}

/**
 * Updates water intake for the given day (0..15,000 ml).
 */
export async function saveWaterToCloud(uid, waterMl, dateKey = getTodayDateKey()) {
  if (!isCloudReady(uid)) return;

  const safeDate = resolveDateKey(dateKey);
  const safeWater = clampNumber(waterMl, 0, 15000, 0);
  const dayRef = doc(db, "users", uid, "daily_logs", safeDate);

  await setDoc(
    dayRef,
    {
      date: safeDate,
      water_ml: safeWater,
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}

/**
 * Atomically logs a meal entry and increments daily total_calories.
 */
export async function addMealToCloud(uid, meal = {}, dateKey = getTodayDateKey()) {
  if (!isCloudReady(uid)) return null;

  const safeDate = resolveDateKey(dateKey);
  const cleanName = String(meal.name || "Meal").trim().slice(0, 160) || "Meal";
  const kcal = clampNumber(meal.kcal, 0, 10000, 0);
  const protein = clampNumber(meal.protein, 0, 1000, 0);
  const carbs = clampNumber(meal.carbs, 0, 1000, 0);
  const fat = clampNumber(meal.fat, 0, 1000, 0);
  const source = ALLOWED_SOURCES.has(meal.source) ? meal.source : "manual";
  const swaps = Array.isArray(meal.swaps)
    ? meal.swaps.map((s) => String(s).trim()).filter(Boolean).slice(0, 5)
    : [];

  const dayRef = doc(db, "users", uid, "daily_logs", safeDate);
  const newEntryRef = doc(collection(dayRef, "entries"));

  await runTransaction(db, async (transaction) => {
    const daySnap = await transaction.get(dayRef);
    const currentTotal = daySnap.exists()
      ? clampNumber(daySnap.data().total_calories, 0, 25000, 0)
      : 0;
    const nextTotal = clampNumber(currentTotal + kcal, 0, 25000, currentTotal);

    transaction.set(newEntryRef, {
      name: cleanName,
      kcal,
      protein,
      carbs,
      fat,
      source,
      swaps,
      createdAt: serverTimestamp(),
    });

    transaction.set(
      dayRef,
      {
        date: safeDate,
        total_calories: nextTotal,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
  });

  return newEntryRef.id;
}

/**
 * Atomically deletes a meal entry and updates daily total_calories safely.
 */
export async function deleteMealFromCloud(uid, entryId, fallbackKcal = 0, dateKey = getTodayDateKey()) {
  if (!isCloudReady(uid) || !entryId) return;

  const safeDate = resolveDateKey(dateKey);
  const dayRef = doc(db, "users", uid, "daily_logs", safeDate);
  const entryRef = doc(dayRef, "entries", String(entryId));

  await runTransaction(db, async (transaction) => {
    const [daySnap, entrySnap] = await Promise.all([
      transaction.get(dayRef),
      transaction.get(entryRef),
    ]);

    if (!entrySnap.exists()) return;

    const storedKcal = clampNumber(entrySnap.data().kcal, 0, 10000, clampNumber(fallbackKcal, 0, 10000, 0));
    const currentTotal = daySnap.exists()
      ? clampNumber(daySnap.data().total_calories, 0, 25000, 0)
      : 0;
    const nextTotal = Math.max(0, currentTotal - storedKcal);

    transaction.delete(entryRef);

    if (daySnap.exists()) {
      transaction.set(
        dayRef,
        {
          date: safeDate,
          total_calories: nextTotal,
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
    }
  });
}