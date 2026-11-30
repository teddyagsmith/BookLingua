import test from 'node:test'
import assert from 'node:assert/strict'
import { applyVerifiedPtBrReaderRegisterRepairs, normalizeApostrophes, normalizeQuotes, normalizeTypography } from '../lib/typography'

test('straight apostrophes between letters become typographic ones', () => {
  // The exact mixture found in the delivered French: same paragraph, both forms.
  const delivered = "c'est leur flexibilité. Vous n’avez pas besoin de bouleverser d'obscurité"
  const fixed = normalizeApostrophes(delivered)
  assert.equal(fixed, "c’est leur flexibilité. Vous n’avez pas besoin de bouleverser d’obscurité")
  assert.doesNotMatch(fixed, /'/)
})

test('apostrophe rule never touches quotation marks', () => {
  // A straight quote around a word is not an elision and must be left for quote handling.
  assert.equal(normalizeApostrophes(`He said 'hello' to me`), `He said 'hello' to me`)
  assert.equal(normalizeApostrophes(`'Twas the night`), `'Twas the night`)
})

test('quotation marks follow the target language convention', () => {
  assert.equal(normalizeQuotes('Er sagte "Hallo" laut.', 'de'), 'Er sagte „Hallo“ laut.')
  assert.equal(normalizeQuotes('Il a dit "bonjour" ici.', 'fr'), 'Il a dit «\u00A0bonjour\u00A0» ici.')
  assert.equal(normalizeQuotes('Dijo "hola" ayer.', 'es-es'), 'Dijo «hola» ayer.')
  assert.equal(normalizeQuotes('Ele disse "olá" hoje.', 'pt-br'), 'Ele disse “olá” hoje.')
  // Mixed English and German marks in one German paragraph, the delivered pattern.
  assert.equal(normalizeQuotes('„eins“ und "zwei"', 'de'), '„eins“ und „zwei“')
})

test('unbalanced quotes are left alone rather than guessed at', () => {
  const unbalanced = 'Er sagte "Hallo und ging.'
  assert.equal(normalizeQuotes(unbalanced, 'de'), unbalanced)
})

test('German normalisation repairs an English closing quote split across nodes', () => {
  assert.equal(normalizeQuotes('Ende der Rede.”', 'de'), 'Ende der Rede.“')
})

test('visible numeric quote entities are decoded before German normalisation', () => {
  assert.equal(normalizeTypography('&#x201C;Hallo&#x201D;', 'de'), '„Hallo“')
})

test('visible named German quote entities are decoded before register validation', () => {
  assert.equal(normalizeTypography('&bdquo;Du hältst die Geldbörse&hellip;&rdquo;', 'de'), '„Du hältst die Geldbörse…“')
})

test('normalisation leaves languages without a configured convention untouched', () => {
  assert.equal(normalizeQuotes('He said "hi".', 'ja'), 'He said "hi".')
})

test('full pass fixes apostrophes, quotes and ellipses together', () => {
  const out = normalizeTypography(`Elle a dit "c'est fini"... vraiment`, 'fr')
  assert.equal(out, 'Elle a dit «\u00A0c’est fini\u00A0»… vraiment')
})

test('visible punctuation entities are decoded before language normalisation', () => {
  assert.equal(normalizeTypography('N&apos;oubliez pas &quot;ceci&quot;.', 'fr'), 'N’oubliez pas «\u00A0ceci\u00A0».')
  assert.equal(normalizeTypography('&amp;quot;Teste&amp;quot;', 'pt-br'), '“Teste”')
})

test('French guillemets have exactly one no-break inner space', () => {
  assert.equal(normalizeTypography('souligne que«   Les zones bleues   »', 'fr'), 'souligne que « Les zones bleues »')
})

test('French high punctuation and guillemets use their required non-breaking spaces', () => {
  assert.equal(
    normalizeTypography('Attention ! Oui ; pourquoi ? Voici : « texte »', 'fr'),
    'Attention ! Oui ; pourquoi ? Voici : « texte »',
  )
})

test('French gen-2 Extreme text normalises high punctuation before delivery', () => {
  // Real stored pass-2 text from Extreme Medical Services from Vellum, fr gen 2.
  const stored = '« Donne-moi le glucagon, » dit Brynne Garvey. « Tout de suite ! »'
  const normalized = normalizeTypography(stored, 'fr')
  assert.equal(normalized, stored)
  assert.doesNotMatch(normalized, / [;:!?]/)
})

test('all-language typography normalisation collapses duplicate horizontal whitespace', () => {
  assert.equal(normalizeTypography('Sentence.  Word\nNext\t\tword', 'de'), 'Sentence. Word\nNext word')
  assert.equal(normalizeTypography('Bonjour\u00a0:  texte', 'fr'), 'Bonjour\u00a0: texte')
})

test('the verified pt-BR repair uses Brazilian você forms without re-translating dialogue', () => {
  const repaired = applyVerifiedPtBrReaderRegisterRepairs(
    '— Tu nunca precisas esconder teus poderes de mim. — Tu tens bastante confiança em ti mesmo. ' +
    'Faz o teu movimento. Tu és mais esperto. Para de deixá-lo entrar na tua cabeça. Assusta o teu inimigo.',
    'pt-br',
  )
  assert.equal(repaired, '— Você nunca precisa esconder seus poderes de mim. — Você tem bastante confiança em si mesmo. ' +
    'Faça seu movimento. Você é mais esperto. Para de deixá-lo entrar na sua cabeça. Assusta o seu inimigo.')
  assert.equal(applyVerifiedPtBrReaderRegisterRepairs('Tu nunca precisas esconder teus poderes de mim.', 'pt-pt'), 'Tu nunca precisas esconder teus poderes de mim.')
})

test('stray spaces before punctuation from the source are removed in every language', () => {
  const src = 'Hannah-Jones, Nikole The New York Times Magazine , et al., The 1619 Project'
  for (const language of ['es-es', 'es-latam', 'pt-br', 'de', 'fr']) {
    assert.equal(normalizeTypography(src, language), 'Hannah-Jones, Nikole The New York Times Magazine, et al., The 1619 Project')
  }
  assert.equal(normalizeTypography('¿Vienes ? Sí !', 'es-es'), '¿Vienes? Sí!')
  assert.equal(normalizeTypography('Version .NET and .5 mm', 'de'), 'Version .NET and .5 mm')
  // French high punctuation keeps its required no-break space.
  assert.equal(normalizeTypography('Vraiment ?', 'fr'), 'Vraiment\u202f?')
})
