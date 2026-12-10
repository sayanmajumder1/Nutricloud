/**
 * ============================================================================
 * NutriCloud — 3-Screen Onboarding Intro Controller
 * Path: frontend/js/intro.js
 * Supports Next/Back, Skip, clickable dots, mobile touch swipe, keyboard nav,
 * and persistent one-time display via localStorage.
 * ============================================================================
 */

const INTRO_SEEN_KEY = "nutricloud-intro-seen";

export function initIntroScreens({ onThemeToggle, forceShow = false } = {}) {
  const overlay = document.getElementById("nutriIntroOverlay");
  const track = document.getElementById("introTrack");
  const viewport = document.getElementById("introViewport");
  const skipBtn = document.getElementById("introSkipBtn");
  const backBtn = document.getElementById("introBackBtn");
  const nextBtn = document.getElementById("introNextBtn");
  const nextLabel = document.getElementById("introNextLabel");
  const nextIcon = document.getElementById("introNextIcon");
  const themeBtn = document.getElementById("introThemeBtn");

  if (!overlay || !track) return;

  const slides = Array.from(track.querySelectorAll(".intro-slide"));
  const dots = Array.from(overlay.querySelectorAll(".intro-dot"));
  const totalSlides = slides.length;
  let currentIndex = 0;

  const syncIntroThemeIcon = () => {
    if (!themeBtn) return;
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    themeBtn.innerHTML = `<i class="bi ${isDark ? "bi-sun-fill" : "bi-moon-stars-fill"}"></i>`;
  };

  const goToSlide = (index) => {
    currentIndex = Math.max(0, Math.min(totalSlides - 1, index));
    track.style.transform = `translate3d(-${currentIndex * 100}%, 0, 0)`;

    slides.forEach((slide, i) => {
      slide.classList.toggle("is-active", i === currentIndex);
    });

    dots.forEach((dot, i) => {
      const active = i === currentIndex;
      dot.classList.toggle("active", active);
      dot.setAttribute("aria-selected", String(active));
    });

    overlay.setAttribute("aria-labelledby", `introHeading${currentIndex}`);

    if (backBtn) {
      backBtn.classList.toggle("invisible", currentIndex === 0);
    }

    const isLast = currentIndex === totalSlides - 1;
    if (nextLabel) nextLabel.textContent = isLast ? "Get Started" : "Next";
    if (nextIcon) {
      nextIcon.className = isLast ? "bi bi-check2-circle ms-1" : "bi bi-arrow-right ms-1";
    }
  };

  const closeIntro = () => {
    localStorage.setItem(INTRO_SEEN_KEY, "true");
    overlay.classList.add("is-exiting");
    document.body.classList.remove("intro-lock");
    window.removeEventListener("keydown", handleKeydown);

    setTimeout(() => {
      overlay.classList.add("d-none");
      overlay.classList.remove("is-exiting");
      // Re-align the floating mobile bottom dock indicator once main app is visible
      window.dispatchEvent(new Event("resize"));
    }, 420);
  };

  const openIntro = () => {
    syncIntroThemeIcon();
    overlay.classList.remove("d-none", "is-exiting");
    document.body.classList.add("intro-lock");
    goToSlide(0);
    window.addEventListener("keydown", handleKeydown);
  };

  const handleKeydown = (e) => {
    if (overlay.classList.contains("d-none")) return;
    if (e.key === "Escape") closeIntro();
    else if (e.key === "ArrowRight") {
      if (currentIndex < totalSlides - 1) goToSlide(currentIndex + 1);
      else closeIntro();
    } else if (e.key === "ArrowLeft" && currentIndex > 0) {
      goToSlide(currentIndex - 1);
    }
  };

  // Button Events
  skipBtn?.addEventListener("click", closeIntro);
  backBtn?.addEventListener("click", () => goToSlide(currentIndex - 1));
  nextBtn?.addEventListener("click", () => {
    if (currentIndex < totalSlides - 1) goToSlide(currentIndex + 1);
    else closeIntro();
  });

  dots.forEach((dot) => {
    dot.addEventListener("click", () => goToSlide(Number(dot.dataset.dot)));
  });

 themeBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (typeof onThemeToggle === "function") {
      onThemeToggle();
    } else {
      const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem("nutricloud-theme", next);
      syncIntroThemeIcon();
    }
  });

  // Mobile Touch Swipe Support (Horizontal only; preserves vertical scroll)
  let touchStartX = 0;
  let touchStartY = 0;

  viewport?.addEventListener(
    "touchstart",
    (e) => {
      touchStartX = e.changedTouches[0].clientX;
      touchStartY = e.changedTouches[0].clientY;
    },
    { passive: true }
  );

  viewport?.addEventListener(
    "touchend",
    (e) => {
      const dx = e.changedTouches[0].clientX - touchStartX;
      const dy = e.changedTouches[0].clientY - touchStartY;
      if (Math.abs(dx) < 45 || Math.abs(dx) <= Math.abs(dy)) return;

      if (dx < 0 && currentIndex < totalSlides - 1) goToSlide(currentIndex + 1);
      else if (dx > 0 && currentIndex > 0) goToSlide(currentIndex - 1);
    },
    { passive: true }
  );

  // Expose helper to replay onboarding anytime (e.g., from Console or a Profile button)
  window.replayNutriIntro = openIntro;

  const alreadySeen = localStorage.getItem(INTRO_SEEN_KEY) === "true";
  if (forceShow || !alreadySeen) {
    openIntro();
  }
}