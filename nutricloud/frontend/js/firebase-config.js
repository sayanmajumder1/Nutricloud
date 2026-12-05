/**
 * NutriCloud — Firebase Initialization, Auth & JWT Token Provider
 * Paste your Firebase Web App credentials into firebaseConfig below.
 */

import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  updateProfile,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";

// =========================================================================
// ADD YOUR FIREBASE WEB APP CONFIG HERE (Firebase Console -> Project Settings)
// =========================================================================
export const firebaseConfig = {
    apiKey: "AIzaSyC6ZAHPoGEM5OwXsU2sZjBBqHz6IYoJ8z0",
    authDomain: "nutricloud-431c2.firebaseapp.com",
    projectId: "nutricloud-431c2",
    storageBucket: "nutricloud-431c2.firebasestorage.app",
    messagingSenderId: "615368301521",
    appId: "1:615368301521:web:45bb0eaba5d333823c9ef0",
    measurementId: "G-50DM0W8Q5B"
};

export const isFirebaseConfigured = Boolean(
  firebaseConfig.apiKey &&
  firebaseConfig.authDomain &&
  firebaseConfig.projectId &&
  firebaseConfig.appId
);

export const app = isFirebaseConfigured ? initializeApp(firebaseConfig) : null;
export const auth = app ? getAuth(app) : null;
export const db = app ? getFirestore(app) : null;

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });


/* ============================================================================
   1-HOUR SESSION EXPIRATION MANAGER
   ============================================================================ */
export const SESSION_DURATION_MS = 60 * 60 * 1000; // 1 hour (3,600,000 ms)
const SESSION_EXPIRY_KEY = "nutricloud-session-expires-at";

let expiryTimerId = null;
let isExpiring = false;

function clearExpiryTimer() {
  if (expiryTimerId !== null) {
    clearTimeout(expiryTimerId);
    expiryTimerId = null;
  }
}

function setSessionWindow() {
  const expiresAt = Date.now() + SESSION_DURATION_MS;
  localStorage.setItem(SESSION_EXPIRY_KEY, String(expiresAt));
  return expiresAt;
}

function clearSessionStorage() {
  clearExpiryTimer();
  localStorage.removeItem(SESSION_EXPIRY_KEY);
}

/**
 * Returns remaining milliseconds for the active session.
 * Falls back to Firebase's lastSignInTime if localStorage was cleared manually.
 */
export function getRemainingSessionMs(user = auth?.currentUser) {
  if (!user) return 0;

  const stored = Number(localStorage.getItem(SESSION_EXPIRY_KEY));
  if (Number.isFinite(stored) && stored > 0) {
    return Math.max(0, stored - Date.now());
  }

  const lastSignInMs = Date.parse(user.metadata?.lastSignInTime || "");
  if (Number.isFinite(lastSignInMs) && lastSignInMs > 0) {
    const derivedExpiry = lastSignInMs + SESSION_DURATION_MS;
    if (derivedExpiry > Date.now()) {
      localStorage.setItem(SESSION_EXPIRY_KEY, String(derivedExpiry));
      return derivedExpiry - Date.now();
    }
    return 0;
  }

  return 0;
}

async function expireSessionNow(onSessionExpired) {
  if (isExpiring) return;
  isExpiring = true;
  clearSessionStorage();

  try {
    if (auth?.currentUser) {
      await signOut(auth);
    }
  } catch (err) {
    console.error("NutriCloud auto-logout error:", err);
  } finally {
    isExpiring = false;
    onSessionExpired?.();
  }
}







/**
 * Listens for Firebase Auth state changes without forcing silent anonymous accounts.
 * Visitors remain `null` until they create or sign into an email profile.
 */
export function initAuthSession(onUserChange, onSessionExpired) {
  if (!auth) {
    onUserChange(null);
    return () => {};
  }

  const enforceCurrentSession = () => {
    const activeUser = auth.currentUser;
    if (!activeUser) {
      clearExpiryTimer();
      return;
    }

    const remainingMs = getRemainingSessionMs(activeUser);
    if (remainingMs <= 0) {
      expireSessionNow(onSessionExpired);
      return;
    }

    clearExpiryTimer();
    expiryTimerId = setTimeout(() => {
      expireSessionNow(onSessionExpired);
    }, remainingMs);
  };

  const handleVisibilityOrFocus = () => {
    if (document.visibilityState === "visible") {
      enforceCurrentSession();
    }
  };

  const handleStorageSync = (e) => {
    if (e.key === SESSION_EXPIRY_KEY && !e.newValue && auth.currentUser) {
      expireSessionNow(onSessionExpired);
    }
  };

  document.addEventListener("visibilitychange", handleVisibilityOrFocus);
  window.addEventListener("focus", enforceCurrentSession);
  window.addEventListener("storage", handleStorageSync);

  const unsubscribeAuth = onAuthStateChanged(auth, (user) => {
    if (!user) {
      clearSessionStorage();
      onUserChange(null);
      return;
    }

    const remainingMs = getRemainingSessionMs(user);
    if (remainingMs <= 0) {
      // Session already expired while browser/tab was closed -> logout immediately
      expireSessionNow(onSessionExpired);
      onUserChange(null);
      return;
    }

    enforceCurrentSession();
    onUserChange(user);
  });

  return () => {
    unsubscribeAuth();
    clearExpiryTimer();
    document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
    window.removeEventListener("focus", enforceCurrentSession);
    window.removeEventListener("storage", handleStorageSync);
  };
}

/**
 * Creates a new Firebase profile using Email & Password and sets Display Name.
 */
export async function registerWithEmail(email, password, displayName = "") {
  if (!auth) throw new Error("Firebase is not configured.");
  setSessionWindow(); // Set before auth call so onAuthStateChanged sees fresh session
  try {
    const credential = await createUserWithEmailAndPassword(auth, email.trim(), password);
    const cleanName = displayName.trim().slice(0, 40);
    if (cleanName) {
      await updateProfile(credential.user, { displayName: cleanName });
    }
    setSessionWindow();
    return credential.user;
  } catch (err) {
    clearSessionStorage();
    throw err;
  }
}

/**
 * Signs into an existing Firebase account using Email & Password.
 */
export async function loginWithEmail(email, password) {
  if (!auth) throw new Error("Firebase is not configured.");
  setSessionWindow();
  try {
    const credential = await signInWithEmailAndPassword(auth, email.trim(), password);
    setSessionWindow();
    return credential.user;
  } catch (err) {
    clearSessionStorage();
    throw err;
  }
}

/**
 * Signs in or creates a profile using the user's Google Email account.
 */
export async function connectGoogleAccount() {
  if (!auth) throw new Error("Firebase is not configured.");
  setSessionWindow();
  try {
    const result = await signInWithPopup(auth, googleProvider);
    setSessionWindow();
    return result.user;
  } catch (err) {
    clearSessionStorage();
    throw err;
  }
}

/**
 * Signs out the active user and returns them to Visitor browse mode.
 */
export async function disconnectAccount() {
  clearSessionStorage();
  if (!auth) return;
  await signOut(auth);
}
/**
 * Returns a fresh Firebase JWT ID token for Authorization: Bearer headers.
 */
export async function getAuthIdToken() {
  if (!auth || !auth.currentUser) return "";
  if (getRemainingSessionMs(auth.currentUser) <= 0) {
    await disconnectAccount();
    return "";
  }
  return auth.currentUser.getIdToken();
}