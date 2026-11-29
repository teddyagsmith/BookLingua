import test from 'node:test'
import assert from 'node:assert/strict'
import { buildTranslationBrief, renderTranslationBriefPrompt, titleRetentionReasonFromBrief, translationBriefFingerprint, verifiedExplanatoryNotesFromBrief } from '../lib/translation-brief'

test('brief is versioned per language and tied to the source fingerprint', () => {
  const brief = buildTranslationBrief({
    language: 'fr',
    sourceManifestFingerprint: 'abc123',
    approvedAt: '2026-08-12T00:00:00.000Z',
    decisions: [
      { term: 'Moonroot', type: 'invented_term', decision: 'keep' },
      { term: 'miles', type: 'measurement', decision: 'replace', replacement: 'kilomètres' },
    ],
  })
  assert.equal(brief.schemaVersion, '1.0')
  assert.equal(brief.language, 'fr')
  assert.equal(brief.sourceManifestFingerprint, 'abc123')
  assert.equal(brief.items.length, 2)
})

test('the same immutable brief renders explicit instructions for both model passes', () => {
  const brief = buildTranslationBrief({
    language: 'fr', sourceManifestFingerprint: 'abc123', approvedAt: '2026-08-12T00:00:00.000Z',
    decisions: [{ term: 'Moonroot', decision: 'keep' }],
  })
  const pass1Prompt = renderTranslationBriefPrompt(brief)
  const pass2Prompt = renderTranslationBriefPrompt(brief)
  assert.equal(pass1Prompt, pass2Prompt)
  assert.match(pass1Prompt, /Moonroot/)
  assert.match(pass1Prompt, /abc123/)
})

test('an explicit author title-retention instruction supplies the Notes reason',()=>{
  const brief=buildTranslationBrief({language:'pt-br',sourceManifestFingerprint:'source',approvedAt:'2026-11-29T00:00:00.000Z',decisions:[{term:'Moonroot',decision:'keep'}]})
  assert.equal(titleRetentionReasonFromBrief(brief,'Moonroot'),'Title kept unchanged in English at the author’s request.')
  assert.equal(titleRetentionReasonFromBrief(brief,'Other Title'),undefined)
})

test('brief fingerprint is stable across PostgreSQL JSONB key reordering', () => {
  const brief = buildTranslationBrief({ language: 'fr', sourceManifestFingerprint: 'source', approvedAt: '2026-08-13T00:00:00.000Z', decisions: [{ term: 'Moonroot', decision: 'keep' }] })
  const reordered: any = { items: brief.items.map(item => ({ targetInstruction:item.targetInstruction, authorDecision:item.authorDecision, sourceTerm:item.sourceTerm, id:item.id })), approvalSource:brief.approvalSource, schemaVersion:brief.schemaVersion, approvedAt:brief.approvedAt, sourceManifestFingerprint:brief.sourceManifestFingerprint, revision:brief.revision, language:brief.language }
  assert.equal(translationBriefFingerprint(reordered), translationBriefFingerprint(brief))
})

test('German briefs carry article-country and book-wide explanation guidance into both passes',()=>{
  const brief=buildTranslationBrief({language:'de',sourceManifestFingerprint:'source',approvedAt:'2026-10-05T00:00:00.000Z',decisions:[{term:'DMV',decision:'footnote'}]})
  const prompt=renderTranslationBriefPrompt(brief)
  assert.match(prompt,/first source occurrence only/)
  assert.match(prompt,/die Slowakei, die Schweiz, die Türkei, der Iran/)
  assert.match(prompt,/in der Slowakei/)
})

test('author-approved explanatory wording is wired into the deterministic book-wide gate',()=>{
  const brief=buildTranslationBrief({language:'de',sourceManifestFingerprint:'source',approvedAt:'2026-10-29T00:00:00.000Z',decisions:[{
    term:'FDA',decision:'footnote',targetTerm:'FDA',explanatoryNote:'US-amerikanische Lebensmittel- und Arzneimittelbehörde',
  }]})
  assert.deepEqual(verifiedExplanatoryNotesFromBrief(brief),[{
    sourceTerm:'FDA',targetTerm:'FDA',canonicalNote:'US-amerikanische Lebensmittel- und Arzneimittelbehörde',
  }])
})

test('a manually malformed legacy explanatory brief still fails validation',()=>{
  const brief={...buildTranslationBrief({language:'de',sourceManifestFingerprint:'source',approvedAt:'2026-10-29T00:00:00.000Z',decisions:[{term:'FDA',decision:'footnote'}]}),items:[{id:'legacy',sourceTerm:'FDA',authorDecision:'footnote',targetInstruction:'Explain once.'}]}
  assert.throws(()=>verifiedExplanatoryNotesFromBrief(brief),/lacks canonical target wording: FDA/)
})

test('scanner footnote choices without wording are materialised deterministically for German and Spanish',()=>{
  for (const [language,targetTerm,canonicalNote] of [
    ['de','Highschool','Highschool: die amerikanische Oberstufe'],
    ['es-es','instituto','Instituto: escuela secundaria estadounidense'],
  ]) {
    const brief=buildTranslationBrief({language,sourceManifestFingerprint:'source',approvedAt:'2026-11-21T00:00:00.000Z',decisions:[{term:'high school',decision:'footnote'}]})
    assert.deepEqual(verifiedExplanatoryNotesFromBrief(brief),[{sourceTerm:'high school',targetTerm,canonicalNote}])
    assert.match(brief.items[0].targetInstruction,new RegExp(targetTerm))
  }
})
