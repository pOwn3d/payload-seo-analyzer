/**
 * SEO Rules — Title tag checks (weight: 3, category: critical)
 */
import type { SeoCheck, SeoInput, AnalysisContext } from '../types.js'
import { normalizeForComparison, keywordMatchesText, findKeywordPositions } from '../helpers.js'
import { getPowerWords } from '../constants.js'
import { resolveThresholds } from '../helpers/thresholds.js'
import { getTranslations } from '../i18n.js'

// Google truncates SERP titles by PIXEL width (~580-600px), not character count.
const TITLE_PIXEL_MAX = 600
const NARROW_CHARS = new Set("iIl.,:;|!'`jft()[]{}/\\".split(''))
const WIDE_CHARS = new Set('mwMW@%'.split(''))

/**
 * Rough pixel-width estimate of a title at the SERP font (~20px sans-serif).
 * Informational only — a proxy so editors can spot likely truncation.
 */
function estimateTitlePixelWidth(title: string): number {
  let px = 0
  for (const ch of title) {
    if (ch === ' ') px += 5
    else if (NARROW_CHARS.has(ch)) px += 5
    else if (WIDE_CHARS.has(ch)) px += 15
    else if (ch >= 'A' && ch <= 'Z') px += 12
    else if (ch >= '0' && ch <= '9') px += 10
    else px += 9 // typical lowercase / accented / other glyph
  }
  return Math.round(px)
}

export function checkTitle(input: SeoInput, ctx: AnalysisContext): SeoCheck[] {
  const checks: SeoCheck[] = []
  const r = getTranslations(ctx.locale).rules.title
  const title = input.metaTitle || ''
  const titleLen = title.length
  const kw = ctx.normalizedKeyword
  const { titleLengthMin: min, titleLengthMax: max } = resolveThresholds(ctx.config.thresholds, ctx.locale)

  // 1. Title present and non-empty
  if (!title) {
    checks.push({
      id: 'title-missing',
      label: r.missingLabel,
      status: 'fail',
      message: r.missingMessage,
      category: 'critical',
      weight: 3,
      group: 'title',
      tip: r.missingTip(min, max),
    })
    return checks // no point checking further
  }

  // 2. Length within the title thresholds
  if (titleLen < min) {
    checks.push({
      id: 'title-length',
      label: r.lengthLabel,
      status: 'warning',
      message: r.lengthShort(titleLen, min, max),
      // SEO desintox: title length is a SERP-display hint, NOT a ranking factor
      // (Google rewrites 60%+ of titles). Informational weight, never critical.
      category: 'bonus',
      weight: 1,
      group: 'title',
      tip: r.lengthShortTip(min),
    })
  } else if (titleLen > max) {
    checks.push({
      id: 'title-length',
      label: r.lengthLabel,
      status: 'warning',
      message: r.lengthLong(titleLen, max),
      category: 'bonus',
      weight: 1,
      group: 'title',
      tip: r.lengthLongTip(max),
    })
  } else {
    checks.push({
      id: 'title-length',
      label: r.lengthLabel,
      status: 'pass',
      message: r.lengthPass(titleLen),
      category: 'bonus',
      weight: 1,
      group: 'title',
    })
  }

  // 2b. Title pixel width — informational (SEO 2026: SERP truncates by pixels, not chars)
  const titlePx = estimateTitlePixelWidth(title)
  checks.push({
    id: 'title-pixel-width',
    label: r.pixelWidthLabel,
    status: titlePx > TITLE_PIXEL_MAX ? 'warning' : 'pass',
    message: titlePx > TITLE_PIXEL_MAX ? r.pixelWidthWarn(titlePx) : r.pixelWidthPass(titlePx),
    category: 'bonus',
    weight: 0,
    group: 'title',
  })

  // 3. Focus keyword present in title (smart French matching)
  if (kw) {
    const titleNorm = normalizeForComparison(title)
    const kwPresent = keywordMatchesText(kw, titleNorm)

    checks.push({
      id: 'title-keyword',
      label: r.keywordLabel,
      status: kwPresent ? 'pass' : 'warning',
      message: kwPresent
        ? r.keywordPass(input.focusKeyword || kw)
        : r.keywordFail(input.focusKeyword || kw),
      category: 'critical',
      weight: 3,
      group: 'title',
    })

    // 4. Keyword in the first 50% of the title
    if (kwPresent) {
      const kwPos = findKeywordPositions(kw, titleNorm)[0] ?? titleNorm.indexOf(kw)
      const halfLen = Math.floor(titleLen / 2)
      const inFirstHalf = kwPos < halfLen

      checks.push({
        id: 'title-keyword-position',
        label: r.keywordPositionLabel,
        status: inFirstHalf ? 'pass' : 'warning',
        message: inFirstHalf
          ? r.keywordPositionPass
          : r.keywordPositionFail,
        category: 'important',
        weight: 2,
        group: 'title',
      })
    }
  }

  // 5. No duplicate brand name ("Brand | Brand")
  const titleParts = title.split(/\s+[|–—]\s+|\s+-\s+/).map((p) => p.trim().toLowerCase()).filter(Boolean)
  const uniqueParts = new Set(titleParts)
  if (titleParts.length > 1 && uniqueParts.size < titleParts.length) {
    checks.push({
      id: 'title-duplicate-brand',
      label: r.duplicateBrandLabel,
      status: 'warning',
      message: r.duplicateBrandFail,
      category: 'important',
      weight: 2,
      group: 'title',
      tip: r.duplicateBrandTip,
    })
  } else {
    checks.push({
      id: 'title-duplicate-brand',
      label: r.duplicateBrandLabel,
      status: 'pass',
      message: r.duplicateBrandPass,
      category: 'important',
      weight: 2,
      group: 'title',
    })
  }

  // C2. Power words in title — boost CTR
  const titleNormForPower = normalizeForComparison(title)
  const foundPowerWords = getPowerWords(ctx.locale || 'fr').filter((pw) => titleNormForPower.includes(pw))

  if (foundPowerWords.length > 0) {
    checks.push({
      id: 'title-power-words',
      label: r.powerWordsLabel,
      status: 'pass',
      message: r.powerWordsPass(foundPowerWords.length, foundPowerWords.slice(0, 3).join(', ')),
      category: 'bonus',
      weight: 1,
      group: 'title',
    })
  } else {
    checks.push({
      id: 'title-power-words',
      label: r.powerWordsLabel,
      status: 'warning',
      message: r.powerWordsFail,
      category: 'bonus',
      weight: 1,
      group: 'title',
      tip: r.powerWordsTip,
    })
  }

  // Headline analyzer — Number in title (listicle-friendly, may help CTR — bonus only)
  const hasNumber = /\d/.test(title)
  checks.push({
    id: 'title-has-number',
    label: r.hasNumberLabel,
    status: hasNumber ? 'pass' : 'warning',
    message: hasNumber ? r.hasNumberPass : r.hasNumberFail,
    category: 'bonus',
    weight: 1,
    group: 'title',
    ...(hasNumber ? {} : { tip: r.hasNumberTip }),
  })

  // Headline analyzer — Question title (Featured Snippet friendly)
  const questionWords = ctx.locale === 'en'
    ? ['how', 'why', 'when', 'what', 'which', 'where', 'who', 'can', 'do', 'does', 'is', 'are', 'should']
    : ['comment', 'pourquoi', 'quand', 'quel', 'quelle', 'quels', 'quelles', 'combien', 'ou', 'qui', 'que', 'est-ce']
  const titleLower = title.toLowerCase().trim()
  const isQuestion = questionWords.some(w => titleLower.startsWith(w + ' ') || titleLower.startsWith(w + '-'))
    || title.trim().endsWith('?')
  checks.push({
    id: 'title-is-question',
    label: r.isQuestionLabel,
    status: isQuestion ? 'pass' : 'warning',
    message: isQuestion ? r.isQuestionPass : r.isQuestionFail,
    category: 'bonus',
    weight: 1,
    group: 'title',
    ...(isQuestion ? {} : { tip: r.isQuestionTip }),
  })

  // Headline analyzer — Sentiment/emotional words
  const sentimentWords = ctx.locale === 'en'
    ? ['mistake', 'secret', 'incredible', 'danger', 'urgent', 'shocking', 'terrible', 'extraordinary', 'fascinating', 'astonishing', 'surprising', 'impressive', 'remarkable', 'crucial', 'vital', 'essential', 'forbidden', 'impossible', 'revolutionary']
    : ['erreur', 'secret', 'incroyable', 'danger', 'urgent', 'choquant', 'terrible', 'extraordinaire', 'fascinant', 'etonnant', 'surprenant', 'impressionnant', 'remarquable', 'crucial', 'vital', 'indispensable', 'interdit', 'impossible', 'revolutionnaire']
  const titleNormForSentiment = normalizeForComparison(title)
  const foundSentiment = sentimentWords.filter(w => titleNormForSentiment.includes(w))
  checks.push({
    id: 'title-sentiment',
    label: r.sentimentLabel,
    status: foundSentiment.length > 0 ? 'pass' : 'warning',
    message: foundSentiment.length > 0
      ? r.sentimentPass(foundSentiment.length, foundSentiment.slice(0, 3).join(', '))
      : r.sentimentFail,
    category: 'bonus',
    weight: 1,
    group: 'title',
    ...(foundSentiment.length > 0 ? {} : { tip: r.sentimentTip }),
  })

  return checks
}
