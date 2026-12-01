# Nutricloud
NutriCloud is a serverless, AI-powered health and nutrition web application built to run entirely within Google Cloud Platform’s free tier. It replaces manual calorie counting and tedious label reading with four connected, real-time tools unified inside a responsive Light &amp; Dark Bento interface.
# NutriCloud — Cloud Health & Nutrition Suite

![Google Cloud](https://img.shields.io/badge/Google%20Cloud-Always%20Free-4285F4?style=flat-square&logo=googlecloud&logoColor=white)
![Firebase](https://img.shields.io/badge/Firebase-Hosting%20%26%20Firestore-FFCA28?style=flat-square&logo=firebase&logoColor=black)
![FastAPI](https://img.shields.io/badge/FastAPI-Python%203.12-009688?style=flat-square&logo=fastapi&logoColor=white)
![Bootstrap](https://img.shields.io/badge/Bootstrap-5.3%20Bento%20UI-7952B3?style=flat-square&logo=bootstrap&logoColor=white)

**NutriCloud** is a serverless, cloud-synced health and nutrition web application built to run inside Google Cloud's **Always Free** tier. It combines a real-time hydration and calorie dashboard with three AI-powered nutrition tools—packaged food label OCR, meal photo macro estimation, and hands-free voice meal logging—wrapped in a responsive Light/Dark Bento interface.

---

## Core Features

### 1. Personal Hydration & Nutrition Dashboard
* **Interactive Bento Overview:** High-contrast Light & Dark UI featuring a 9-day selectable pill-bar intake chart, animated SVG calorie and hydration rings, macro breakdown bars, and a weight/BMI trend card.
* **One-Tap Cloud Sync:** `+250 ml` hydration buttons, quick manual meal logging, and a live meal feed synced across phone and desktop in real time via Cloud Firestore `onSnapshot`.
* **Responsive Profile & BMI Studio:** Two-column Bento modal on desktop and native slide-up bottom sheet on mobile with a live animated BMI spectrum gauge, smart calorie/water goal presets (*Fat Loss*, *Balanced*, *Lean Gain*), and two-way allergen sync.

### 2. Food Label & Allergen Scanner (`POST /api/scan-label`)
* **Rear-Camera Ingredient OCR:** Snap or upload packaged snack nutrition labels directly from mobile or desktop.
* **Traffic-Light Verdict:** Extracts text via **Cloud Vision AI (`TEXT_DETECTION`)**, checks against a curated red-flag additive dictionary (palm oil, hidden sugars, maltodextrin, artificial enhancers) plus your personal Firestore allergen watchlist, and returns **Green / Yellow / Red** warning badges alongside raw OCR text.

### 3. Meal Photo Macro Analyzer (`POST /api/analyze-meal`)
* **Home-Cooked Plate Analysis:** Drag-and-drop or photograph plates, bowls, and thalis that have no barcodes.
* **Structured AI Nutrition & Swaps:** Uses the **Gemini API (JSON mode)** to identify the dish, estimate calories, protein, carbs, and fat, suggest two practical healthier swaps, and log the meal straight to today's dashboard in one tap.

### 4. Voice Meal & Calorie Logger (`POST /api/log-voice`)
* **Hands-Free Logging:** Capture short spoken meal descriptions (e.g., *"Two rotis, one bowl of moong dal, and an apple"*) using the browser `MediaRecorder` API with a built-in **15-second cap** to protect free-tier quotas.
* **Transcribe → Parse → Confirm:** Transcribes audio via **Cloud Speech-to-Text**, parses items into structured calorie/macro entries via **Gemini**, and lets you review or remove items before saving to Firestore.

---

## System Architecture

NutriCloud uses a **Split-Path Serverless Architecture**:
1. **Direct Realtime Path:** Dashboard reads, hydration taps, profile updates, and confirmed meal writes go straight from the browser to **Cloud Firestore** under per-user security rules.
2. **Stateless AI Gateway:** Heavy AI operations pass through a single **FastAPI container on Cloud Run** behind Firebase Hosting's `/api/**` rewrite. Images and audio clips are processed strictly in RAM and discarded immediately—no Cloud Storage buckets required.

```text
┌─────────────────────────────────────────────────────────────┐
│        Frontend SPA (Firebase Hosting · Bootstrap 5)        │
│   [Dashboard]  [Label Scanner]  [Plate Analyzer]  [Voice]   │
└───────────────┬───────────────────────────────┬─────────────┘
                │ Direct SDK (onSnapshot)       │ HTTPS + Bearer JWT (/api/**)
                ▼                               ▼
┌───────────────────────────────┐ ┌───────────────────────────┐
│   Firebase Auth & Firestore   │ │  Cloud Run (FastAPI API)  │
│  • Anonymous + Google Sign-In │ │  • Firebase JWT Verify    │
│  • Per-user Security Rules    │ │  • Stateless RAM Buffers  │
└───────────────────────────────┘ └───┬─────────┬─────────┬───┘
                                      │         │         │
                     ┌────────────────┘         │         └────────────────┐
                     ▼                          ▼                          ▼
             ┌───────────────┐         ┌────────────────┐         ┌────────────────┐
             │ Cloud Vision  │         │ Speech-to-Text │         │   Gemini API   │
             │  (Label OCR)  │         │ (15s Audio)    │         │ (Macros/Parse) │
             └───────────────┘         └────────────────┘         └────────────────┘
```

---

## Tech Stack & Free-Tier Allowances

| Layer | Technology | Free-Tier Quota |
|---|---|---|
| **Frontend UI** | HTML5, Bootstrap 5.3, Custom CSS (Light/Dark), Vanilla JS (ESM) | Firebase Hosting: 10 GB storage, 360 MB/day transfer |
| **Auth & Database** | Firebase Auth (Anonymous + Google), Cloud Firestore | 1 GiB storage, 50K reads & 20K writes/day |
| **Backend API** | Python 3.12, FastAPI, Uvicorn, Docker on **Cloud Run** | 2M requests/month (`min-instances=0`) |
| **OCR Engine** | Google Cloud Vision AI (`TEXT_DETECTION`) | 1,000 units/month |
| **Voice Engine** | Google Cloud Speech-to-Text | 60 audio minutes/month |
| **AI Reasoning** | Gemini API (`gemini-2.5-flash` via Google AI Studio) | Free daily AI Studio tier |

---

## Repository Structure

```text
nutricloud/
├── README.md
├── firebase.json                 # Hosting config + /api/** Cloud Run rewrites
├── .firebaserc                   # Active Firebase / GCP project ID
├── firestore.rules               # Per-user security rules & field validation
├── firestore.indexes.json        # Firestore composite indexes
├── .env.example                  # Environment variable template
├── .gitignore
│
├── frontend/                     # Deployed to Firebase Hosting
│   ├── index.html                # Responsive 4-tab Bento UI + Profile bottom sheet
│   ├── css/
│   │   └── app.css               # Light/Dark tokens, Bento cards, rings & animations
│   └── js/
│       ├── main.js               # Theme switcher, tabs, Bento chart & Profile Studio
│       ├── firebase-config.js    # Firebase v13.4.0 Auth, Firestore & JWT helper
│       ├── dashboard.js          # Real-time Firestore listeners & cloud writes
│       ├── api-client.js         # Authenticated multipart fetch() client
│       ├── label-scanner.js      # Tab 2: Vision OCR UI controller
│       ├── plate-analyzer.js     # Tab 3: Gemini macro analyzer UI controller
│       └── voice-logger.js       # Tab 4: MediaRecorder + Speech-to-Text controller
│
└── backend/                      # Deployed to Google Cloud Run
    ├── Dockerfile                # python:3.12-slim + Uvicorn on ${PORT:-8080}
    ├── .dockerignore
    ├── requirements.txt
    └── app/
        ├── main.py               # FastAPI app, CORS, /health check, router mount
        ├── core/
        │   ├── config.py         # Typed Pydantic settings
        │   └── auth.py           # Firebase JWT verification dependency
        ├── schemas/
        │   └── nutrition.py      # Pydantic response models
        ├── api/
        │   └── routes.py         # /scan-label, /analyze-meal, /log-voice handlers
        ├── services/
        │   ├── vision_service.py # Cloud Vision OCR + red-flag & allergy matcher
        │   ├── speech_service.py # Speech-to-Text transcription helper
        │   └── gemini_service.py # Gemini plate macro & voice JSON parser
        └── data/
            └── red_flags.json    # Hidden sugar, palm oil & additive watchlist
```

---

## Firestore Data Model

```text
users/{uid}/
  ├── profile/metrics
  │     ├── displayName: string
  │     ├── weight_kg: number
  │     ├── height_cm: number
  │     ├── daily_calorie_goal: number
  │     ├── water_goal_ml: number
  │     ├── goal_preset: "cut" | "maintain" | "gain"
  │     └── allergies: string[]
  │
  └── daily_logs/{YYYY-MM-DD}/
        ├── date: string
        ├── water_ml: number
        ├── total_calories: number
        └── entries/{entryId}
              ├── name: string
              ├── kcal: number
              ├── protein: number
              ├── carbs: number
              ├── fat: number
              ├── source: "manual" | "photo" | "voice"
              ├── swaps: string[]
              └── createdAt: timestamp
```

---

## API Endpoints

All `/api/*` routes require a valid Firebase ID token in the `Authorization: Bearer <token>` header.

| Method | Endpoint | Input (`multipart/form-data`) | Response Summary |
|---|---|---|---|
| `GET` | `/health` | None | `{ "status": "ok" }` |
| `POST` | `/api/scan-label` | `file` (JPG/PNG, max 4 MB) | `{ status, flags[], raw_text }` |
| `POST` | `/api/analyze-meal` | `file` (JPG/PNG, max 4 MB) | `{ dish, kcal, protein, carbs, fat, swaps[] }` |
| `POST` | `/api/log-voice` | `audio` (WebM/WAV, max 15s) | `{ transcript, items[] }` |

---

## Getting Started

### 1. Local UI Preview (No Cloud Keys Needed)
The frontend runs in **Local Preview Mode** out of the box when `firebaseConfig` is left blank:
1. Open the repository in VS Code.
2. Launch `frontend/index.html` with **Live Server** (or run `python -m http.server 5500 --directory frontend`).
3. Test the Light/Dark switcher, responsive mobile bottom dock, slide-up Profile/BMI studio, and sample flows.

### 2. Configure Firebase
1. Create a project in the [Firebase Console](https://console.firebase.google.com/).
2. Enable **Authentication → Sign-in method → Anonymous** and **Google**.
3. Create a **Cloud Firestore** database in production mode.
4. Fill in the blank configuration placeholders:
   * `.firebaserc` → add your `projectId` under `"default"`.
   * `frontend/js/firebase-config.js` → paste your Web App credentials into `firebaseConfig`.
   * `firebase.json` → set `serviceId` and `region` once Cloud Run is deployed.

### 3. Run the Backend Locally
```bash
cd backend
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt

cp ../.env.example .env          # Add GEMINI_API_KEY & GCP_PROJECT_ID
uvicorn app.main:app --reload --port 8080
```
Interactive Swagger docs will be available at `http://localhost:8080/docs`.

### 4. Deploy to Google Cloud Run & Firebase Hosting
```bash
# 1. Enable required Google Cloud APIs
gcloud services enable run.googleapis.com vision.googleapis.com speech.googleapis.com

# 2. Deploy the FastAPI backend container from source (scale to zero when idle)
cd backend
gcloud run deploy nutricloud-api \
  --source . \
  --region asia-south1 \
  --min-instances 0 \
  --max-instances 3 \
  --allow-unauthenticated

# 3. Deploy Firestore rules, indexes, and the responsive frontend
cd ..
firebase deploy --only firestore,hosting
```

---

## Free-Tier & Security Guardrails

* **Billing Alert:** Configure a **₹1 / $1 budget alert** under *GCP Console → Billing → Budgets & Alerts* at 50%, 90%, and 100% thresholds.
* **Scale to Zero:** Keep Cloud Run `--min-instances 0` so idle containers consume zero compute quota.
* **Zero Bucket Costs:** Uploaded images and voice clips are processed strictly in container memory and never persisted to Cloud Storage.
* **15-Second Audio Cap:** The frontend automatically stops microphone capture at 15 seconds, allowing 240+ voice meal logs per month within the 60-minute Speech-to-Text free tier.
* **Strict Access Control:** Firestore Security Rules restrict every read/write to `request.auth.uid == userId`, and Cloud Run validates Firebase JWT tokens on every AI endpoint.

---

## Build Progress

- [x] Responsive Light/Dark Bootstrap 5 Bento UI (`frontend/index.html`, `css/app.css`, `js/main.js`)
- [x] Mobile bottom-sheet & desktop Bento Profile/BMI Studio
- [x] Firebase Hosting, Firestore Rules, Indexes & Realtime Sync (`firebase.json`, `firestore.rules`, `firebase-config.js`, `dashboard.js`)
- [x] Project Documentation (`README.md`)
- [ ] Frontend AI API clients (`api-client.js`, `label-scanner.js`, `plate-analyzer.js`, `voice-logger.js`)
- [ ] FastAPI Cloud Run Backend (`Dockerfile`, `main.py`, `routes.py`, Vision/Speech/Gemini services)

---

## License

This project is open-source and available under the [MIT License](LICENSE).