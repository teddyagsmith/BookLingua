import test from 'node:test'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'
import {
  checkCrossLanguageParity, checkDeliveredDocx, checkFinalReviewWordParity, checkUploadedObject,
  describeFailures, inspectDeliveredDocx,
} from '../lib/delivery-contract'

/** A minimal DOCX shaped like the ones this pipeline delivers. */
function docx(options: {
  paragraphs?: number; headings?: number; italic?: number; superscript?: number
  defaultStyle?: boolean; text?: string
} = {}): Buffer {
  const headings = options.headings ?? 2
  const paragraphs = options.paragraphs ?? 4
  const body = [
    ...Array.from({ length: headings }, (_, index) => `<w:p ><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Kapitel ${index + 1}</w:t></w:r></w:p>`),
    ...Array.from({ length: paragraphs - headings }, () => `<w:p ><w:pPr><w:pStyle w:val="ListParagraph"/></w:pPr><w:r><w:t>${options.text ?? 'Erobern Sie Ihre Langlebigkeit.'}</w:t></w:r></w:p>`),
    ...Array.from({ length: options.italic ?? 2 }, () => '<w:p ><w:r><w:rPr><w:i/></w:rPr><w:t>kursiv</w:t></w:r></w:p>'),
    ...Array.from({ length: options.superscript ?? 3 }, () => '<w:p ><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>1</w:t></w:r></w:p>'),
  ].join('')
  const zip: any = new AdmZip()
  zip.addFile('word/document.xml', Buffer.from(`<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>`))
  zip.addFile('word/styles.xml', Buffer.from(options.defaultStyle === false
    ? '<w:styles><w:style w:styleId="Heading1"><w:basedOn w:val="Normal"/></w:style></w:styles>'
    : '<w:styles><w:style w:default="1" w:styleId="Normal"/><w:style w:styleId="Heading1"><w:basedOn w:val="Normal"/></w:style></w:styles>'))
  return zip.toBuffer()
}

const expectation = {
  language: 'de',
  genre: 'Self-Help',
  readerRegister: 'formal' as const,
  styles: { Heading1: 2 },
  paragraphs: 9,
  emphasis: { italic: 2, bold: 0, superscript: 3 },
}

test('a delivered file that matches the contract raises nothing', () => {
  assert.deepEqual(checkDeliveredDocx(inspectDeliveredDocx(docx()), expectation), [])
})

test('a document with no default style fails, because Pages renders it as one style', () => {
  const failures = checkDeliveredDocx(inspectDeliveredDocx(docx({ defaultStyle: false })), expectation)
  assert.deepEqual(failures.map(failure => failure.code), ['NO_DEFAULT_STYLE'])
})

test('lost headings and lost emphasis are separate failures, not warnings', () => {
  const lostHeadings = checkDeliveredDocx(inspectDeliveredDocx(docx({ headings: 0 })), expectation)
  assert.ok(lostHeadings.some(failure => failure.code === 'HEADING_COUNT'))
  const lostEmphasis = checkDeliveredDocx(inspectDeliveredDocx(docx({ italic: 0, superscript: 0 })), expectation)
  assert.equal(lostEmphasis.filter(failure => failure.code === 'EMPHASIS_MISSING').length, 2)
  assert.match(describeFailures(lostEmphasis), /delivered none/)
})

test('the whitespace and apostrophe corruptions that shipped are caught in the delivered text', () => {
  const spaced = checkDeliveredDocx(inspectDeliveredDocx(docx({ text: 'Sie haben es geglaubt .' })), expectation)
  assert.ok(spaced.some(failure => failure.code === 'SPACED_PUNCTUATION'))
  const straight = checkDeliveredDocx(inspectDeliveredDocx(docx({ text: "Vous n'avez rien fait" })), { ...expectation, language: 'fr' })
  assert.ok(straight.some(failure => failure.code === 'ASCII_APOSTROPHE'))
})

test('French accepts required no-break punctuation spaces but rejects plain ones', () => {
  const frenchExpectation = { ...expectation, language: 'fr' }
  const valid = checkDeliveredDocx(
    inspectDeliveredDocx(docx({ text: 'Bonjour\u202f! Oui\u202f; vraiment\u202f? Voici\u00a0: «\u00a0texte\u00a0»' })),
    frenchExpectation,
  )
  assert.ok(!valid.some(failure => failure.code === 'SPACED_PUNCTUATION'))
  const invalid = checkDeliveredDocx(
    inspectDeliveredDocx(docx({ text: 'Bonjour ! Voici : du texte' })),
    frenchExpectation,
  )
  assert.ok(invalid.some(failure => failure.code === 'SPACED_PUNCTUATION'))
})

test('empty text elements between populated runs hard-fail',()=>{
  const broken=docx({text:'links'})
  const zip:any=new AdmZip(broken),xml=zip.getEntry('word/document.xml').getData().toString('utf8')
  zip.updateFile('word/document.xml',Buffer.from(xml.replace('<w:t>links</w:t>','<w:t>links</w:t></w:r><w:r><w:t></w:t></w:r><w:r><w:t> rechts</w:t>')))
  const failures=checkDeliveredDocx(inspectDeliveredDocx(zip.toBuffer()),{...expectation,paragraphs:9})
  assert.ok(failures.some(failure=>failure.code==='EMPTY_TEXT_BETWEEN_RUNS'))
})

test('structural empty text is counted but allowed when a drawing carries the run',()=>{
  const structural=docx({text:'links'})
  const zip:any=new AdmZip(structural),xml=zip.getEntry('word/document.xml').getData().toString('utf8')
  zip.updateFile('word/document.xml',Buffer.from(xml.replace('<w:t>links</w:t>','<w:t></w:t><w:drawing/>')))
  const facts=inspectDeliveredDocx(zip.toBuffer())
  assert.equal(facts.emptyTextTotal,1)
  assert.equal(facts.prohibitedEmptyTextRuns,0)
  assert.ok(!checkDeliveredDocx(facts,{...expectation,paragraphs:9}).some(failure=>failure.code==='EMPTY_TEXT_BETWEEN_RUNS'))
})

test('German delivery rejects ASCII, guillemet and mixed quote pairs',()=>{
  for(const [text,code] of [['Er sagte "Hallo".','GERMAN_ASCII_QUOTES'],['Er sagte «Hallo».','GERMAN_GUILLEMETS'],['Er sagte “Hallo”.','GERMAN_MIXED_QUOTES']] as const){
    const failures=checkDeliveredDocx(inspectDeliveredDocx(docx({text})),expectation)
    assert.ok(failures.some(failure=>failure.code===code),`${code} for ${text}`)
  }
  assert.ok(!checkDeliveredDocx(inspectDeliveredDocx(docx({text:'Er sagte „Hallo“.'})),expectation).some(failure=>failure.code.startsWith('GERMAN_')))
})

test('Final and accepted Review word counts may differ only by the small review-guide tolerance',()=>{
  const final=inspectDeliveredDocx(docx({text:Array.from({length:100},()=> 'Wort').join(' ')}))
  const near={...final,acceptedWordCount:final.acceptedWordCount+40}
  const far={...final,acceptedWordCount:final.acceptedWordCount+120}
  assert.deepEqual(checkFinalReviewWordParity(final,near),[])
  assert.equal(checkFinalReviewWordParity(final,far)[0].code,'FINAL_REVIEW_WORD_COUNT')
})

test('register drift fails the delivered German file', () => {
  const failures = checkDeliveredDocx(inspectDeliveredDocx(docx({ text: 'Beginne damit, deine Spaziergänge einzubauen.' })), expectation)
  const register = failures.find(failure => failure.code === 'READER_REGISTER')
  assert.ok(register, 'expected a register failure')
  assert.match(register!.detail, /wrong form of address for a formal book/)
})

test('German romance dialogue inside low-high quotes does not violate narration register',()=>{
  const facts=inspectDeliveredDocx(docx({text:'Mara sagte: „Du bedeutest mir alles, dein Herz gehört zu mir.“'}))
  assert.deepEqual(checkDeliveredDocx(facts,{...expectation,genre:'Romance'}).filter(f=>f.code==='READER_REGISTER'),[])
})

test('consecutive speaker-labelled dialogue does not trigger reader register drift',()=>{
  const facts=inspectDeliveredDocx(docx({text:'Martha: Du hörst mir nicht zu.\nJoe: Ich muss dich im Auge behalten.'}))
  assert.deepEqual(checkDeliveredDocx(facts,{...expectation,genre:'Self-Help'}).filter(f=>f.code==='READER_REGISTER'),[])
})

test('German self-help instruction outside quotes remains a hard register failure',()=>{
  const facts=inspectDeliveredDocx(docx({text:'Beginne damit, deine Gewohnheiten zu prüfen.'}))
  const failure=checkDeliveredDocx(facts,{...expectation,genre:'Self-Help'}).find(f=>f.code==='READER_REGISTER')
  assert.ok(failure)
  assert.equal(failure!.severity,undefined)
})

test('languages of one order must be structurally the same book', () => {
  const base = inspectDeliveredDocx(docx())
  assert.deepEqual(checkCrossLanguageParity({ fr: base, de: inspectDeliveredDocx(docx()) }), [])
  const failures = checkCrossLanguageParity({ fr: base, de: inspectDeliveredDocx(docx({ headings: 1, paragraphs: 8 })) })
  assert.ok(failures.some(failure => failure.code === 'PARITY_PARAGRAPHS'))
  assert.ok(failures.some(failure => failure.code === 'PARITY_STYLES'))
})

test('an upload that never reached storage cannot report success', () => {
  const sent = Buffer.from('replacement bytes')
  const previous = { fileId: 'drive-1', sizeBytes: 137070, modifiedTime: '2026-09-05T13:19:21Z' }
  // Exactly the 14:20 case: the provider is still serving the object from 13:19.
  const stale = checkUploadedObject(sent, previous, previous)
  assert.ok(stale.some(failure => failure.code === 'UPLOAD_NOT_APPLIED'))
  assert.ok(stale.some(failure => failure.code === 'UPLOAD_SIZE'))
  const applied = checkUploadedObject(sent, { fileId: 'drive-1', sizeBytes: sent.length, modifiedTime: '2026-09-05T16:02:00Z' }, previous)
  assert.deepEqual(applied, [])
})
