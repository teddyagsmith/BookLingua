import { createHash } from 'crypto'
import { readFile } from 'fs/promises'
import path from 'path'
import AdmZip from 'adm-zip'
import { SupabaseClient } from '@supabase/supabase-js'
import { parseSemanticDocx, parseSemanticEpub, parseSemanticTxt } from './semantic-parser'
import { evaluateSemanticEligibility, SemanticDocumentV2 } from './semantic-document'
import { createNodeTranslationInput, nodeBatchFingerprint, NodeTranslationInput, NodeTranslationOutput, validateAndMergeNodeOutput } from './node-translation-contract'
import { artifactDocxNodes, buildFinalSemanticDocx, buildSemanticDocx, buildSemanticEpub, buildSemanticEpubFromDocument, buildSemanticReviewDocx, consolidatedArtifactNodes, epubEmphasisByLocation, normalizeEpubImages, resolveBookAuthor } from './semantic-artifacts'
import { buildChapterMap, renderChapterMapCsv, renderChapterMapDocx } from './chapter-map'
import { validateArtifact } from './artifact-validation-v2'
import { storeImmutableArtifact } from './artifact-store'
import { resolvePackageGate } from './package-gate'
import { deriveEditorialQaChangelog, deriveEditorialTranslationNotes, renderTranslationNotes, TranslationNotesV1, validateCustomerTranslationNotes, validateTranslationNotes } from './translation-notes'
import { applyGeneratedTitleAuthorityWithRetry, applyTitleAuthority, resolveTitleAuthority, titlesAreEquivalent } from './authoritative-title'
import { TranslationBriefV1, assertTranslationBriefForSource, translationBriefFingerprint } from './translation-brief'
import { ArtifactType } from './package-manifest'
import { UPLOAD_GUIDE_ASSET_PATH, UPLOAD_GUIDE_SHA256 } from './upload-guide'
import { LaunchPackV1, validateLaunchPack, validateLaunchPackRegister } from './launch-pack-schema'
import { normalizeLegacyLaunchPackForCustomer, renderCustomerLaunchPackDocx } from './customer-delivery-docx'
import { BOOKLINGUA_MODEL_CONFIG } from './model-config'

function assertEpubFootnotePlacementMatchesDocx(epub:Buffer,docx:Buffer):void{
  const lastWord=(value:string)=>(value.match(/([A-Za-zÀ-ÖØ-öø-ÿ]+)[^A-Za-zÀ-ÖØ-öø-ÿ]*$/)||[])[1]||''
  const epubMarkers=new Map<string,string>()
  for(const entry of (new (AdmZip as any)(epub)).getEntries().filter((item:any)=>/\.x?html$/i.test(item.entryName))){
    for(const paragraph of entry.getData().toString('utf8').match(/<p\b[^>]*>[\s\S]*?<\/p>/gi)||[]){
      let before=''
      for(const part of paragraph.split(/(<sup\b[^>]*>[\s\S]*?<\/sup>)/gi)){
        if(/^<sup/i.test(part)&&/#fn\d+/i.test(part)){
          const marker=part.replace(/<[^>]+>/g,'').trim()
          if(/^\d+$/.test(marker))epubMarkers.set(marker,lastWord(before.replace(/<[^>]+>/g,'')))
        }else before+=part
      }
    }
  }
  const xml=new (AdmZip as any)(docx).getEntry('word/document.xml')?.getData().toString('utf8')||''
  const docxMarkers=new Map<string,string>()
  for(const paragraph of xml.match(/<w:p\b[\s\S]*?<\/w:p>/g)||[]){
    let before=''
    for(const run of paragraph.match(/<w:r\b[\s\S]*?<\/w:r>/g)||[]){
      const text=Array.from(run.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g) as IterableIterator<RegExpMatchArray>).map(match=>match[1]).join('')
      if(/w:vertAlign\s+w:val=["']superscript["']/.test(run)&&before.trim())docxMarkers.set(text.trim(),lastWord(before))
      before+=text
    }
  }
  for(const [marker,word] of Array.from(epubMarkers.entries()))if(!word||docxMarkers.get(marker)!==word)throw new Error(`Footnote placement contract failed for ${marker}: EPUB follows ${word||'(nothing)'}, DOCX follows ${docxMarkers.get(marker)||'(nothing)'}`)
}
import { assertCompleteBatchCoverage, createDeterministicSemanticBatches, semanticBatchIdentity } from './semantic-batching'
import { recordModelTelemetry } from './model-telemetry'
import { assertSourceAwareDuplicateParity, assertSourceAwareHeadingDuplicateParity } from './semantic-duplicate-validation'
import { EDITORIAL_PROMPT_VERSION, TRANSLATION_PROMPT_VERSION } from './editorial-prompt'
import { applyVerifiedPtBrReaderRegisterRepairs, normalizeTypography } from './typography'
import { normalizeDialogueTypography } from './dialogue-normalizer'
import { scotsGaelicEditorialGuidance } from './scots-gaelic'
import { ReaderRegister, resolveReaderRegister, readerRegisterPromptLine } from './reader-register'
import { checkDeliveredDocx, checkFinalReviewWordParity, describeFailures, inspectDeliveredDocx } from './delivery-contract'
import { applyBookWideExplanatoryNotes, VerifiedExplanatoryNote } from './explanatory-notes'
import { normalizeGermanTerminology } from './german-terminology'
import { validateEpub } from './epub-validator'

/** Below this share of nodes changed, an editorial pass is treated as having done nothing. */
export const EDITORIAL_MIN_CHANGE_RATIO = 0.01

export type SemanticTranslator = (input: NodeTranslationInput, context: {
  pass: 1 | 2
  language: string
  brief: TranslationBriefV1
  genre?: string
  /** Resolved for every order; the translator must pass it to both passes. */
  readerRegister: ReaderRegister
  readerRegisterPrompt: string
  batchId: string
  batchIndex: number
  batchCount: number
}) => Promise<NodeTranslationOutput>

export interface SemanticPipelineInput {
  supabase: SupabaseClient
  orderId: string
  language: string
  sourceFormat: 'epub' | 'docx' | 'txt'
  source: Buffer
  title: string
  /** A separately verified title translation, used when the source title exists only in metadata. */
  verifiedTranslatedTitle?: string
  verifiedEditorialOverrides?: Array<{ nodeId:string; before:string; after:string }>
  /** Per-order, book-wide terminology/grammar decisions with fail-closed counts. */
  bookWideReplacements?: Array<{ before:string; after:string; expectedCount:number }>
  /** Exact author-approved wording used to make explanation state deterministic. */
  verifiedExplanatoryNotes?: VerifiedExplanatoryNote[]
  /** Non-terminal explanatory-note fallbacks recorded in pipeline events by the caller. */
  explanatoryWarnings?: string[]
  /** Narrow rebuild-only cleanup for legacy target brackets absent from the source. */
  repairUnexpectedExplanatoryBrackets?: boolean
  /** Rebuild-only waiver after a prior immutable build has passed reader review. */
  allowPreviouslyReviewedEditorialReuse?: boolean
  /** Notes-only rebuilds may reuse previously validated Final DOCX bytes verbatim. */
  reusedFinalDocx?: { buffer: Buffer; expectedSha256: string }
  authorName?: string
  genre?: string
  brief: TranslationBriefV1
  notes: TranslationNotesV1
  /** A held remediation may supply the complete customer selection explicitly. */
  customerNotesAreAuthoritative?: boolean
  translate: SemanticTranslator
  allowReviewedStructure?: boolean
  buildId?: string
  launchPack?: Buffer
  dualFormat?: boolean
  modelProvider?: string
  translationModel?: string
  editorialModel?: string
  maxBatchOutputWords?: number
  maxBatchConcurrency?: number
  /** Optional durable-workflow boundary around one provider batch. */
  runBatch?: (context:{pass:1|2;batchIndex:number;batchCount:number;batchId:string}, operation:()=>Promise<NodeTranslationOutput>)=>Promise<NodeTranslationOutput>
  generateTranslatedTitle?: (input: { sourceTitle: string; language: string; retry: boolean }) => Promise<string>
  titleRetentionReason?: string
}

export function applyVerifiedEditorialOverrides(document:SemanticDocumentV2,overrides:NonNullable<SemanticPipelineInput['verifiedEditorialOverrides']>):SemanticDocumentV2{
  if(!overrides.length)return document
  const pending=new Map(overrides.map(item=>[item.nodeId,item]))
  const nodes=document.nodes.map(node=>{
    const override=pending.get(node.id);if(!override)return node
    pending.delete(node.id)
    const text=node.translatedText||'',occurrences=text.split(override.before).length-1,applied=text.split(override.after).length-1
    if(!override.before||!override.after)throw new Error(`Verified editorial override is incomplete at ${node.id}`)
    if(occurrences===0&&applied===1)return node
    if(occurrences!==1||applied!==0)throw new Error(`Verified editorial override does not match exactly once at ${node.id}`)
    return{...node,translatedText:text.replace(override.before,override.after)}
  })
  if(pending.size)throw new Error(`Verified editorial override node missing: ${Array.from(pending.keys()).join(', ')}`)
  return{...document,nodes}
}

export function applyBookWideReplacements(document:SemanticDocumentV2,rules:NonNullable<SemanticPipelineInput['bookWideReplacements']>):SemanticDocumentV2{
  let nodes=document.nodes
  for(const rule of rules){
    const count=nodes.reduce((sum,node)=>sum+((node.translatedText||'').split(rule.before).length-1),0)
    if(!rule.before||!rule.after||count!==rule.expectedCount)throw new Error(`Book-wide replacement count mismatch for "${rule.before}": found ${count}, expected ${rule.expectedCount}`)
    nodes=nodes.map(node=>({...node,translatedText:node.translatedText?.split(rule.before).join(rule.after) ?? null}))
  }
  return{...document,nodes}
}

/**
 * A build is immutable once its package passes, so the identity must cover everything
 * that changes the output. Prompt versions are included: without them, re-running after
 * a prompt change persists new passes but returns the previously completed package,
 * leaving the delivered files untouched.
 */
 /**
 * Bump when parsing or artifact generation changes what the delivered files contain.
 * Prompt versions alone are not enough: a parser or builder change produces different
 * output from identical inputs, and without this the completed package short-circuits
 * and the customer's files never change.
 */
export const PIPELINE_OUTPUT_VERSION = 'output-v15-epub-language-and-dropcap-gate'
 
 export const SEMANTIC_PROMPT_SIGNATURE = `${TRANSLATION_PROMPT_VERSION}+${EDITORIAL_PROMPT_VERSION}+${PIPELINE_OUTPUT_VERSION}`
// Any deterministic artifact-generation change must advance this version so a
// restart cannot reuse a package produced before the new validation/rebuild
// policy existed.
// v13 includes shell-level runtime absence detection (exit 127/stderr) for
// EPUBCheck. The version bump deliberately creates a new immutable generation
// rather than replaying a failed v12 validation report.
// v14 omits paragraph-scale source quotations from automatic customer Notes.
// A policy bump allocates a fresh immutable build instead of replaying v13.
// v15 includes the EPUB3 navigation and package-metadata fix. Existing EPUB
// artifacts were built without it, so they must never be reused.
// v16 preserves non-breaking typography when source DOCX text is reflowed across
// its original formatting runs. Existing French DOCX artifacts can contain
// ordinary spaces before high punctuation and must not be reused.
// v17 normalizes duplicate horizontal whitespace and applies the reviewed pt-BR
// register repair before delivery-contract validation.
// v18 rebuilds title-bearing artifacts after an unchanged generated title is
// retried, rather than reusing partial artifacts with the old title.
// v19 rejects an untranslated pass-2 title node as authority unless it has an
// explicit retention decision, and applies the resolved title across title
// occurrences before Notes and customer artifacts are built.
// v20 removes stray spaces before punctuation during typography normalisation
// (PR #35); builds that failed SPACED_PUNCTUATION under v19 must get a new build
// generation instead of colliding with their immutable failed validation report.
// v21 treats verbatim author-manuscript quotations in Customer Notes as English
// source (no word-list false positives such as "die"), so failed builds re-run.
// v22 adds source-aware Scots/Gaelic preservation plus deterministic dialogue
// typography normalisation. Existing artifacts must be rebuilt, never reused.
export const SEMANTIC_BUILD_POLICY_VERSION = 'semantic-v2-epub-and-notes-v22'

export function readerRegisterNarrationText(nodes:SemanticDocumentV2['nodes']):string{
  const genericLabels=/^(?:note|exercise|example|warning|tip|step|question|answer|summary|remember)$/i
  const labels=nodes.map(node=>node.sourceText.match(/^([A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ .’'\-]{0,40}):\s/)?.[1]?.trim())
  const counts=new Map<string,number>()
  for(const label of labels)if(label&&!genericLabels.test(label))counts.set(label,(counts.get(label)||0)+1)
  return nodes.map((node,index)=>labels[index]&&(counts.get(labels[index]!)||0)>=2?'':node.translatedText||'').join('\n')
}

export function deterministicSemanticBuildId(orderId: string, language: string, sourceHash: string, briefRevision: number, promptSignature: string = SEMANTIC_PROMPT_SIGNATURE, buildPolicyVersion: string = SEMANTIC_BUILD_POLICY_VERSION): string {
  const hex = createHash('sha256').update(`${orderId}:${language}:${sourceHash}:${briefRevision}:${buildPolicyVersion}:${promptSignature}`).digest('hex').slice(0, 32).split('')
  hex[12] = '5'; hex[16] = ((parseInt(hex[16], 16) & 3) | 8).toString(16)
  return `${hex.slice(0,8).join('')}-${hex.slice(8,12).join('')}-${hex.slice(12,16).join('')}-${hex.slice(16,20).join('')}-${hex.slice(20).join('')}`
}

function fingerprint(document: SemanticDocumentV2): string {
  return nodeBatchFingerprint(document.nodes.map(node => ({ id: node.id, text: node.sourceText })))
}

async function persistSemantic(supabase: SupabaseClient, input: { orderId: string; language?: string; buildId?: string; pass: 'source'|'pass1'|'pass2'; document: SemanticDocumentV2; eligibility: string }) {
  const row = { order_id: input.orderId, language: input.language || null, build_id: input.buildId || null, pass: input.pass, schema_version: input.document.schemaVersion, source_hash: input.document.sourceHash, structure_fingerprint: fingerprint(input.document), eligibility: input.eligibility, document: input.document }
  const { error } = await supabase.from('semantic_documents').insert(row)
  if (error && error.code !== '23505') throw new Error(`Semantic persistence failed: ${error.message}`)
  if (error?.code === '23505') {
    const query = supabase.from('semantic_documents').select('source_hash,structure_fingerprint,document').eq('order_id', input.orderId).eq('pass', input.pass)
    if (input.language) query.eq('language', input.language); else query.is('language', null)
    if (input.buildId) query.eq('build_id', input.buildId); else query.is('build_id', null)
    const { data } = await query.single()
    // The order-level source row is an immutable record of the uploaded binary's
    // first admitted parse. Later parser versions may legitimately produce a new
    // structure from those exact same bytes; build-scoped pass documents preserve
    // that new structure. A different source hash remains forbidden.
    if (!data || data.source_hash !== row.source_hash || (input.pass !== 'source' && data.structure_fingerprint !== row.structure_fingerprint)) throw new Error('Semantic retry differs from immutable persisted state')
  }
}

async function validationReport(supabase: SupabaseClient, input: { orderId: string; language: string; buildId: string; stage: string; passed: boolean; errors?: unknown[]; metrics?: object }): Promise<string> {
  const validatorVersion = 'semantic-v3.9'
  const { data, error } = await supabase.from('validation_reports').insert({ order_id: input.orderId, language: input.language, build_id: input.buildId, stage: input.stage, validator_version: validatorVersion, passed: input.passed, errors: input.errors || [], metrics: input.metrics || {} }).select('id').single()
  if (error?.code === '23505') {
    const { data: existing, error: existingError } = await supabase.from('validation_reports').select('id,passed,errors,metrics').eq('order_id',input.orderId).eq('language',input.language).eq('build_id',input.buildId).eq('stage',input.stage).eq('validator_version',validatorVersion).single()
    if (existingError || !existing || existing.passed !== input.passed || JSON.stringify(existing.errors)!==JSON.stringify(input.errors||[])) throw new Error('Validation retry differs from immutable report')
    return existing.id
  }
  if (error) throw new Error(`Validation report persistence failed: ${error.message}`)
  return data.id
}

async function storeValidated(input: SemanticPipelineInput, buildId: string, type: ArtifactType, filename: string, buffer: Buffer, kind?: 'docx'|'epub', semanticDuplicateParityValidated = false,expectedCreator?:string,baselineGluedWordCount = 0) {
  // Partial-build retries reuse already validated immutable artifacts. The
  // deterministic build ID binds them to the exact source/brief/language, and
  // avoids regenerating container formats after a later stage fails.
  const { data: existing, error: existingError } = await input.supabase.from('artifacts')
    .select('id,artifact_type,filename,storage_bucket,storage_path,sha256,size_bytes,schema_version,validation_status,validation_report_id,validation_reports(passed,metrics)')
    .eq('order_id', input.orderId).eq('language', input.language).eq('build_id', buildId)
    .eq('artifact_type', type).maybeSingle()
  if (existingError) throw new Error(`Artifact cache lookup failed: ${existingError.message}`)
  if (existing) {
    // A locally unavailable EPUBCheck is explicitly deferred to the Java
    // worker. A real EPUBCheck failure is never reusable.
    if (kind === 'epub') {
      const report:any = Array.isArray((existing as any).validation_reports) ? (existing as any).validation_reports[0] : (existing as any).validation_reports
      const epubCheck = report?.metrics?.epubCheck
      const pending = existing.validation_status === 'pending' && epubCheck?.status === 'pending'
      if (!pending && (existing.validation_status !== 'pass' || report?.passed !== true || epubCheck?.valid !== true || epubCheck?.errors !== 0)) {
        throw new Error('Cached EPUB has no authoritative zero-error EPUBCheck result; rebuild required')
      }
    }
    return {
    id: existing.id, buildId, type: existing.artifact_type, required: true,
    filename: existing.filename, storageBucket: existing.storage_bucket,
    storagePath: existing.storage_path, sha256: existing.sha256,
    sizeBytes: Number(existing.size_bytes), schemaVersion: existing.schema_version || undefined,
    validationStatus: existing.validation_status, validationReportId: existing.validation_report_id || undefined,
    }
  }
  const result = kind ? validateArtifact(buffer, kind, { semanticDuplicateParityValidated, semanticHeadingDuplicateParityValidated: semanticDuplicateParityValidated, expectedLanguage: input.language, expectedCreator, baselineGluedWordCount }) : { passed: buffer.length > 0, errors: buffer.length ? [] : [{ code: 'EMPTY', message: 'Artifact empty' }], metrics: {} }
  let validationStatus: 'pending'|'pass' = 'pass'
  if(kind==='epub'){
    const checked=validateEpub(buffer)
    ;(result.metrics as Record<string,unknown>).epubCheck=checked.unavailable
      ? {status:'pending',version:'5.1.0',reason:'runtime_unavailable'}
      : {status:checked.valid?'pass':'fail',version:'5.1.0',valid:checked.valid,errors:checked.errors.length,warnings:checked.warnings.length}
    if(checked.unavailable) validationStatus='pending'
    else if(!checked.valid){result.passed=false;result.errors.push({code:'EPUBCHECK',message:checked.errors.concat(checked.warnings).join('; ')||'EPUBCheck failed'})}
  }
  const reportId = await validationReport(input.supabase, { orderId: input.orderId, language: input.language, buildId, stage: `artifact:${type}`, passed: validationStatus === 'pass' && result.passed, errors: result.errors, metrics: result.metrics })
  if (!result.passed) throw new Error(`${type} validation failed: ${result.errors.map((error: any) => error.message).join('; ')}`)
  return storeImmutableArtifact({ supabase: input.supabase, orderId: input.orderId, language: input.language, buildId, type, filename, buffer, schemaVersion: 'semantic-v2', validationStatus, validationReportId: reportId })
}

async function cachedTranslation(input: SemanticPipelineInput, brief: TranslationBriefV1, batch: NodeTranslationInput, pass: 1|2, batchIndex: number, batchCount: number, batchId: string, authoritativeNodes: SemanticDocumentV2['nodes']): Promise<SemanticDocumentV2['nodes']> {
  const modelProvider = input.modelProvider || BOOKLINGUA_MODEL_CONFIG.provider
  const modelId = pass === 1
    ? input.translationModel || BOOKLINGUA_MODEL_CONFIG.translation
    : input.editorialModel || BOOKLINGUA_MODEL_CONFIG.editorial
  const modelStage = pass === 1 ? 'translation' : 'editorial'
  const cache = input.supabase.from('translation_chunks').select('content').eq('order_id',input.orderId).eq('lang_code',input.language)
    .eq('chunk_index',batchIndex).eq('pass',`semantic-pass${pass}`).eq('pipeline_version','semantic-v2').eq('schema_version',batch.schemaVersion).eq('structure_fingerprint',batchId).eq('model_provider',modelProvider).eq('model_id',modelId).eq('model_stage',modelStage)
  const { data: existing, error: readError } = await cache.maybeSingle()
  if (readError) throw new Error(`Semantic cache read failed: ${readError.message}`)
  if (existing?.content) {
    await recordModelTelemetry(input.supabase,{orderId:input.orderId,language:input.language,stage:modelStage,batchId,attempt:1,
      requestIdentity:`${batchId}:cache-hit`,provider:modelProvider,modelId,success:true,inputTokens:0,outputTokens:0,cacheStatus:'hit'})
    return validateAndMergeNodeOutput(authoritativeNodes, JSON.parse(existing.content), batch.sourceFingerprint)
  }
  const readerRegister = resolveReaderRegister({ brief, genre: input.genre, language: input.language })
  const operation=()=>input.translate(batch,{pass,language:input.language,brief,genre:input.genre,
    readerRegister,readerRegisterPrompt:readerRegisterPromptLine(input.language,readerRegister),batchId,batchIndex,batchCount})
  const output = input.runBatch
    ? await input.runBatch({pass,batchIndex,batchCount,batchId},operation)
    : await operation()
  const validated = validateAndMergeNodeOutput(authoritativeNodes, output, batch.sourceFingerprint)
  const { error } = await input.supabase.from('translation_chunks').upsert({ order_id:input.orderId,lang_code:input.language,chunk_index:batchIndex,pass:`semantic-pass${pass}`,content:JSON.stringify(output),pipeline_version:'semantic-v2',schema_version:batch.schemaVersion,structure_fingerprint:batchId,model_provider:modelProvider,model_id:modelId,model_stage:modelStage },{onConflict:'order_id,lang_code,chunk_index,pass,pipeline_version,schema_version,structure_fingerprint,model_id'})
  if (error) throw new Error(`Semantic cache persistence failed: ${error.message}`)
  return validated
}

/**
 * What the source book actually emphasises. The contract compares the delivered file
 * against this rather than a fixed number, so a book with no italics is not failed for
 * having none, and a book with 517 emphasised blocks cannot deliver zero.
 */
function sourceEmphasisCounts(source: Buffer, sourceFormat: 'epub'|'docx'|'txt',locations?:Set<string>): { italic: number; bold: number; superscript: number } {
  if (sourceFormat !== 'epub') return { italic: 0, bold: 0, superscript: 0 }
  let italic = 0, bold = 0, superscript = 0
  try {
    for (const [location,runs] of Array.from(epubEmphasisByLocation(source).entries())) {
      if(locations&&!locations.has(location))continue
      for (const run of runs) {
        if (run.italic) italic++
        if (run.bold) bold++
        if (run.superscript) superscript++
      }
    }
  } catch { return { italic: 0, bold: 0, superscript: 0 } }
  return { italic, bold, superscript }
}

/** Typewriter punctuation is corrected on the way out of every pass, so the stored
 *  documents, the review diff and every artifact agree. */
export function stripLeakedSourcePageMarkers(value:string):string{return value.replace(/\[\d{1,4}\]/g,'')}

function normalizePassTypography(nodes: SemanticDocumentV2['nodes'], language: string): SemanticDocumentV2['nodes'] {
  return nodes.map(node => node.translatedText
    ? { ...node, translatedText: language.toLocaleLowerCase().startsWith('de')
      ? stripLeakedSourcePageMarkers(normalizeGermanTerminology(normalizeDialogueTypography(normalizeTypography(node.translatedText, language), language)))
      : stripLeakedSourcePageMarkers(normalizeDialogueTypography(normalizeTypography(node.translatedText, language), language)) }
    : node)
    .map(node => node.translatedText
      ? { ...node, translatedText: applyVerifiedPtBrReaderRegisterRepairs(node.translatedText, language) }
      : node)
}

async function runBatchedPass(input: SemanticPipelineInput, authoritative: SemanticDocumentV2['nodes'], pass: 1|2): Promise<SemanticDocumentV2['nodes']> {
  const modelId = pass === 1 ? input.translationModel || BOOKLINGUA_MODEL_CONFIG.translation : input.editorialModel || BOOKLINGUA_MODEL_CONFIG.editorial
  const batches = createDeterministicSemanticBatches(authoritative, input.maxBatchOutputWords)
  assertCompleteBatchCoverage(authoritative, batches)
  const documentInput = createNodeTranslationInput(authoritative)
  // The source-bound dialect rule becomes part of the effective brief/fingerprint.
  // This prevents a pre-rule cache entry from being replayed for a Witch manuscript.
  const scotsGuidance=scotsGaelicEditorialGuidance(authoritative.map(node=>node.sourceText).join('\n'))
  const effectiveBrief=scotsGuidance ? {...input.brief,authorGlossary:[input.brief.authorGlossary,scotsGuidance.trim()].filter(Boolean).join('\n\n')} : input.brief
  const briefFingerprint = translationBriefFingerprint(effectiveBrief)
  const translatedByBatch: Array<SemanticDocumentV2['nodes']> = new Array(batches.length)
  const concurrency = Math.max(1, Math.min(4, input.maxBatchConcurrency ?? 3))
  let nextBatch = 0
  let stopped = false
  async function worker() {
    while (true) {
      if (stopped) return
      const index = nextBatch++
      if (index >= batches.length) return
      const batch = batches[index]
    const batchInput = createNodeTranslationInput(batch.nodes, pass === 2)
    const batchId = semanticBatchIdentity({
      orderId: input.orderId,
      language: input.language,
      documentFingerprint: documentInput.sourceFingerprint,
      pass,
      orderedNodeIds: batch.orderedNodeIds,
      briefRevision: input.brief.revision,
      briefFingerprint,
      modelId,
      promptVersion: pass === 1 ? TRANSLATION_PROMPT_VERSION : EDITORIAL_PROMPT_VERSION,
      schemaVersion: batchInput.schemaVersion,
    })
      try {
        translatedByBatch[index] = await cachedTranslation(input, effectiveBrief, batchInput, pass, batch.index, batches.length, batchId, batch.nodes)
      } catch (error) {
        stopped = true
        throw error
      }
    }
  }
  // Drain already-started provider calls before surfacing a failure. This
  // prevents a retry from racing in-flight batches and creating duplicate cost.
  const workerResults = await Promise.allSettled(Array.from({ length: Math.min(concurrency, batches.length) }, () => worker()))
  const failedWorker = workerResults.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failedWorker) throw failedWorker.reason
  const translated = translatedByBatch.flat()
  if (translated.length !== authoritative.length || authoritative.some((node,index) => translated[index]?.id !== node.id
    || translated[index]?.chapterId !== node.chapterId || translated[index]?.sourceChapterNumber !== node.sourceChapterNumber
    || translated[index]?.order !== node.order)) throw new Error(`Pass ${pass} aggregate semantic identity validation failed`)
  return translated
}

export async function runSemanticPipeline(input: SemanticPipelineInput) {
  const sourceHash = createHash('sha256').update(input.source).digest('hex')
  const sourceDocument = input.sourceFormat === 'epub' ? parseSemanticEpub(input.source, sourceHash)
    : input.sourceFormat === 'docx' ? await parseSemanticDocx(input.source, sourceHash)
      : parseSemanticTxt(input.source.toString('utf8'), sourceHash)
  // Camel-cased names and brands (for example, MacLeod) are legitimate
  // lower-to-upper transitions. The artifact validator must compare each
  // reconstructed package with this exact source baseline, then flag only
  // transitions introduced by reconstruction.
  const sourceGluedWordBaseline = (sourceDocument.nodes.map(node => node.sourceText).join('\n').match(/[a-zà-ÿ][A-ZÀ-Þ]/g) || []).length
  const eligibility = evaluateSemanticEligibility(sourceDocument)
  if (eligibility.status === 'unsupported' || (eligibility.status === 'review_required' && !input.allowReviewedStructure)) throw new Error(`Semantic structure ${eligibility.status}: ${eligibility.reasons.join('; ')}`)
  assertTranslationBriefForSource(input.brief, input.language, sourceHash)
  const { data: persistedBrief, error: briefError } = await input.supabase.from('translation_briefs')
    .select('source_manifest_fingerprint,content_fingerprint,approved_at,brief').eq('order_id', input.orderId)
    .eq('language', input.language).eq('revision', input.brief.revision).single()
  if (briefError || !persistedBrief || persistedBrief.source_manifest_fingerprint !== sourceHash
    || persistedBrief.content_fingerprint !== translationBriefFingerprint(input.brief)
    || translationBriefFingerprint(persistedBrief.brief as TranslationBriefV1) !== translationBriefFingerprint(input.brief)) throw new Error('Translation brief is not the authoritative persisted revision')
  const noteErrors = validateTranslationNotes(input.notes); if (noteErrors.length) throw new Error(noteErrors.join('; '))
  await persistSemantic(input.supabase, { orderId: input.orderId, pass: 'source', document: sourceDocument, eligibility: eligibility.status })

  const readerRegister = resolveReaderRegister({ brief: input.brief, genre: input.genre, language: input.language })
  const buildId = input.buildId || deterministicSemanticBuildId(input.orderId, input.language, sourceHash, input.brief.revision)
  const { error: buildError } = await input.supabase.rpc('begin_order_language_build', { p_order_id: input.orderId, p_language: input.language, p_build_id: buildId })
  if (buildError) throw new Error(`Build allocation failed: ${buildError.message}`)
  const pass1 = { ...sourceDocument, nodes: normalizePassTypography(await runBatchedPass(input, sourceDocument.nodes, 1), input.language) }
  assertSourceAwareDuplicateParity(sourceDocument.nodes, pass1.nodes)
  // Display headings can be split across adjacent EPUB blocks. Compare the same
  // consolidated headings that customer artifacts use, otherwise a repeated short
  // fragment (for example "Creating Your") is mistaken for a duplicate heading.
  assertSourceAwareHeadingDuplicateParity(consolidatedArtifactNodes(sourceDocument), consolidatedArtifactNodes(pass1))
  await persistSemantic(input.supabase, { orderId: input.orderId, language: input.language, buildId, pass: 'pass1', document: pass1, eligibility: eligibility.status })
  const correctedPass2 = applyBookWideReplacements(applyVerifiedEditorialOverrides({ ...pass1, nodes: normalizePassTypography(await runBatchedPass(input, pass1.nodes, 2), input.language) },input.verifiedEditorialOverrides||[]),input.bookWideReplacements||[])
  const rawPass2 = applyBookWideExplanatoryNotes({source:sourceDocument,target:correctedPass2,brief:input.brief,verified:input.verifiedExplanatoryNotes||[],removeUnexpected:input.repairUnexpectedExplanatoryBrackets,warnings:input.explanatoryWarnings})
  let titleAuthority = resolveTitleAuthority({ document: rawPass2, checkoutTitle: input.title, source: input.source, retentionReason: input.titleRetentionReason })
  const verifiedTranslatedTitle=input.verifiedTranslatedTitle?.trim()
  // An unchanged externally supplied value has the same rule as an unchanged
  // pass-2 node: it is usable only with explicit retention evidence. Without
  // that evidence, leave authority unresolved so the review-flagged generator
  // produces a natural title instead of inventing a retention decision.
  if(titleAuthority.fallbackUsed&&verifiedTranslatedTitle&&(!titlesAreEquivalent(titleAuthority.sourceValue,verifiedTranslatedTitle)||input.titleRetentionReason))titleAuthority={
    ...titleAuthority,translatedValue:verifiedTranslatedTitle,effectiveValue:verifiedTranslatedTitle,
    confidence:'verified',fallbackUsed:false,warning:undefined,
    ...(titlesAreEquivalent(titleAuthority.sourceValue,verifiedTranslatedTitle)&&input.titleRetentionReason
      ? {retentionReason:input.titleRetentionReason}
      : {}),
  }
  if(!titleAuthority.translatedValue&&input.generateTranslatedTitle){
    titleAuthority=await applyGeneratedTitleAuthorityWithRetry(titleAuthority,({sourceTitle,retry})=>input.generateTranslatedTitle!({sourceTitle,language:input.language,retry}))
  }
  if(!titleAuthority.translatedValue){
    const errors=[titleAuthority.warning||{code:'TITLE_TRANSLATION_UNAVAILABLE',message:'A verified translated title is required'}]
    await validationReport(input.supabase,{orderId:input.orderId,language:input.language,buildId,stage:'title_authority',passed:false,errors,metrics:{titleAuthority}})
    throw new Error(`Title authority validation failed: ${errors[0].message}`)
  }
  const titleResult = applyTitleAuthority(rawPass2, input.title, titleAuthority)
  const pass2 = titleResult.document
  // An editorial pass that changes almost nothing has not reviewed the translation, it has
  // echoed it. Record that rather than presenting the build as edited.
  const editedNodes = pass1.nodes.filter((node, index) => node.translatedText !== rawPass2.nodes[index]?.translatedText).length
  const editedRatio = pass1.nodes.length ? editedNodes / pass1.nodes.length : 0
  const reviewedReuse=input.allowPreviouslyReviewedEditorialReuse===true
  const editorialPassed = editedRatio >= EDITORIAL_MIN_CHANGE_RATIO||reviewedReuse
  const editorialErrors = editorialPassed ? [] : [{ code: 'EDITORIAL_PASS_INEFFECTIVE', message: `Editorial pass changed ${editedNodes} of ${pass1.nodes.length} nodes (${(editedRatio*100).toFixed(1)}%), below the ${(EDITORIAL_MIN_CHANGE_RATIO*100).toFixed(1)}% threshold` }]
  await validationReport(input.supabase, {
    orderId: input.orderId, language: input.language, buildId, stage: 'editorial_pass',
    passed: editorialPassed,
    errors: editorialErrors,
    metrics: { editedNodes, totalNodes: pass1.nodes.length, editedRatio, previouslyReviewedReuse:reviewedReuse },
  })
  if (!editorialPassed) throw new Error(editorialErrors[0].message)
  await validationReport(input.supabase, { orderId: input.orderId, language: input.language, buildId, stage: 'title_authority', passed: true, metrics: { titleAuthority } })
  assertSourceAwareDuplicateParity(sourceDocument.nodes, pass2.nodes)
  assertSourceAwareHeadingDuplicateParity(consolidatedArtifactNodes(sourceDocument), consolidatedArtifactNodes(pass2))
  await persistSemantic(input.supabase, { orderId: input.orderId, language: input.language, buildId, pass: 'pass2', document: pass2, eligibility: eligibility.status })

  // A completed build is immutable. Retries must reuse its validated package rather
  // than regenerate container formats (DOCX ZIP metadata is not byte-stable).
  const { data: completedPackage, error: completedPackageError } = await input.supabase
    .from('package_manifests').select('manifest').eq('order_id', input.orderId)
    .eq('language', input.language).eq('build_id', buildId).eq('status', 'pass').maybeSingle()
  if (completedPackageError) throw new Error(`Completed package lookup failed: ${completedPackageError.message}`)
  if (completedPackage?.manifest) {
    return { buildId, eligibility, pass1, pass2, manifest: completedPackage.manifest }
  }

  await storeValidated(input, buildId, 'translation_brief', 'translation-brief.json', Buffer.from(JSON.stringify(input.brief, null, 2)))
  await storeValidated(input, buildId, 'pass1_docx', `${input.title} - ${input.language} - Pass 1.docx`, await buildSemanticDocx(pass1, titleAuthority.effectiveValue, 'pass1'), 'docx', true, undefined, sourceGluedWordBaseline)
  const reviewDocx=await buildSemanticReviewDocx(pass1, pass2, titleAuthority.effectiveValue)
  await storeValidated(input, buildId, 'review_docx', `${input.title} - ${input.language} - Review.docx`, reviewDocx, 'docx', true, undefined, sourceGluedWordBaseline)
  const bookAuthor=resolveBookAuthor(pass2,input.authorName)
  if(input.authorName?.trim()&&bookAuthor!==input.authorName.trim())throw new Error(`Author contract failed: expected ${input.authorName.trim()}, received ${bookAuthor||'(missing)'}`)
  const finalEpub=(input.sourceFormat === 'epub' || input.dualFormat)
    ? (input.sourceFormat === 'epub' ? buildSemanticEpub(await normalizeEpubImages(input.source), pass2, titleAuthority, input.language,bookAuthor,input.orderId) : buildSemanticEpubFromDocument(pass2, titleAuthority.effectiveValue,input.language,bookAuthor||'Unknown',input.orderId))
    : undefined
  // The delivery contract reads the bytes the customer will open, not the pipeline's own
  // record of what it built. Everything asserted here has shipped broken at least once.
  const finalDocx = input.reusedFinalDocx?.buffer || await buildFinalSemanticDocx(input.source, pass2, titleAuthority.effectiveValue)
  if(input.reusedFinalDocx&&createHash('sha256').update(finalDocx).digest('hex')!==input.reusedFinalDocx.expectedSha256){
    throw new Error('Reused Final DOCX hash does not match the approved immutable artifact')
  }
  if(finalEpub){
    assertEpubFootnotePlacementMatchesDocx(finalEpub,finalDocx)
    await storeValidated(input, buildId, 'final_epub', `${input.title} - ${input.language} - Final.epub`, finalEpub, 'epub', true, bookAuthor, sourceGluedWordBaseline)
  }
  const deliveredNodes = artifactDocxNodes(pass2)
  const headingStyles: Record<string, number> = {}
  for (const node of deliveredNodes) {
    if (node.type !== 'heading') continue
    const level = Math.min(3, Math.max(1, node.headingLevel || 1))
    const style = `Heading${level}`
    headingStyles[style] = (headingStyles[style] || 0) + 1
  }
  const finalFacts=inspectDeliveredDocx(finalDocx),reviewFacts=inspectDeliveredDocx(reviewDocx)
  const deliveryFailures = [...checkDeliveredDocx(finalFacts, {
    language: input.language,
    readerRegisterText:readerRegisterNarrationText(deliveredNodes),
    genre: input.genre,
    readerRegister,
    styles: input.sourceFormat==='docx'?{}:headingStyles,
    minimumStyles:input.sourceFormat==='docx'?headingStyles:undefined,
    minimumParagraphs: deliveredNodes.length,
    emphasis: sourceEmphasisCounts(input.source, input.sourceFormat,new Set(deliveredNodes.map(node=>node.sourceLocation))),
    emphasisTolerance: input.sourceFormat === 'epub' ? 0.2 : 0.05,
  }),...checkFinalReviewWordParity(finalFacts,reviewFacts)]
  const blockingDeliveryFailures=deliveryFailures.filter(failure=>failure.severity!=='warning')
  await validationReport(input.supabase, {
    orderId: input.orderId, language: input.language, buildId, stage: 'delivery_contract',
    passed: blockingDeliveryFailures.length === 0,
    errors: deliveryFailures.length ? deliveryFailures.map(failure => ({ code: failure.code, message: failure.detail })) : undefined,
    metrics: { readerRegister, headingStyles, nodes: deliveredNodes.length, finalWordCount:finalFacts.acceptedWordCount, reviewWordCount:reviewFacts.acceptedWordCount, wordCountDelta:reviewFacts.acceptedWordCount-finalFacts.acceptedWordCount, emptyTextTotal:finalFacts.emptyTextTotal, prohibitedEmptyTextRuns:finalFacts.prohibitedEmptyTextRuns, germanQuotes:finalFacts.germanQuotes },
  })
  if (blockingDeliveryFailures.length) throw new Error(`Delivery contract failed for ${input.language}: ${describeFailures(blockingDeliveryFailures)}`)
  await storeValidated(input, buildId, 'final_docx', `${input.title} - ${input.language} - Final.docx`, finalDocx, 'docx', true, undefined, sourceGluedWordBaseline)
  const map = buildChapterMap(pass2)
  const sourceHeadingCount=buildChapterMap(sourceDocument).length
  const minimumMapRows=Math.max(1,Math.ceil(sourceHeadingCount*0.9))
  if(map.length<minimumMapRows)throw new Error(`Chapter map validation failed: ${map.length} rows; expected at least ${minimumMapRows} from ${sourceHeadingCount} source headings`)
  if (map.some(row => row.status !== 'mapped')) throw new Error('Chapter map is incomplete')
  await storeValidated(input, buildId, 'chapter_map_csv', 'chapter-map.csv', Buffer.from(renderChapterMapCsv(map)))
  await storeValidated(input, buildId, 'chapter_map_docx', 'chapter-map.docx', await renderChapterMapDocx(map, { bookTitle: input.title, language: input.language }), 'docx')
  const notes = input.customerNotesAreAuthoritative ? input.notes : deriveEditorialTranslationNotes({ language: input.language, genre:input.genre, pass1, pass2, existing: input.notes, authoritativeTitle: titleAuthority.translatedValue ? { source: titleAuthority.sourceValue, target: titleAuthority.translatedValue, retentionReason: titleAuthority.retentionReason } : undefined })
  const derivedNoteErrors=validateTranslationNotes(notes,{requireSpecificReasons:true})
  if(derivedNoteErrors.length)throw new Error(derivedNoteErrors.join('; '))
  const customerNoteErrors=validateCustomerTranslationNotes(notes,{
    sourceTexts:sourceDocument.nodes.map(node=>node.sourceText),
    finalText:finalFacts.acceptedText,
    approvedSourceTerms:input.brief.items.filter(item=>item.authorDecision==='footnote'||item.authorDecision==='convert_with_note').map(item=>item.sourceTerm),
    authoritativeSourceTitle:titleAuthority.sourceValue,
  })
  if(customerNoteErrors.length)throw new Error(customerNoteErrors.join('; '))
  await storeValidated(input, buildId, 'translation_notes', 'translation-notes.txt', Buffer.from(renderTranslationNotes(notes)))
  await storeValidated(input, buildId, 'qa_changelog', 'qa-changelog.md', Buffer.from(deriveEditorialQaChangelog({language:input.language,pass1,pass2})))
  const guidePath = path.join(process.cwd(), 'public', UPLOAD_GUIDE_ASSET_PATH.replace(/^\//, ''))
  const guide = await readFile(guidePath)
  if (createHash('sha256').update(guide).digest('hex') !== UPLOAD_GUIDE_SHA256) throw new Error('Pinned upload guide hash mismatch')
  await storeValidated(input, buildId, 'upload_guide', 'BookLingua Author Upload Guide.docx', guide)
  if (input.launchPack) {
    let pack: LaunchPackV1
    try { pack = normalizeLegacyLaunchPackForCustomer(JSON.parse(input.launchPack.toString('utf8'))) } catch { throw new Error('Launch Pack is not valid JSON') }
    const canonicalLaunchPack=Buffer.from(JSON.stringify(pack))
    const launchErrors = validateLaunchPack({ pack, expectedLocale: input.language, purchased: true })
    launchErrors.push(...validateLaunchPackRegister(pack,input.brief.items.find(item=>item.issueType==='reader_register')?.authorDecision))
    if (launchErrors.length) throw new Error(`Launch Pack validation failed: ${launchErrors.join('; ')}`)
    await renderCustomerLaunchPackDocx(canonicalLaunchPack,input.title,titleAuthority.translatedValue)
    await storeValidated(input, buildId, 'launch_pack', 'launch-pack.json', canonicalLaunchPack)
  }
  return { buildId, eligibility, pass1, pass2, manifest: await resolvePackageGate(input.supabase, { orderId: input.orderId, language: input.language, buildId }) }
}
