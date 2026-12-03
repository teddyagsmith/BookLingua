/** Offline review export only: no Supabase writes and no builds. */
import Anthropic from '@anthropic-ai/sdk'
import { createClient } from '@supabase/supabase-js'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { forbiddenScotsLeak, requiredScotsTerms, validateScotsGaelicRepair } from '../lib/scots-gaelic'
import { assertPunctuationOnlyRepair, hasScotsSourceMarker, repairKinds, WitchRepairKind } from '../lib/witch-node-repair'

const ORDERS={rescue:'56537e46-54e8-4770-a37b-0960e82455ba',condemn:'c79ffb94-1844-4197-9373-aacf7a01b3e2'} as const
const LANGUAGES=['de','es-es','es-latam','fr','pt-br'] as const
const db=createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!,process.env.SUPABASE_SERVICE_ROLE_KEY!,{auth:{persistSession:false}})
const anthropic=new Anthropic({apiKey:process.env.ANTHROPIC_API_KEY!})
type Node={id:string;sourceText:string;translatedText:string|null}
type Replacement={before?:string;after?:string}

function scotsNeedsRepair(node:Node){
  if(!hasScotsSourceMarker(node.sourceText))return false
  const translation=node.translatedText||''
  const missing=requiredScotsTerms(node.sourceText).some(term=>!new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}\\b`,'i').test(translation))
  return missing||Boolean(forbiddenScotsLeak(translation))
}
function punctuationOnly(kinds:WitchRepairKind[]){return kinds.every(kind=>kind==='quotes'||kind==='dialogue')}
function instructions(kinds:WitchRepairKind[],language:string,source:string){
  const rules=[]
  if(kinds.includes('scots'))rules.push(`Repair only author-approved Scots/Gaelic handling. Required preserved terms: ${JSON.stringify(requiredScotsTerms(source))}. Keep aye/Aye, wee, bairn(s), wean(s), lass/lassie, laird, wheest, handfast, all Gaelic, and only the phrases “Dinnae fash (yourself)”, “I dinnae ken”, “Ye ken”, “Puir man” where present in source. Translate other Scots contractions. Never alter a glossary definition.`)
  if(kinds.includes('quotes'))rules.push('Repair only the flagged quotation punctuation. French stays « »; correct only true nested single quotes and comma-before-closing-guillemet incisos (« …, » dit → « … », dit).')
  if(kinds.includes('dialogue'))rules.push(language.startsWith('es')?'Convert only direct speech at the paragraph start to raya, with a correct inciso. Do not convert a later quote in the same paragraph.':'Convert only direct speech at the paragraph start to Brazilian travessão dialogue, with a correct inciso. Do not convert a later quote in the same paragraph.')
  return rules.join('\n')
}
function apply(before:string,replacements:Replacement[]){
  if(!Array.isArray(replacements)||replacements.length<1||replacements.length>6)throw new Error('Invalid replacement count')
  let after=before
  for(const replacement of replacements){
    const old=String(replacement.before||''),next=String(replacement.after||'')
    if(!old||old===next||old.length>160||next.length>160||after.split(old).length!==2)throw new Error('Replacement is not one short exact current-text span')
    after=after.replace(old,next)
  }
  return after
}
async function repair(source:string,before:string,language:string,kinds:WitchRepairKind[]){
  // Dialogue/quote work is exactly one call per node. A Scots repair may retry because
  // its lexical preservation contract has independent required-term postconditions.
  const attempts=kinds.includes('scots')?3:1
  let lastError='no model output'
  for(let attempt=1;attempt<=attempts;attempt++)try{
  const response=await anthropic.messages.create({model:'claude-sonnet-5',max_tokens:1200,
    system:'You are an exacting literary copy editor. Return JSON only: {"replacements":[{"before":"exact current substring","after":"replacement"}]}. Never explain.',
    messages:[{role:'user',content:`Target language: ${language}\nSOURCE: ${JSON.stringify(source)}\nCURRENT TRANSLATION: ${JSON.stringify(before)}\nFIXES: ${JSON.stringify(kinds)}\n\n${instructions(kinds,language,source)}\n\nReturn 1–6 exact short substring replacements. Every before value must occur exactly once in CURRENT TRANSLATION. Do not rewrite any sentence. ${kinds.includes('scots')?`The final text MUST contain every required preserved term exactly: ${JSON.stringify(requiredScotsTerms(source))}.`:''} ${punctuationOnly(kinds)?'This is punctuation-only: every letter and word must remain identical.':''}`}],})
  const text=response.content.find(block=>block.type==='text')
  if(!text||text.type!=='text')throw new Error('Repair model returned no text')
  const replacements=JSON.parse(text.text.replace(/^```json\s*|\s*```$/g,'')).replacements as Replacement[]
  const after=apply(before,replacements)
  if(punctuationOnly(kinds))assertPunctuationOnlyRepair(before,after)
  if(kinds.includes('scots'))validateScotsGaelicRepair(source,after)
  return after
  }catch(error){lastError=error instanceof Error?error.message:'unknown repair failure'}
  throw new Error(`Repair rejected after ${attempts} attempt(s): ${lastError}`)
}
async function currentPass2(orderId:string,language:string){
  const {data:manifest,error:manifestError}=await db.from('package_manifests').select('build_id').eq('order_id',orderId).eq('language',language).eq('status','pass').order('created_at',{ascending:false}).limit(1).single()
  if(manifestError||!manifest)throw new Error(`${orderId}/${language}: passed package unavailable`)
  const {data,error}=await db.from('semantic_documents').select('document').eq('order_id',orderId).eq('language',language).eq('build_id',manifest.build_id).eq('pass','pass2').single()
  if(error||!data?.document)throw new Error(`${orderId}/${language}: pass2 unavailable`)
  return data.document.nodes as Node[]
}
async function main(){
  await mkdir(path.join(process.cwd(),'_repair'),{recursive:true})
  for(const [name,orderId] of Object.entries(ORDERS))for(const language of LANGUAGES){
    const flagged=(await currentPass2(orderId,language)).map(node=>({node,kinds:repairKinds(node.sourceText,node.translatedText||'',language,scotsNeedsRepair(node))})).filter(item=>item.kinds.length)
    const repairs=[]
    for(const {node,kinds} of flagged){const before=node.translatedText||'';const after=await repair(node.sourceText,before,language,kinds);repairs.push({nodeId:node.id,fixes:kinds,source:node.sourceText,before,after})}
    const output=path.join(process.cwd(),'_repair',`${name}_${language}.json`)
    await writeFile(output,JSON.stringify(repairs,null,2)+'\n')
    console.log(JSON.stringify({order:name,orderId,language,flagged:flagged.length,export:output}))
  }
}
main().catch(error=>{console.error(error);process.exit(1)})
