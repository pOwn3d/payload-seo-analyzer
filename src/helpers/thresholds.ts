/**
 * The limits the rules and the editor counters judge against: the host's
 * `thresholds` (plugin config merged with the SEO settings), else the built-in
 * defaults. Client-safe.
 */
import {
  FLESCH_THRESHOLDS,
  KEYWORD_DENSITY_MAX,
  KEYWORD_DENSITY_WARN,
  META_DESC_LENGTH_MAX,
  META_DESC_LENGTH_MIN,
  MIN_WORDS_GENERIC,
  MIN_WORDS_POST,
  SLUG_MAX_LENGTH,
  TITLE_LENGTH_MAX,
  TITLE_LENGTH_MIN,
} from '../constants.js'
import type { SeoThresholds } from '../types.js'

/** An empty setting arrives as `null`: only a usable number replaces a default. */
function pick(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

export function resolveThresholds(thresholds?: SeoThresholds, locale: 'fr' | 'en' = 'fr') {
  const densityMax = pick(thresholds?.keywordDensityMax, KEYWORD_DENSITY_MAX)
  const flesch = FLESCH_THRESHOLDS[locale]
  const fleschPass = pick(thresholds?.fleschScorePass, flesch.pass)

  return {
    titleLengthMin: pick(thresholds?.titleLengthMin, TITLE_LENGTH_MIN),
    titleLengthMax: pick(thresholds?.titleLengthMax, TITLE_LENGTH_MAX),
    metaDescLengthMin: pick(thresholds?.metaDescLengthMin, META_DESC_LENGTH_MIN),
    metaDescLengthMax: pick(thresholds?.metaDescLengthMax, META_DESC_LENGTH_MAX),
    minWordsGeneric: pick(thresholds?.minWordsGeneric, MIN_WORDS_GENERIC),
    minWordsPost: pick(thresholds?.minWordsPost, MIN_WORDS_POST),
    keywordDensityMax: densityMax,
    // The early warning keeps its distance to the maximum.
    keywordDensityWarn: densityMax * (KEYWORD_DENSITY_WARN / KEYWORD_DENSITY_MAX),
    fleschPass,
    fleschWarn: fleschPass - (flesch.pass - flesch.warn),
    slugMaxLength: pick(thresholds?.slugMaxLength, SLUG_MAX_LENGTH),
  }
}
