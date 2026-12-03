/**
 * Offline review export only. It never writes Supabase or starts a build.
 *
 * Usage (credentials are loaded from the existing local environment):
 *   set -a; source .env.local; set +a
 *   npx tsx scripts/export-witch-scots-repairs.ts
 */
import Anthropic from '@anthropic-ai/sdk'
import { createClient } from '@supabase/supabase-js'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { forbiddenScotsLeak, requiredScotsTerms, validateScotsGaelicRepair } from '../lib/scots-gaelic'

const ORDERS={
  rescue:'56537e46-54e8-4770-a37b-0960e82455ba',
  condemn:'c79ffb94-1844-4197-9373-aacf7a01b3e2',
} as const
const LANGUAGES=['de','es-es','es-latam','fr','pt-br'] as const
const db=createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!,process.env.SUPABASE_SERVICE_ROLE_KEY!,{auth:{persistSession:false}})
const anthropic=new Anthropic({apiKey:process.env.ANTHROPIC_API_KEY!})
type Node={id:string;sourceText:string;translatedText:string|null}

// Rescue's in-book glossary contains several dialect-word definitions (not only
// “canna – no puede”). They are reference entries, never translated prose.
function isGlossary(source:string,translation:string){return /^\s*(?:aye|wee|bairns?|weans?|lassie?|laird|wheest|handfast|dinnae|dinna|cannae|canna|couldna|haena|isna|shouldna|willnae|wouldnae|wouldna|didnae|doesnae|wasnae|kent|ken)\s*[–—-]/i.test(source)&&/[–—-]/.test(translation)}
function isFlagged(node:Node){
  if(isGlossary(node.sourceText,node.translatedText||''))return false
  const missing=requiredScotsTerms(node.sourceText).some(term=>!new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}\\b`,'i').test(node.translatedText||''))
  return missing||Boolean(forbiddenScotsLeak(node.translatedText||''))
}
async function repair(source:string,before:string,language:string){
  let lastReason='no model output'
  for(let attempt=1;attempt<=3;attempt++){
    const response=await anthropic.messages.create({
      model:'claude-sonnet-5',max_tokens:1200,
      system:'You are an exacting literary copy editor. Return JSON only: {"replacements":[{"before":"exact current substring","after":"replacement"}]}. Never explain.',
      messages:[{role:'user',content:`Target language: ${language}\nSOURCE: ${JSON.stringify(source)}\nCURRENT TRANSLATION: ${JSON.stringify(before)}\nREQUIRED PRESERVED TERMS FOR THIS NODE: ${JSON.stringify(requiredScotsTerms(source))}\n\nRepair only the author-approved Scots/Gaelic handling. Return 1–3 short exact substring replacements; never return a whole rewritten sentence. Each before value must copy a contiguous substring from CURRENT TRANSLATION exactly. Your replacements must ensure every REQUIRED PRESERVED TERM appears exactly in the final text. Keep aye/Aye, wee, bairn(s), wean(s), lass/lassie, laird, wheest, handfast, all Gaelic, and only the whole phrases “Dinnae fash (yourself)”, “I dinnae ken”, “Ye ken”, “Puir man” exactly as written when present in source. Translate all other Scots contractions (including dinnae/dinna, canna/cannae, couldna, haena, isna, shouldna, willnae, wouldnae/wouldna, didnae, doesnae, wasnae, ken/kent outside those phrases) and any other leaked English fragment. Do not alter an in-book glossary definition. Do not change punctuation, word order, or any other wording. Article/agreement adjustments must be inside a short replacement span.`}],
    })
    const text=response.content.find(block=>block.type==='text')
    if(!text||text.type!=='text')throw new Error('Repair model returned no text')
    const replacements=JSON.parse(text.text.replace(/^```json\s*|\s*```$/g,'')).replacements as Array<{before?:string;after?:string}>
    if(!Array.isArray(replacements)||replacements.length<1||replacements.length>3){lastReason='invalid replacement count';continue}
    let after=before
    let valid=true
    for(const replacement of replacements){
      const old=String(replacement.before||''),next=String(replacement.after||'')
      if(!old||!next||old===next||old.split(/\s+/).length>12||next.split(/\s+/).length>12||after.split(old).length!==2){valid=false;break}
      after=after.replace(old,next)
    }
    if(!valid){lastReason='replacement was not one short exact current-text span';continue}
    try{validateScotsGaelicRepair(source,after)}catch(error){lastReason=error instanceof Error?error.message:'Scots validation failed';continue}
    return after
  }
  throw new Error(`Repair rejected after three deterministic validation attempts: ${lastReason}`)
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
    const nodes=(await currentPass2(orderId,language)).filter(isFlagged)
    const repairs=[]
    for(const node of nodes){
      const before=node.translatedText||''
      const after=await repair(node.sourceText,before,language)
      repairs.push({nodeId:node.id,source:node.sourceText,before,after})
    }
    const output=path.join(process.cwd(),'_repair',`${name}_${language}.json`)
    await writeFile(output,JSON.stringify(repairs,null,2)+'\n')
    console.log(JSON.stringify({order:name,orderId,language,flagged:nodes.length,export:output}))
  }
}
main().catch(error=>{console.error(error);process.exit(1)})
