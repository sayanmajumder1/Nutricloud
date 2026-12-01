/**
 * NutriCloud — Firebase Initialization, Auth & JWT Token Provider
 * Paste your Firebase Web App credentials into firebaseConfig below.
 */

import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  signInAnonymously,
  signInWithPopup,
  linkWithPopup,
  signOut,
  onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";

// =========================================================================
// ADD YOUR FIREBASE WEB APP CONFIG HERE (Firebase Console -> Project Settings)
// =========================================================================
export const firebaseConfig = {
  apiKey: "",
  authDomain: "",
  projectId: "",
  storageBucket: "",
  messagingSenderId: "",
  appId: "",
  measurementId: "",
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

/**
 * Starts listening to Firebase Auth state.
 * Auto-signs in anonymously on first visit so Firestore works immediately
 * without forcing a login wall.
 */
export function initAuthSession(onUserReady) {
  if (!auth) {
    console.info("NutriCloud: Firebase config is blank — running in Local Preview mode.");
    onUserReady(null);
    return () => {};
  }

  return onAuthStateChanged(auth, async (user) => {
    if (!user) {
      try {
        await signInAnonymously(auth);
      } catch (err) {
        console.error("Anonymous sign-in failed:", err);
        onUserReady(null);
      }
      return;
    }
    onUserReady(user);
  });
}

/**
 * Upgrades an anonymous session to Google Sign-In (preserving existing logs),
 * or signs directly into an existing Google account if already linked.
 */
export async function connectGoogleAccount() {
  if (!auth) {
    throw new Error("Firebase is not configured yet.");
  }

  const currentUser = auth.currentUser;
  if (currentUser && currentUser.isAnonymous) {
    try {
      const result = await linkWithPopup(currentUser, googleProvider);
      return result.user;
    } catch (err) {
      if (err.code === "auth/credential-already-in-use") {
        const result = await signInWithPopup(auth, googleProvider);
        return result.user;
      }
      throw err;
    }
  }

  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

/**
 * Signs out the current user (triggers a fresh anonymous session).
 */
export async function disconnectAccount() {
  if (!auth) return;
  await signOut(auth);
}

/**
 * Returns a fresh Firebase JWT ID token for Authorization: Bearer headers
 * when calling Cloud Run /api/* endpoints.
 */
export async function getAuthIdToken() {
  if (!auth || !auth.currentUser) return "";
  return auth.currentUser.getIdToken();
}