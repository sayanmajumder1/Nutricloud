"""
============================================================================
NutriCloud — Core Nutrition Engine (Macros, BMI, Daily Targets & Red Flags)
Path: backend/app/schemas/nutrition.py
============================================================================
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from ..core.config import settings

logger = logging.getLogger("nutricloud.nutrition")

# ============================================================================
# SECTION 1: DOMAIN CONSTANTS & BOUNDS (ALIGNED WITH firestore.rules)
# ============================================================================
WEIGHT_MIN_KG = 20.0
WEIGHT_MAX_KG = 300.0
HEIGHT_MIN_CM = 80.0
HEIGHT_MAX_CM = 260.0

KCAL_MIN = 0
KCAL_MAX = 10_000
MACRO_MIN_G = 0
MACRO_MAX_G = 1_000
CAL_GOAL_MIN = 500
CAL_GOAL_MAX = 10_000
WATER_GOAL_MIN_ML = 500
WATER_GOAL_MAX_ML = 10_000

ACTIVITY_MULTIPLIERS: dict[str, float] = {
    "sedentary": 1.2,
    "light": 1.375,
    "moderate": 1.55,
    "active": 1.725,
    "very_active": 1.9,
}

# (calorie_delta, protein_ratio, carbs_ratio, fat_ratio)
GOAL_PRESETS: dict[str, tuple[int, float, float, float]] = {
    "lose": (-450, 0.35, 0.35, 0.30),
    "maintain": (0, 0.25, 0.45, 0.30),
    "gain": (350, 0.30, 0.45, 0.25),
    "athletic": (200, 0.30, 0.50, 0.20),
}


# ============================================================================
# SECTION 2: RED_FLAGS.JSON LOADER & PRE-COMPILED REGEX ENGINE
# ============================================================================
@dataclass(frozen=True)
class _CompiledAllergenRule:
    key: str
    display_name: str
    severity: Literal["red", "yellow"]
    reason_template: str
    patterns: tuple[re.Pattern[str], ...]


@dataclass(frozen=True)
class _CompiledAdditiveRule:
    id: str
    name: str
    severity: Literal["red", "yellow"]
    reason: str
    patterns: tuple[re.Pattern[str], ...]


@dataclass(frozen=True)
class _RedFlagsCatalog:
    version: str
    source_path: str
    loaded_from_file: bool
    allergens: dict[str, _CompiledAllergenRule]
    additives: tuple[_CompiledAdditiveRule, ...]


def _resolve_red_flags_path() -> Path | None:
    """
    Auto-discovers red_flags.json across local Windows and Cloud Run layouts:
      1. Explicit settings.red_flags_path override (if set)
      2. backend/app/data/red_flags.json
      3. backend/data/red_flags.json
      4. Current working directory data/red_flags.json
    """
    candidates: list[Path] = []

    configured = str(getattr(settings, "red_flags_path", "") or "").strip()
    if configured:
        candidates.append(Path(configured))

    app_dir = Path(__file__).resolve().parent.parent  # backend/app
    backend_dir = app_dir.parent                      # backend

    candidates.extend([
        app_dir / "data" / "red_flags.json",
        backend_dir / "data" / "red_flags.json",
        Path.cwd() / "data" / "red_flags.json",
    ])

    for path in candidates:
        if path.is_file():
            return path
    return None


def _compile_patterns(raw_patterns: Any, rule_label: str) -> tuple[re.Pattern[str], ...]:
    compiled: list[re.Pattern[str]] = []
    if not isinstance(raw_patterns, list):
        return ()

    for pattern_str in raw_patterns:
        if not isinstance(pattern_str, str) or not pattern_str.strip():
            continue
        try:
            compiled.append(re.compile(pattern_str, re.IGNORECASE))
        except re.error as exc:
            logger.warning("red_flags_invalid_regex rule=%s pattern=%r err=%s", rule_label, pattern_str, exc)
    return tuple(compiled)


@lru_cache(maxsize=1)
def _load_red_flags_catalog() -> _RedFlagsCatalog:
    """Loads and pre-compiles red_flags.json once per worker process."""
    path = _resolve_red_flags_path()
    if path is None:
        logger.error("red_flags_file_missing searched=app/data,backend/data")
        return _RedFlagsCatalog(
            version="fallback",
            source_path="",
            loaded_from_file=False,
            allergens={},
            additives=(),
        )

    try:
        raw_data = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        logger.error("red_flags_parse_failed path=%s err=%s", path, exc)
        return _RedFlagsCatalog(
            version="fallback",
            source_path=str(path),
            loaded_from_file=False,
            allergens={},
            additives=(),
        )

    allergen_rules: dict[str, _CompiledAllergenRule] = {}
    for raw_key, entry in (raw_data.get("allergens") or {}).items():
        key = str(raw_key).strip().lower()
        if not key or not isinstance(entry, dict):
            continue
        patterns = _compile_patterns(entry.get("patterns"), f"allergen:{key}")
        if not patterns:
            continue
        severity: Literal["red", "yellow"] = "yellow" if entry.get("severity") == "yellow" else "red"
        allergen_rules[key] = _CompiledAllergenRule(
            key=key,
            display_name=str(entry.get("display_name") or raw_key).strip()[:100],
            severity=severity,
            reason_template=str(entry.get("reason") or "Matched '{match}' from your personal watchlist."),
            patterns=patterns,
        )

    additive_rules: list[_CompiledAdditiveRule] = []
    for idx, entry in enumerate(raw_data.get("additives") or []):
        if not isinstance(entry, dict):
            continue
        name = str(entry.get("name") or "").strip()[:100]
        if not name:
            continue
        patterns = _compile_patterns(entry.get("patterns"), f"additive:{name}")
        if not patterns:
            continue
        severity = "red" if entry.get("severity") == "red" else "yellow"
        additive_rules.append(
            _CompiledAdditiveRule(
                id=str(entry.get("id") or f"additive_{idx}"),
                name=name,
                severity=severity,
                reason=str(entry.get("reason") or "Contains flagged processed additive."),
                patterns=patterns,
            )
        )

    version = str(raw_data.get("version") or "1.0.0")
    logger.info(
        "red_flags_loaded path=%s version=%s allergens=%d additives=%d",
        path,
        version,
        len(allergen_rules),
        len(additive_rules),
    )
    return _RedFlagsCatalog(
        version=version,
        source_path=str(path),
        loaded_from_file=True,
        allergens=allergen_rules,
        additives=tuple(additive_rules),
    )


def reload_red_flags() -> bool:
    """Clears the cached ruleset and reloads red_flags.json from disk."""
    _load_red_flags_catalog.cache_clear()
    return _load_red_flags_catalog().loaded_from_file


def is_red_flags_ready() -> bool:
    """Non-billable readiness check used by main.py startup and /ready probe."""
    catalog = _load_red_flags_catalog()
    return catalog.loaded_from_file and (bool(catalog.allergens) or bool(catalog.additives))


# ============================================================================
# SECTION 3: VALIDATED NUTRITION MODELS
# ============================================================================
class NormalizedMeal(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str = Field(..., min_length=1, max_length=160)
    kcal: int = Field(..., ge=KCAL_MIN, le=KCAL_MAX)
    protein: int = Field(..., ge=MACRO_MIN_G, le=MACRO_MAX_G)
    carbs: int = Field(..., ge=MACRO_MIN_G, le=MACRO_MAX_G)
    fat: int = Field(..., ge=MACRO_MIN_G, le=MACRO_MAX_G)
    source: Literal["manual", "photo", "voice"] = "manual"
    swaps: list[str] = Field(default_factory=list, max_length=5)


class MacroSummary(BaseModel):
    total_kcal: int
    total_protein: int
    total_carbs: int
    total_fat: int
    protein_pct: int
    carbs_pct: int
    fat_pct: int
    meal_count: int


class BMIResult(BaseModel):
    bmi: float
    category: Literal["underweight", "healthy", "overweight", "obese"]
    healthy_min_kg: float
    healthy_max_kg: float


class DailyTargets(BaseModel):
    bmr: int
    tdee: int
    daily_calorie_goal: int
    water_goal_ml: int
    protein_goal_g: int
    carbs_goal_g: int
    fat_goal_g: int
    goal_preset: str


# ============================================================================
# SECTION 4: MEAL NORMALIZATION & DAILY AGGREGATION
# ============================================================================
def _clamp_int(value: Any, low: int, high: int) -> int:
    try:
        num = int(round(float(value)))
    except (TypeError, ValueError):
        return low
    return max(low, min(high, num))


def estimate_kcal_from_macros(protein: int, carbs: int, fat: int) -> int:
    """Computes energy using Atwater factors (4 kcal/g P & C, 9 kcal/g F)."""
    return max(0, min(KCAL_MAX, (protein * 4) + (carbs * 4) + (fat * 9)))


def sanitize_meal_item(
    raw: dict[str, Any],
    source: Literal["manual", "photo", "voice"] = "manual",
) -> NormalizedMeal:
    """
    Cleans raw LLM or client meal payloads, enforces Firestore-safe ranges,
    and fills missing calorie values from macros when possible.
    """
    name = str(raw.get("name") or "Meal").strip()[:160] or "Meal"
    protein = _clamp_int(raw.get("protein", 0), MACRO_MIN_G, MACRO_MAX_G)
    carbs = _clamp_int(raw.get("carbs", 0), MACRO_MIN_G, MACRO_MAX_G)
    fat = _clamp_int(raw.get("fat", 0), MACRO_MIN_G, MACRO_MAX_G)
    kcal = _clamp_int(raw.get("kcal", 0), KCAL_MIN, KCAL_MAX)

    # Fallback to Atwater calories if AI returned macros but omitted kcal
    macro_kcal = estimate_kcal_from_macros(protein, carbs, fat)
    if kcal == 0 and macro_kcal > 0:
        kcal = macro_kcal

    raw_swaps = raw.get("swaps")
    swaps = (
        [str(item).strip()[:180] for item in raw_swaps if str(item).strip()][:5]
        if isinstance(raw_swaps, list)
        else []
    )

    valid_source: Literal["manual", "photo", "voice"] = (
        source if source in ("manual", "photo", "voice") else "manual"
    )

    return NormalizedMeal(
        name=name,
        kcal=kcal,
        protein=protein,
        carbs=carbs,
        fat=fat,
        source=valid_source,
        swaps=swaps,
    )


def aggregate_meals(meals: list[dict[str, Any] | NormalizedMeal]) -> MacroSummary:
    """Computes total daily calories, macros, and macro energy percentages."""
    total_kcal = 0
    total_protein = 0
    total_carbs = 0
    total_fat = 0

    for item in meals:
        meal = item if isinstance(item, NormalizedMeal) else sanitize_meal_item(item)
        total_kcal += meal.kcal
        total_protein += meal.protein
        total_carbs += meal.carbs
        total_fat += meal.fat

    macro_energy = (total_protein * 4) + (total_carbs * 4) + (total_fat * 9)
    if macro_energy > 0:
        protein_pct = round((total_protein * 4 / macro_energy) * 100)
        carbs_pct = round((total_carbs * 4 / macro_energy) * 100)
        fat_pct = max(0, 100 - protein_pct - carbs_pct)
    else:
        protein_pct = carbs_pct = fat_pct = 0

    return MacroSummary(
        total_kcal=total_kcal,
        total_protein=total_protein,
        total_carbs=total_carbs,
        total_fat=total_fat,
        protein_pct=protein_pct,
        carbs_pct=carbs_pct,
        fat_pct=fat_pct,
        meal_count=len(meals),
    )


# ============================================================================
# SECTION 5: BMI, TDEE & DAILY HYDRATION CALCULATIONS
# ============================================================================
def calculate_bmi(weight_kg: float, height_cm: float) -> BMIResult:
    """Calculates BMI, NutriCloud gauge category, and healthy weight range."""
    if not (WEIGHT_MIN_KG <= weight_kg <= WEIGHT_MAX_KG):
        raise ValueError(f"Weight must be between {WEIGHT_MIN_KG:.0f} and {WEIGHT_MAX_KG:.0f} kg.")
    if not (HEIGHT_MIN_CM <= height_cm <= HEIGHT_MAX_CM):
        raise ValueError(f"Height must be between {HEIGHT_MIN_CM:.0f} and {HEIGHT_MAX_CM:.0f} cm.")

    height_m = height_cm / 100.0
    bmi = round(weight_kg / (height_m ** 2), 1)

    if bmi < 18.5:
        category: Literal["underweight", "healthy", "overweight", "obese"] = "underweight"
    elif bmi < 25.0:
        category = "healthy"
    elif bmi < 30.0:
        category = "overweight"
    else:
        category = "obese"

    return BMIResult(
        bmi=bmi,
        category=category,
        healthy_min_kg=round(18.5 * (height_m ** 2), 1),
        healthy_max_kg=round(24.9 * (height_m ** 2), 1),
    )


def calculate_daily_targets(
    weight_kg: float,
    height_cm: float,
    age: int = 25,
    sex: Literal["male", "female", "other"] = "male",
    activity_level: str = "moderate",
    goal_preset: str = "maintain",
) -> DailyTargets:
    """Computes Mifflin-St Jeor BMR, TDEE, daily calorie/macro goals, and hydration target."""
    if not (WEIGHT_MIN_KG <= weight_kg <= WEIGHT_MAX_KG):
        raise ValueError(f"Weight must be between {WEIGHT_MIN_KG:.0f} and {WEIGHT_MAX_KG:.0f} kg.")
    if not (HEIGHT_MIN_CM <= height_cm <= HEIGHT_MAX_CM):
        raise ValueError(f"Height must be between {HEIGHT_MIN_CM:.0f} and {HEIGHT_MAX_CM:.0f} cm.")

    safe_age = max(13, min(100, int(age)))
    sex_offset = 5 if sex == "male" else (-161 if sex == "female" else -78)

    bmr = round((10 * weight_kg) + (6.25 * height_cm) - (5 * safe_age) + sex_offset)
    multiplier = ACTIVITY_MULTIPLIERS.get(activity_level.strip().lower(), 1.55)
    tdee = round(bmr * multiplier)

    preset_key = goal_preset.strip().lower()
    if preset_key not in GOAL_PRESETS:
        preset_key = "maintain"
    delta, p_ratio, c_ratio, f_ratio = GOAL_PRESETS[preset_key]

    min_safe_kcal = 1200 if sex == "female" else 1400
    daily_cal = max(min_safe_kcal, min(CAL_GOAL_MAX, tdee + delta))

    # Hydration guideline: ~35 ml per kg, rounded to nearest 50 ml
    raw_water = round((weight_kg * 35) / 50) * 50
    water_ml = max(WATER_GOAL_MIN_ML, min(WATER_GOAL_MAX_ML, max(1500, min(5000, int(raw_water)))))

    return DailyTargets(
        bmr=bmr,
        tdee=tdee,
        daily_calorie_goal=daily_cal,
        water_goal_ml=water_ml,
        protein_goal_g=round((daily_cal * p_ratio) / 4),
        carbs_goal_g=round((daily_cal * c_ratio) / 4),
        fat_goal_g=round((daily_cal * f_ratio) / 9),
        goal_preset=preset_key,
    )


# ============================================================================
# SECTION 6: INGREDIENT LABEL ALLERGEN & ADDITIVE EVALUATOR (red_flags.json)
# ============================================================================
def evaluate_ingredient_text(
    raw_text: str,
    active_allergens: list[str],
) -> dict[str, Any]:
    """
    Traffic-light verdict engine ('red', 'yellow', 'green') driven by
    data/red_flags.json, matching ScanLabelResponse in routes.py.
    """
    cleaned_text = (raw_text or "").strip()
    if not cleaned_text:
        raise ValueError("No readable ingredients text was provided.")

    catalog = _load_red_flags_catalog()
    normalized = re.sub(r"\s+", " ", cleaned_text).lower()
    flags: list[dict[str, str]] = []
    seen: set[str] = set()

    # 1. Personal watchlist allergens (Red flags)
    for allergen in active_allergens:
        key = allergen.strip().lower()
        if not key or key in seen:
            continue

        rule = catalog.allergens.get(key)
        if rule is not None:
            matched = next(
                (m.group(0) for pattern in rule.patterns if (m := pattern.search(normalized))),
                None,
            )
            if matched:
                seen.add(key)
                flags.append({
                    "name": allergen.strip()[:100] or rule.display_name,
                    "severity": rule.severity,
                    "reason": rule.reason_template.replace("{match}", matched),
                })
        else:
            # Custom user allergen not listed in red_flags.json -> safe exact-word fallback
            match = re.search(rf"\b{re.escape(key)}\b", normalized, re.IGNORECASE)
            if match:
                seen.add(key)
                flags.append({
                    "name": allergen.strip()[:100],
                    "severity": "red",
                    "reason": f"Matched '{match.group(0)}' from your personal watchlist.",
                })

    # 2. General cautionary processed additives (Yellow flags)
    for additive in catalog.additives:
        additive_key = additive.name.lower()
        if additive_key in seen:
            continue
        matched = next(
            (m.group(0) for pattern in additive.patterns if (m := pattern.search(normalized))),
            None,
        )
        if matched:
            seen.add(additive_key)
            flags.append({
                "name": additive.name,
                "severity": additive.severity,
                "reason": additive.reason,
            })

    red_count = sum(1 for f in flags if f["severity"] == "red")
    yellow_count = sum(1 for f in flags if f["severity"] == "yellow")

    if red_count > 0:
        status_verdict = "red"
        title = f"Avoid — {red_count} Watchlist Match{'es' if red_count > 1 else ''}"
        subtitle = "Found ingredients you flagged in your NutriCloud allergen profile."
    elif yellow_count > 0:
        status_verdict = "yellow"
        title = f"Caution — {yellow_count} Additive{'s' if yellow_count > 1 else ''} Detected"
        subtitle = "No personal allergens matched, but processed additives were found."
    else:
        status_verdict = "green"
        title = "Looks Clean"
        subtitle = "No watchlist allergens or flagged synthetic additives detected."

    return {
        "status": status_verdict,
        "title": title,
        "subtitle": subtitle,
        "flags": flags,
        "raw_text": cleaned_text[:10_000],
    }
