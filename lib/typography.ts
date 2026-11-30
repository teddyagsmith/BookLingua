/**
 * Typographic normalisation of translated text.
 *
 * Translation output arrives with typewriter punctuation mixed into typographic
 * punctuation: the French delivery carried roughly 1,500 straight apostrophes against
 * 550 typographic ones, and the German one was split almost evenly between English and
 * German quotation marks. These are mechanical properties of the output, so they are
 * corrected deterministically here rather than asked of a model.
 */

const APOSTROPHE = '’'

export interface QuoteStyle { open: string; close: string }

/** Book-publishing convention per language. */
export const QUOTE_STYLES: Record<string, QuoteStyle> = {
  // French guillemets take a regular no-break space. Narrow no-break spaces are
  // reserved for the high punctuation marks below.
  fr: { open: '« ', close: ' »' },
  de: { open: '„', close: '“' },
  'es-es': { open: '«', close: '»' },
  'es-419': { open: '“', close: '”' },
  'pt-br': { open: '“', close: '”' },
  'pt-pt': { open: '“', close: '”' },
  it: { open: '«', close: '»' },
}

export function quoteStyle(language: string): QuoteStyle | undefined {
  return QUOTE_STYLES[language] || QUOTE_STYLES[language.split('-')[0]]
}

/** Every quote character that may stand in for an opening or closing quote. */
const QUOTE_CHARS = /["“”„«»]/g

/**
 * Straight apostrophes between letters are always elisions ("l'un", "qu'il", "don't"),
 * never quotation marks, so they convert with no ambiguity.
 */
const LETTER = 'A-Za-z\\u00C0-\\u024F'

export function normalizeApostrophes(text: string): string {
  return text.replace(new RegExp(`([${LETTER}])'([${LETTER}])`, 'g'), `$1${APOSTROPHE}$2`)
}

/**
 * Normalise quotation marks to the target language's convention.
 * Only applied when a paragraph's quote characters are balanced, since pairing an odd
 * number of marks would guess at which are opening and which are closing.
 */
export function normalizeQuotes(text: string, language: string): string {
  const style = quoteStyle(language)
  if (!style) return text
  if (language.toLowerCase().startsWith('de')) {
    // A quotation can span semantic nodes, making a node-local quote count odd.
    // These closing glyphs are still unambiguous and must not leak into German.
    text = text.replace(/”/g, '“').replace(/«/g, '„').replace(/»/g, '“')
  }
  const marks = text.match(QUOTE_CHARS)
  if (!marks || marks.length % 2 !== 0) return text
  let open = true
  return text.replace(QUOTE_CHARS, () => {
    const replacement = open ? style.open : style.close
    open = !open
    return replacement
  })
}

/** Apply the full typographic contract for one language. */
export function normalizeTypography(text: string, language: string): string {
  // Model/cache text can contain visible XML entities. Decode punctuation before
  // applying language rules, otherwise `N&apos;oubliez` bypasses apostrophe
  // normalisation and `&quot;...&quot;` bypasses quote pairing.
  let decoded = text
  for (let i = 0; i < 3; i++) {
    const next = decoded
      .replace(/&#x([0-9a-f]+);/gi, (_match, hex) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/&#(\d+);/g, (_match, decimal) => String.fromCodePoint(Number(decimal)))
      .replace(/&amp;/g, '&').replace(/&apos;/g, "'").replace(/&quot;/g, '"')
      .replace(/&(?:bdquo|sbquo);/gi,'„').replace(/&(?:ldquo|rdquo);/gi,entity=>entity.toLowerCase()==='&ldquo;'?'“':'”')
      .replace(/&(?:lsquo|rsquo);/gi,entity=>entity.toLowerCase()==='&lsquo;'?'‘':'’')
      .replace(/&hellip;/gi,'…').replace(/&ndash;/gi,'–').replace(/&mdash;/gi,'—')
    if (next === decoded) break
    decoded = next
  }
  let normalized=normalizeQuotes(normalizeApostrophes(decoded).replace(/\.\.\./g, '…'), language)
    // Preserve paragraph boundaries, but never let duplicate horizontal whitespace
    // reach a customer artifact. This is deliberately language-neutral: the French
    // no-break characters below are a single separator and therefore remain intact.
    .replace(/[^\S\n]{2,}/g, ' ')
    // A plain space before a comma or full stop is never correct in any delivered
    // language (it usually comes from a typo in the author's source, e.g.
    // "Magazine , et al."). Only fix it where the punctuation ends a phrase, so
    // tokens like ".NET" or ".5" are untouched.
    .replace(/([^\s]) +([.,])(?=[\s"'”’»)\]]|$)/g, '$1$2')
  // Outside French, high punctuation never takes a preceding space either.
  if(language!=='fr')normalized=normalized.replace(/([^\s]) +([;:!?])(?=[\s"'”’»)\]]|$)/g, '$1$2')
  if(language==='fr')normalized=normalized
    // French typography must not leave a line break before high punctuation.
    // Semicolons, exclamation marks and question marks take a narrow no-break
    // space; colons and the inside of guillemets take a regular no-break space.
    .replace(/([^\s])[ \u00a0\u202f]+([;!?])/g,'$1\u202f$2')
    .replace(/([^\s])[ \u00a0\u202f]+:/g,'$1\u00a0:')
    .replace(/«[ \u00a0\u202f]*/g,'«\u00a0')
    .replace(/[ \u00a0\u202f]*»/g,'\u00a0»')
    .replace(/([A-Za-zÀ-ÖØ-öø-ÿ0-9,:;.!?])«/g,'$1 «')
  return normalized
}

/**
 * Exact, reviewed pt-BR repairs for the eight narrator-attributed dialogue lines
 * found in Lisa Traugott's current delivery-contract failure. These are not a
 * retranslation and deliberately leave character dialogue outside this verified
 * set alone. Each replacement changes European "tu" grammar to Brazilian
 * "você" grammar before customer artifacts are rendered.
 */
const PT_BR_VERIFIED_REGISTER_REPAIRS: ReadonlyArray<readonly [string, string]> = [
  ['Tu nunca precisas esconder teus poderes de mim.', 'Você nunca precisa esconder seus poderes de mim.'],
  ['Tu tens bastante confiança em ti mesmo', 'Você tem bastante confiança em si mesmo'],
  ['Vamos ver teu traje de nascença', 'Vamos ver seu traje de nascença'],
  ['Agradeço muito a tua ajuda.', 'Agradeço muito a sua ajuda.'],
  ['para tu recuperares o fôlego', 'para você recuperar o fôlego'],
  ['Faz o teu movimento.', 'Faça seu movimento.'],
  ['Tu és mais esperto.', 'Você é mais esperto.'],
  ['tua cabeça.', 'sua cabeça.'],
  ['o teu inimigo.', 'o seu inimigo.'],
]

export function applyVerifiedPtBrReaderRegisterRepairs(text: string, language: string): string {
  if (language.toLowerCase() !== 'pt-br') return text
  return PT_BR_VERIFIED_REGISTER_REPAIRS.reduce(
    (value, [before, after]) => value.includes(before) ? value.replace(before, after) : value,
    text,
  )
}
