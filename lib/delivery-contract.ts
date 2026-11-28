import AdmZip from 'adm-zip'
import { createHash } from 'crypto'
import { ReaderRegister, readerRegisterViolations, languageHasReaderRegister } from './reader-register'
import { quoteStyle } from './typography'

/**
 * The delivery contract.
 *
 * Every other check in this pipeline reads the pipeline's own records: the manifest it
 * wrote, the batches it cached, the upload call that returned success. Twice in one day
 * that produced a "delivered" report against files that said something else. This module
 * only ever reads the bytes a customer receives, and the object the storage provider is
 * actually serving afterwards.
 */

export interface DocxFacts {
  paragraphs: number
  /** Paragraph counts by named style, e.g. Title, Heading1, Heading2, Heading3. */
  styles: Record<string, number>
  italicRuns: number
  boldRuns: number
  superscriptRuns: number
  hasDefaultStyle: boolean
  text: string
  /** Text a reader sees after accepting the Review file's deletions. */
  acceptedText: string
  acceptedWordCount: number
  /** Every empty w:t in document.xml, including justified structural containers. */
  emptyTextTotal: number
  /** Empty w:t nodes that can affect a visible text boundary or have no structural role. */
  prohibitedEmptyTextRuns: number
  /** Backwards-compatible alias for prohibited empty text boundaries. */
  emptyTextBetweenRuns: number
  germanQuotes: { germanPairs: number; asciiMarks: number; guillemetMarks: number; mixedMarks: number; unbalancedGermanMarks: number }
}

const RUN = { italic: /<w:i\s*\/>/g, bold: /<w:b\s*\/>/g, superscript: /w:vertAlign w:val="superscript"/g }

function decodeText(value:string):string{return value.replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,'&')}
export function deliveredWordCount(value:string):number{return value.match(/[A-Za-zÀ-ÖØ-öø-ÿĀ-ž0-9]+(?:[’'\-][A-Za-zÀ-ÖØ-öø-ÿĀ-ž0-9]+)*/g)?.length||0}

export function inspectGermanQuotes(value:string):DocxFacts['germanQuotes']{
  const asciiMarks=(value.match(/"/g)||[]).length
  const guillemetMarks=(value.match(/[«»]/g)||[]).length
  let opens=0,closes=0
  for(const mark of value.match(/[„“]/g)||[]){
    if(mark==='„')opens++;else closes++
  }
  return{germanPairs:Math.min(opens,closes),asciiMarks,guillemetMarks,mixedMarks:(value.match(/”/g)||[]).length,unbalancedGermanMarks:Math.abs(opens-closes)}
}

/** Read a delivered DOCX the way a reader's word processor would: from its own bytes. */
export function inspectDeliveredDocx(buffer: Buffer): DocxFacts {
  const zip: any = new AdmZip(buffer)
  const documentEntry = zip.getEntry('word/document.xml')
  if (!documentEntry) throw new Error('Delivered DOCX has no word/document.xml')
  const document = documentEntry.getData().toString('utf8')
  const styles = zip.getEntry('word/styles.xml')?.getData().toString('utf8') || ''
  const byStyle: Record<string, number> = {}
  for (const match of Array.from(document.matchAll(/<w:pStyle w:val="([^"]+)"/g)) as RegExpMatchArray[]) {
    byStyle[match[1]] = (byStyle[match[1]] || 0) + 1
  }
  const paragraphMarkup=(Array.from(document.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)) as RegExpMatchArray[]).map(match=>match[0])
  const text=paragraphMarkup.map(paragraph => (Array.from(paragraph.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)) as RegExpMatchArray[]).map(match=>decodeText(match[1])).join('')).join('\n')
  let emptyTextTotal=0,prohibitedEmptyTextRuns=0
  const acceptedText=paragraphMarkup.map(paragraph=>{
    const values=(Array.from(paragraph.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)) as RegExpMatchArray[]).map(match=>decodeText(match[1]))
    const hasVisibleText=values.some(Boolean)
    const structuralOnly=!hasVisibleText&&/<(?:w:drawing|w:object|w:fldChar|w:instrText|w:br|w:bookmarkStart|w:sectPr|w:pageBreakBefore)\b/.test(paragraph)
    values.forEach(value=>{if(!value){emptyTextTotal++;if(hasVisibleText||!structuralOnly)prohibitedEmptyTextRuns++}})
    const runs=(Array.from(paragraph.matchAll(/<w:r\b[^>]*>[\s\S]*?<\/w:r>/g)) as RegExpMatchArray[]).map(match=>match[0])
    const struck=(run:string)=>/<w:strike\b(?![^>]*\bw:val="(?:false|0|off)")[^>]*\/>/.test(run)
    return runs.filter(run=>!struck(run)).flatMap(run=>(Array.from(run.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)) as RegExpMatchArray[]).map(match=>decodeText(match[1]))).join('')
  }).join('\n')
  return {
    paragraphs: (document.match(/<w:p[ >]/g) || []).length,
    styles: byStyle,
    italicRuns: (document.match(RUN.italic) || []).length,
    boldRuns: (document.match(RUN.bold) || []).length,
    superscriptRuns: (document.match(RUN.superscript) || []).length,
    // Without a style flagged default, Pages renders every paragraph as the first style
    // it finds. LibreOffice guesses sanely, which is how this shipped unnoticed.
    hasDefaultStyle: /w:default="1"/.test(styles),
    text,acceptedText,acceptedWordCount:deliveredWordCount(acceptedText),emptyTextTotal,prohibitedEmptyTextRuns,emptyTextBetweenRuns:prohibitedEmptyTextRuns,
    germanQuotes:inspectGermanQuotes(acceptedText),
  }
}

export interface DeliveryExpectation {
  language: string
  /** Narration-only text when source structure can identify transcript dialogue. */
  readerRegisterText?: string
  genre?: string
  readerRegister: ReaderRegister
  /** Required paragraph counts per style. Structure must survive translation unchanged. */
  styles: Record<string, number>
  /** Source-preserving formats may retain additional styled layout paragraphs. */
  minimumStyles?: Record<string,number>
  /** Omitted when the writer adds layout paragraphs the node count cannot predict. */
  paragraphs?: number
  /** The delivered file can never hold fewer paragraphs than the document has nodes. */
  minimumParagraphs?: number
  emphasis: { italic: number; bold: number; superscript: number }
  /** Emphasis run counts vary slightly by language. Absence is the real failure. */
  emphasisTolerance?: number
}

const CORRUPTION = [
  { code: 'SPACED_PUNCTUATION', pattern: / [.,;:!?](?!\d)/g, describe: 'space before punctuation' },
  { code: 'DOUBLE_SPACE', pattern: /\S {2,}\S/g, describe: 'collapsed whitespace missing' },
  { code: 'ASCII_APOSTROPHE', pattern: /[A-Za-zÀ-ÿ]'[A-Za-zÀ-ÿ]/g, describe: 'straight apostrophe between letters' },
]

/**
 * French has mandatory non-breaking spaces before high punctuation. Keep the
 * ordinary-space failure, but express the exception rather than relying on a
 * generic ASCII-space regex to happen not to match U+00A0/U+202F.
 */
function corruptionChecks(language: string) {
  if (language === 'fr') {
    return [
      { code: 'SPACED_PUNCTUATION', pattern: / [.,;:!?](?!\d)/g, describe: 'plain space before punctuation (French requires a no-break space)' },
      ...CORRUPTION.slice(1),
    ]
  }
  return CORRUPTION
}

export interface ContractFailure { code: string; detail: string; severity?: 'warning' }

function escapePattern(value:string):string{return value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}

/** Remove character dialogue before evaluating the narrator/author's reader address. */
export function stripQuotedSpeech(text:string,language:string):string{
  const style=quoteStyle(language)
  let prose=text
  if(style){
    const open=style.open.trim(),close=style.close.trim()
    prose=prose.replace(new RegExp(`${escapePattern(open)}[\\s\\S]*?${escapePattern(close)}`,'g'),' ')
  }
  prose=prose.replace(/^[-\u2013\u2014\u2015]\s*.*$/gm,' ')
  const lines=prose.split('\n')
  const speakerLine=(value:string)=>/^[A-ZÀ-ÖØ-Þa-zà-öø-ɏ][A-Za-zÀ-ɏ.'’ -]{0,38}:\s+\S/.test(value.trim())
  // Interview and scripted examples often use unquoted NAME: dialogue. Remove
  // only consecutive speaker-labelled lines, not isolated author headings.
  return lines.map((line,index)=>speakerLine(line)&&(speakerLine(lines[index-1]||'')||speakerLine(lines[index+1]||''))?' ':line).join('\n')
}

const FICTION_GENRES=/romance|fantasy|romantasy|fiction|young adult|\bya\b|children|middle grade|thriller|mystery|horror|erotic/i

/**
 * Assertions on the delivered file. A failure here fails the build; nothing in this list
 * is a warning, because every item on it has shipped to a customer at least once.
 */
export function checkDeliveredDocx(facts: DocxFacts, expectation: DeliveryExpectation): ContractFailure[] {
  const failures: ContractFailure[] = []
  if (!facts.hasDefaultStyle) {
    failures.push({ code: 'NO_DEFAULT_STYLE', detail: 'styles.xml declares no w:default="1" style, so Pages will render the whole document in one style' })
  }
  if(facts.prohibitedEmptyTextRuns)failures.push({code:'EMPTY_TEXT_BETWEEN_RUNS',detail:`${facts.prohibitedEmptyTextRuns} prohibited empty w:t elements affect text boundaries or lack a structural role`})
  if (expectation.paragraphs !== undefined && facts.paragraphs !== expectation.paragraphs) {
    failures.push({ code: 'PARAGRAPH_COUNT', detail: `expected ${expectation.paragraphs} paragraphs, delivered ${facts.paragraphs}` })
  }
  if (expectation.minimumParagraphs !== undefined && facts.paragraphs < expectation.minimumParagraphs) {
    failures.push({ code: 'PARAGRAPH_LOSS', detail: `document has ${expectation.minimumParagraphs} nodes but only ${facts.paragraphs} paragraphs were delivered` })
  }
  for (const [style, expected] of Object.entries(expectation.styles)) {
    const actual = facts.styles[style] || 0
    if (actual !== expected) failures.push({ code: 'HEADING_COUNT', detail: `expected ${expected} ${style} paragraphs, delivered ${actual}` })
  }
  for(const [style,minimum] of Object.entries(expectation.minimumStyles||{})){
    const actual=facts.styles[style]||0
    if(actual<minimum)failures.push({code:'HEADING_COUNT',detail:`expected at least ${minimum} ${style} paragraphs, delivered ${actual}`})
  }
  const tolerance = expectation.emphasisTolerance ?? 0.05
  for (const [kind, expected] of Object.entries(expectation.emphasis) as Array<[keyof DeliveryExpectation['emphasis'], number]>) {
    const actual = kind === 'italic' ? facts.italicRuns : kind === 'bold' ? facts.boldRuns : facts.superscriptRuns
    if (expected > 0 && actual === 0) {
      failures.push({ code: 'EMPHASIS_MISSING', detail: `expected about ${expected} ${kind} runs, delivered none` })
    } else if (expected > 0 && Math.abs(actual - expected) > Math.max(2, expected * tolerance)) {
      failures.push({ code: 'EMPHASIS_COUNT', detail: `expected about ${expected} ${kind} runs, delivered ${actual}` })
    }
  }
  for (const check of corruptionChecks(expectation.language)) {
    const matches = facts.text.match(check.pattern)
    if (matches?.length) {
      failures.push({ code: check.code, detail: `${matches.length} instances of ${check.describe}, first at "${matches[0].trim()}"` })
    }
  }
  if(expectation.language==='de'){
    if(facts.germanQuotes.asciiMarks)failures.push({code:'GERMAN_ASCII_QUOTES',detail:`${facts.germanQuotes.asciiMarks} ASCII double-quote marks remain`})
    if(facts.germanQuotes.guillemetMarks)failures.push({code:'GERMAN_GUILLEMETS',detail:`${facts.germanQuotes.guillemetMarks} guillemet marks remain in German text`})
    if(facts.germanQuotes.mixedMarks)failures.push({code:'GERMAN_MIXED_QUOTES',detail:`${facts.germanQuotes.mixedMarks} mixed German quote marks remain`})
  }
  if (languageHasReaderRegister(expectation.language)) {
    const violations = readerRegisterViolations(stripQuotedSpeech(expectation.readerRegisterText??facts.text,expectation.language), expectation.language, expectation.readerRegister)
    if (violations.length) {
      failures.push({
        code: 'READER_REGISTER',
        detail: `${violations.length} uses of the wrong form of address for a ${expectation.readerRegister} book, e.g. "${violations[0].excerpt}"`,
        ...(FICTION_GENRES.test(expectation.genre||'')?{severity:'warning' as const}:{}),
      })
    }
  }
  return failures
}

/** Review includes a short reader guide, so allow only that small fixed/relative delta. */
export function checkFinalReviewWordParity(finalFacts:DocxFacts,reviewFacts:DocxFacts):ContractFailure[]{
  const delta=reviewFacts.acceptedWordCount-finalFacts.acceptedWordCount
  const tolerance=Math.max(80,Math.ceil(finalFacts.acceptedWordCount*0.002))
  return Math.abs(delta)>tolerance?[{code:'FINAL_REVIEW_WORD_COUNT',detail:`Final has ${finalFacts.acceptedWordCount} accepted words; Review has ${reviewFacts.acceptedWordCount} (delta ${delta}, tolerance ${tolerance})`}]:[]
}

/**
 * Languages of one order must be the same book. A heading that exists in three languages
 * and not the fourth is a structural failure, not a translation choice.
 */
export function checkCrossLanguageParity(factsByLanguage: Record<string, DocxFacts>): ContractFailure[] {
  const languages = Object.keys(factsByLanguage)
  if (languages.length < 2) return []
  const failures: ContractFailure[] = []
  const [reference, ...rest] = languages
  const base = factsByLanguage[reference]
  for (const language of rest) {
    const other = factsByLanguage[language]
    if (other.paragraphs !== base.paragraphs) {
      failures.push({ code: 'PARITY_PARAGRAPHS', detail: `${language} has ${other.paragraphs} paragraphs against ${reference} with ${base.paragraphs}` })
    }
    for (const style of Array.from(new Set(Object.keys(base.styles).concat(Object.keys(other.styles))))) {
      if ((base.styles[style] || 0) !== (other.styles[style] || 0)) {
        failures.push({ code: 'PARITY_STYLES', detail: `${language} has ${other.styles[style] || 0} ${style} against ${reference} with ${base.styles[style] || 0}` })
      }
    }
  }
  return failures
}

export interface UploadedObject {
  fileId: string
  sizeBytes: number
  modifiedTime?: string
  checksum?: string
}

/**
 * Read-back after upload. The only evidence that counts is the object the provider hands
 * back when asked for it fresh by id: an upload call returning success proves nothing,
 * and a read-back that passes against a stale object is worse than no read-back at all.
 */
export function checkUploadedObject(sent: Buffer, served: UploadedObject, previous?: UploadedObject): ContractFailure[] {
  const failures: ContractFailure[] = []
  if (served.sizeBytes !== sent.length) {
    failures.push({ code: 'UPLOAD_SIZE', detail: `sent ${sent.length} bytes, provider is serving ${served.sizeBytes} for ${served.fileId}` })
  }
  const digest = createHash('sha256').update(sent).digest('hex')
  if (served.checksum && served.checksum !== digest) {
    failures.push({ code: 'UPLOAD_CHECKSUM', detail: `checksum mismatch for ${served.fileId}` })
  }
  if (previous && previous.fileId === served.fileId) {
    if (previous.sizeBytes === served.sizeBytes && previous.modifiedTime && previous.modifiedTime === served.modifiedTime) {
      failures.push({
        code: 'UPLOAD_NOT_APPLIED',
        detail: `${served.fileId} is unchanged since ${previous.modifiedTime}; the replacement did not reach storage`,
      })
    }
  }
  return failures
}

export function describeFailures(failures: ContractFailure[]): string {
  return failures.map(failure => `${failure.code}: ${failure.detail}`).join('; ')
}

/** Throwing form, for use at the delivery boundary. */
export function assertDeliveryContract(failures: ContractFailure[], context: string): void {
  if (failures.length) throw new Error(`Delivery contract failed for ${context} — ${describeFailures(failures)}`)
}
