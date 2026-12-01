/**
 * NutriCloud — Cloud Firestore Real-Time Dashboard & Profile Sync
 */

import {
  doc,
  collection,
  setDoc,
  addDoc,
  deleteDoc,
  query,
  orderBy,
  limit,
  onSnapshot,
  serverTimestamp,
  increment,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { db, isFirebaseConfigured } from "./firebase-config.js";

/**
 * Returns local calendar date formatted as YYYY-MM-DD (e.g., 2026-12-01).
 */
export function getTodayDateKey(dateObj = new Date()) {
  const year = dateObj.getFullYear();
  const month = String(dateObj.getMonth() + 1).padStart(2, "0");
  const day = String(dateObj.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Attaches real-time Firestore listeners for:
 * 1. User profile & BMI goals
 * 2. Today's water & calorie summary
 * 3. Today's individual meal entries
 * 4. Last 9 daily log summaries for the Bento pill-bar chart
 *
 * Returns a single cleanup function to detach all listeners cleanly.
 */
export function subscribeDashboard(uid, callbacks = {}) {
  if (!isFirebaseConfigured || !db || !uid) {
    return () => {};
  }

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

  const unsubProfile = onSnapshot(
    profileRef,
    (snap) => {
      if (snap.exists() && callbacks.onProfile) {
        callbacks.onProfile(snap.data());
      }
    },
    (err) => console.error("Profile sync error:", err)
  );

  const unsubToday = onSnapshot(
    todayLogRef,
    (snap) => {
      if (callbacks.onTodaySummary) {
        callbacks.onTodaySummary(
          snap.exists() ? snap.data() : { date: todayKey, water_ml: 0, total_calories: 0 }
        );
      }
    },
    (err) => console.error("Daily summary sync error:", err)
  );

  const unsubEntries = onSnapshot(
    entriesQuery,
    (snapshot) => {
      const meals = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
      if (callbacks.onMeals) {
        callbacks.onMeals(meals);
      }
    },
    (err) => console.error("Meal entries sync error:", err)
  );

  const unsubHistory = onSnapshot(
    historyQuery,
    (snapshot) => {
      const days = snapshot.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .reverse(); // Chronological left-to-right for the Bento bar chart
      if (callbacks.onWeeklyHistory) {
        callbacks.onWeeklyHistory(days);
      }
    },
    (err) => console.error("Weekly history sync error:", err)
  );

  return () => {
    unsubProfile();
    unsubToday();
    unsubEntries();
    unsubHistory();
  };
}

/**
 * Saves profile name, body metrics, calorie/water targets, and allergen watchlist.
 */
export async function saveProfileToCloud(uid, profile) {
  if (!isFirebaseConfigured || !db || !uid) return;

  const profileRef = doc(db, "users", uid, "profile", "metrics");
  await setDoc(
    profileRef,
    {
      displayName: profile.displayName || "Guest Member",
      weight_kg: Number(profile.weightKg) || 68,
      height_cm: Number(profile.heightCm) || 173,
      daily_calorie_goal: Number(profile.calGoal) || 2200,
      water_goal_ml: Number(profile.waterGoalMl) || 2500,
      goal_preset: profile.goalPreset || "maintain",
      allergies: Array.isArray(profile.allergies) ? profile.allergies : [],
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}

/**
 * Updates today's water intake in Firestore (clamped between 0 and 15,000 ml).
 */
export async function saveWaterToCloud(uid, waterMl, dateKey = getTodayDateKey()) {
  if (!isFirebaseConfigured || !db || !uid) return;

  const safeWater = Math.max(0, Math.min(15000, Number(waterMl) || 0));
  const dayRef = doc(db, "users", uid, "daily_logs", dateKey);
  await setDoc(
    dayRef,
    {
      date: dateKey,
      water_ml: safeWater,
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}

/**
 * Adds a meal entry (manual, photo, or voice) and atomically updates today's calorie total.
 */
export async function addMealToCloud(uid, meal, dateKey = getTodayDateKey()) {
  if (!isFirebaseConfigured || !db || !uid) return null;

  const kcal = Math.max(0, Number(meal.kcal) || 0);
  const dayRef = doc(db, "users", uid, "daily_logs", dateKey);
  const entriesRef = collection(dayRef, "entries");

  const entryDoc = await addDoc(entriesRef, {
    name: String(meal.name || "Meal").slice(0, 160),
    kcal,
    protein: Math.max(0, Number(meal.protein) || 0),
    carbs: Math.max(0, Number(meal.carbs) || 0),
    fat: Math.max(0, Number(meal.fat) || 0),
    source: ["manual", "photo", "voice"].includes(meal.source) ? meal.source : "manual",
    swaps: Array.isArray(meal.swaps) ? meal.swaps : [],
    createdAt: serverTimestamp(),
  });

  await setDoc(
    dayRef,
    {
      date: dateKey,
      total_calories: increment(kcal),
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );

  return entryDoc.id;
}

/**
 * Deletes a logged meal entry and subtracts its calories from the daily total.
 */
export async function deleteMealFromCloud(uid, entryId, kcal = 0, dateKey = getTodayDateKey()) {
  if (!isFirebaseConfigured || !db || !uid || !entryId) return;

  const dayRef = doc(db, "users", uid, "daily_logs", dateKey);
  const entryRef = doc(dayRef, "entries", String(entryId));

  await deleteDoc(entryRef);
  await setDoc(
    dayRef,
    {
      date: dateKey,
      total_calories: increment(-Math.max(0, Number(kcal) || 0)),
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}