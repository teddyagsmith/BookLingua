/** Offline review export only: no Supabase writes and no builds. */
import Anthropic from '@anthropic-ai/sdk'
import { createClient } from '@supabase/supabase-js'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { forbiddenScotsLeak, requiredScotsTerms, validateScotsGaelicRepair } from '../lib/scots-gaelic'
import { assertPunctuationOnlyRepair, hasScotsSourceMarker, repairKinds, WitchRepairKind } from '../lib/witch-node-repair'

const TARGETS=[
  {name:'rescue',orderId:'56537e46-54e8-4770-a37b-0960e82455ba',languages:['de','es-es','es-latam','fr','pt-br']},
  {name:'condemn',orderId:'c79ffb94-1844-4197-9373-aacf7a01b3e2',languages:['de','es-es','es-latam','fr','pt-br']},
  {name:'extreme-medical-services',orderId:'cdb0b1db',languages:['es-latam','fr']},
] as const
const db=createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!,process.env.SUPABASE_SERVICE_ROLE_KEY!,{auth:{persistSession:false}})
const anthropic=new Anthropic({apiKey:process.env.ANTHROPIC_API_KEY!})
type Node={id:string;sourceText:string;translatedText:string|null}
type Replacement={before?:string;after?:string}
type Failure={nodeId:string;kinds:WitchRepairKind[];error:string}

function scotsNeedsRepair(node:Node){
  if(!hasScotsSourceMarker(node.sourceText))return false
  const translation=node.translatedText||''
  const missing=requiredScotsTerms(node.sourceText).some(term=>!new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}\\b`,'i').test(translation))
  return missing||Boolean(forbiddenScotsLeak(translation))
}
function instructions(kind:WitchRepairKind,language:string,source:string){
  if(kind==='scots')return `Repair only author-approved Scots/Gaelic handling. Required preserved terms: ${JSON.stringify(requiredScotsTerms(source))}. Keep aye/Aye, wee, bairn(s), wean(s), lass/lassie, laird, wheest, handfast, all Gaelic, and only the phrases “Dinnae fash (yourself)”, “I dinnae ken”, “Ye ken”, “Puir man” where present in source. Translate other Scots contractions. Never alter a glossary definition.`
  if(kind==='quotes')return 'Repair only the flagged quotation punctuation. French stays « »; correct only true nested single quotes and comma-before-closing-guillemet incisos (« …, » dit → « … », dit).'
  return language.startsWith('es')?'Convert ALL direct speech in this paragraph to Spanish raya dialogue, including every later speech turn and correct incisos. Keep « » only for quoted words, letters, signs or thoughts inside dialogue or narration.':'Convert ALL direct speech in this paragraph to Brazilian travessão dialogue, including every later speech turn and correct incisos. Keep “ ” only for quoted words, letters, signs or thoughts inside dialogue or narration.'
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
async function repairOne(source:string,before:string,language:string,kind:WitchRepairKind){
  const attempts=kind==='scots'?3:1
  let lastError='no model output'
  for(let attempt=1;attempt<=attempts;attempt++)try{
  const fullParagraph=kind==='dialogue'
  const response=await anthropic.messages.create({model:'claude-sonnet-5',max_tokens:1200,
    system:fullParagraph?'You are an exacting literary copy editor. Return JSON only: {"after":"the complete repaired paragraph"}. Never explain.':'You are an exacting literary copy editor. Return JSON only: {"replacements":[{"before":"exact current substring","after":"replacement"}]}. Never explain.',
    messages:[{role:'user',content:`Target language: ${language}\nSOURCE: ${JSON.stringify(source)}\nCURRENT TRANSLATION: ${JSON.stringify(before)}\nFIX: ${kind}\n\n${instructions(kind,language,source)}\n\n${fullParagraph?'Return the complete final paragraph, not replacements. Do not alter any letters or words.':'Return 1–6 exact short substring replacements. Every before value must occur exactly once in CURRENT TRANSLATION. Do not rewrite any sentence.'} ${kind==='scots'?`The final text MUST contain every required preserved term exactly: ${JSON.stringify(requiredScotsTerms(source))}.`:''} ${kind==='quotes'||kind==='dialogue'?'This is punctuation-only: every letter and word must remain identical.':''}`}],})
  const text=response.content.find(block=>block.type==='text')
  if(!text||text.type!=='text')throw new Error('Repair model returned no text')
  const parsed=JSON.parse(text.text.replace(/^```json\s*|\s*```$/g,''))
  const after=fullParagraph?String(parsed.after||''):apply(before,parsed.replacements as Replacement[])
  if(!after||after===before)throw new Error('Repair made no change')
  if(kind==='quotes'||kind==='dialogue')assertPunctuationOnlyRepair(before,after)
  if(kind==='scots')validateScotsGaelicRepair(source,after)
  return after
  }catch(error){lastError=error instanceof Error?error.message:'unknown repair failure'}
  throw new Error(`Repair rejected after ${attempts} attempt(s): ${lastError}`)
}
async function repairNode(source:string,before:string,language:string,kinds:WitchRepairKind[]){
  let after=before
  // Separate stages mean dialogue checks compare exactly against the Scots-repaired text.
  for(const kind of ['scots','quotes','dialogue'] as const)if(kinds.includes(kind))after=await repairOne(source,after,language,kind)
  return after
}
async function resolveOrderId(orderId:string){
  if(orderId.length>8)return orderId
  const {data,error}=await db.from('orders').select('id').ilike('id',`${orderId}%`)
  if(error||data?.length!==1)throw new Error(`Unable to resolve order prefix ${orderId}`)
  return data[0].id as string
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
  for(const target of TARGETS){
    const orderId=await resolveOrderId(target.orderId)
    for(const language of target.languages){
      const flagged=(await currentPass2(orderId,language)).map(node=>({node,kinds:repairKinds(node.sourceText,node.translatedText||'',language,target.name==='extreme-medical-services'?false:scotsNeedsRepair(node))})).filter(item=>item.kinds.length)
      const repairs=[] as {nodeId:string;fixes:WitchRepairKind[];source:string;before:string;after:string}[]
      const failures:Failure[]=[]
      for(const {node,kinds} of flagged)try{
        const before=node.translatedText||''
        const after=await repairNode(node.sourceText,before,language,kinds)
        repairs.push({nodeId:node.id,fixes:kinds,source:node.sourceText,before,after})
      }catch(error){failures.push({nodeId:node.id,kinds,error:error instanceof Error?error.message:'unknown repair failure'})}
      const output=path.join(process.cwd(),'_repair',`${target.name}_${language}.json`)
      const failedOutput=path.join(process.cwd(),'_repair',`${target.name}_${language}.failed.json`)
      await writeFile(output,JSON.stringify(repairs,null,2)+'\n')
      await writeFile(failedOutput,JSON.stringify(failures,null,2)+'\n')
      console.log(JSON.stringify({order:target.name,orderId,language,flagged:flagged.length,repaired:repairs.length,failed:failures.length,export:output,failedOutput}))
    }
  }
}
main().catch(error=>{console.error(error);process.exit(1)})
