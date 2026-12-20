# AGENTS.md — Pemuda Surau Abqori

Welcome, Agent! This document defines the architectural conventions, design principles, and UI/UX standards for **Pemuda Surau Abqori**. Every change you make—especially to the frontend (`web/`)—must prioritize **high community adoption**, **low user friction**, and **strict visual/interaction consistency**.

---

## 1. Product Context & Users

Pemuda Surau is a community-first Progressive Web App (PWA) built for **youth, parents/guardians, and surau committee members (AJK/Admins)**.
- **Primary users:** Youth & kids checking in for prayers/programs, logging Quran readings, and tracking merits (`MeritsPage`, `QuranPage`, `CheckInPage`).
- **Secondary users:** Parents managing dependents (`DependentPage`) and receiving updates.
- **Operators:** Admins and volunteers managing programs (`ProgramsAdmin`, `AdminPage`) and running the physical surau tablet kiosk (`KioskDashboard`).

**Core Product Rule:** If a feature feels like tedious enterprise software, youth and volunteers will stop using it. Optimize for **speed, warmth, clarity, and mobile-first ergonomics**.

---

## 2. Core UI/UX Principles

1. **Low User Friction (2-Tap Rule)**
   - Critical actions (Check-in, Log Quran, View Programs, Switch Dependent) must be reachable in 1–2 taps from `HomePage`.
   - Use smart defaults (e.g., pre-filling current prayer/time, remembering last selected dependent via `MemberPicker`).
   - Provide **clear, forgiving error states** and instant recovery paths (especially for Face Scan, GPS/Geo check-in, and OTP flows).

2. **High Adoption & Motivation**
   - Keep onboarding effortless (`onboarding.js`, `Tour.jsx`, `InstallPrompt.jsx`). Never block users with walls of text.
   - Reinforce positive habits through immediate, encouraging feedback (merit highlights, streaks, clear confirmation badges).
   - Ensure copy is friendly, respectful, and culturally appropriate for a Malaysian surau community (clear Bahasa Melayu / English consistency matching existing pages).

3. **Mobile-First & Kiosk-Ready**
   - Design for **small mobile screens first** (thumb-friendly tap targets $\ge 44\text{px}$, bottom-reachable primary actions).
   - When modifying `KioskDashboard.jsx` or `FaceScan.jsx`, optimize for **tablet/landscape distance readability**, fast auto-reset, and zero dead-ends.

4. **Progressive Web App (PWA) Excellence**
   - Respect `manifest.webmanifest`, `sw.js`, and offline/flaky-connection realities at the surau.
   - Always show clear loading states (avoid frozen buttons) and prevent double-submissions on network lag.

---

## 3. Maintaining the Same UI/UX Style

**Strictly reuse existing styles, tokens, and components before inventing new ones.**

- **Single Source of Truth for Styling:** All global styles, CSS variables, colors, spacing, typography, cards, and button variants live in `web/src/styles.css`.
  - **Do NOT** introduce a new CSS framework (like Tailwind, Material UI, etc.) or scatter large inline `<style>` blocks.
  - Inspect and reuse existing class patterns in `styles.css` and sibling pages (`HomePage.jsx`, `DashboardPage.jsx`, `ProgramsPage.jsx`, etc.).
- **Reuse Shared Components (`web/src/components/`):**
  - Tables/Lists: `DataTable.jsx`
  - Member selection: `MemberPicker.jsx`, `MemberHighlight.jsx`
  - Face Recognition UX: `FaceScan.jsx`, `FaceTips.jsx` (always pair camera views with helpful guidance)
  - Address/Location: `AddressAutocomplete.jsx`
  - Notifications & Guidance: `NotificationBell.jsx`, `InstallPrompt.jsx`, `Tour.jsx`
  - Check-in & Quran Details: `ProgramCheckIn.jsx`, `QuranLogDetails.jsx`
- **Visual Consistency Checklist:**
  - Match existing border radii, card padding, shadow depth, and button hierarchy (primary vs. secondary vs. destructive).
  - Keep typography scannable: concise headings, short helper text, clear visual hierarchy for status badges (Pending, Approved, Checked-in, etc.).
  - Never crowd a screen—if a form grows long, group fields logically or break it into clear steps.

---

## 4. Technical & Architectural Conventions

### Frontend (`web/`)
- **Stack:** React + Vite (`web/src/`).
- **API Calls:** Always use helpers in `web/src/lib/api.js`. Do not hardcode raw `fetch` URLs or bypass auth handling in `web/src/lib/auth.jsx`.
- **Shared Logic:** Reuse existing utilities in `web/src/lib/` (`age.js`, `constants.js`, `device.js`, `face.js`, `geo.js`, `members.js`, `poster.js`, `push.js`, `pwa.js`).
- **Assets & Models:** Do not accidentally remove or break face-api models in `web/public/models/` or PWA icons in `web/public/`.

### Backend (`server/`)
- **Stack:** Node.js Express + SQL schema (`server/src/schema.sql`).
- **Consistency:** Keep API contracts synced with `web/public/openapi.yaml` when modifying routes in `server/src/routes/`.
- **Error Handling:** Return clean, human-readable error messages through `server/src/middleware/errors.js` so the frontend can display helpful guidance instead of raw stack traces.
- **Timezone & Prayer Times:** Always respect Malaysia timezone handling via `server/src/utils/timezone.js` and `server/src/utils/prayerTimes.js`.

---

## 5. UX-Specific Guardrails for Key Features

- **Face Scan (`FaceScan.jsx`, `face.js`):**
  - Camera initialization can feel slow; always show clear status messages ("Preparing camera...", "Look straight at the camera").
  - Include lighting/positioning tips (`FaceTips.jsx`) and a graceful fallback if camera permission is denied or detection fails.
- **Location / Geofencing (`geo.js`):**
  - Explain *why* location is needed before triggering permission prompts.
  - Handle denied/inaccurate GPS gracefully with actionable retry instructions.
- **Multi-Member / Dependent Flows (`DependentPage.jsx`, `MemberPicker.jsx`):**
  - Make it **unmistakably obvious** *which* member's profile or check-in is currently active to prevent parents from logging actions under the wrong account.
- **Admin Screens (`AdminPage.jsx`, `ProgramsAdmin.jsx`):**
  - Keep dense data readable using `DataTable.jsx`, clear filters, and confirmation dialogs before destructive actions (delete/reject).

---

## 6. Agent Workflow Checklist

Before finalizing any PR or code edit, verify:
1. **Does it look like the rest of the app?** (Used `web/src/styles.css` and existing components.)
2. **Is it effortless on a phone?** (Readable without zooming, large tap targets, clean spacing.)
3. **Are edge cases handled gracefully?** (Loading, empty states, network errors, permission denials.)
4. **Is the copy concise and welcoming?** (Clear action labels, minimal jargon.)
5. **No unnecessary dependencies or bloat added?** (Keep the PWA lightweight and fast.)