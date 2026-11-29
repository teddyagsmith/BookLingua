import AdmZip from 'adm-zip'
import { SemanticDocumentV2 } from './semantic-document'

export type TitleSourceKind = 'semantic_title_node' | 'epub_metadata' | 'docx_metadata' | 'checkout_metadata' | 'preserved_original'

export interface TitleAuthority {
  sourceKind: TitleSourceKind
  sourceValue: string
  translatedValue?: string
  effectiveValue: string
  confidence: 'verified' | 'generated' | 'preserved'
  fallbackUsed: boolean
  semanticNodeId?: string
  /** Explicit evidence for a deliberately unchanged title. */
  retentionReason?: string
  warning?: { code: 'TITLE_TRANSLATION_UNAVAILABLE' | 'TITLE_TRANSLATION_GENERATED_FOR_REVIEW'; message: string }
}

export function titlesAreEquivalent(left:string,right:string):boolean{
  return normalize(left)===normalize(right)
}

/** A generated title may be review-only, but it cannot silently be the unchanged source. */
export async function applyGeneratedTitleAuthorityWithRetry(
  authority:TitleAuthority,
  generate:(input:{sourceTitle:string;retry:boolean})=>Promise<string>,
):Promise<TitleAuthority>{
  let generated=await generate({sourceTitle:authority.sourceValue,retry:false})
  if(titlesAreEquivalent(generated,authority.sourceValue))generated=await generate({sourceTitle:authority.sourceValue,retry:true})
  if(titlesAreEquivalent(generated,authority.sourceValue))throw new Error('Generated translated title remained unchanged after retry without title-retention authority')
  return applyGeneratedTitleAuthority(authority,generated)
}

/** A generated title is review-only, never verified authority. */
export function applyGeneratedTitleAuthority(authority:TitleAuthority, translatedTitle:string):TitleAuthority{
  const generated=translatedTitle.trim()
  if(!generated)throw new Error('Generated translated title is empty')
  return {...authority,translatedValue:generated,effectiveValue:generated,confidence:'generated',fallbackUsed:true,
    warning:{code:'TITLE_TRANSLATION_GENERATED_FOR_REVIEW',message:'No verified translated title authority was available; a generated title was used and requires Teddy review before delivery.'}}
}

function decodeXml(value:string):string{
  return value.replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,'&').trim()
}

function normalize(value:string):string{
  return value.normalize('NFKC').replace(/[‘’‛]/g,"'").toLocaleLowerCase().replace(/[^\w\u00c0-\u024f]+/g,' ').replace(/\s+/g,' ').trim()
}

export function cleanBookTitle(value:string):string{
  const decoded=decodeXml(value)
  const cleaned=decoded
    .replace(/^\s*(?:updated\s+)?(?:e-?book|ebook|final|revised|latest)(?:\s+(?:file|version|edition))?\s*[-_:–—]*\s*/i,'')
    .replace(/^\s*(?:german|deutsch|french|français|spanish|español|italian|italiano|portuguese|português|polish|polski)\s*[-_:–—]*\s*/i,'')
    .replace(/-[A-Za-z0-9_-]{10,}\s*$/,'')
    .replace(/\s+(?:e-?book|ebook|final|revised|latest)(?:\s+(?:file|version|edition))?\s*$/i,'')
    .trim()
  return cleaned||decoded
}

function subtitleBase(value:string):string|null{
  const match=value.match(/^(.*?)(?:\s+[—–|]\s+|:\s+|\s+-\s+).+$/)
  return match?.[1]?.trim()||null
}

function isVerifiedSemanticTitle(sourceText:string,checkoutTitle:string):boolean{
  const source=normalize(sourceText),checkout=normalize(cleanBookTitle(checkoutTitle))
  if(!source||!checkout)return false
  if(source===checkout)return true
  const base=subtitleBase(sourceText)
  return Boolean(base&&normalize(base)===checkout)
}

function words(value:string):string[]{
  return value.match(/[A-Za-zÀ-ž0-9’'’-]+/g)||[]
}

/**
 * Some EPUBs render the cover title as an image, leaving no standalone semantic
 * title node. A heading such as “What people say about BOOK TITLE” can still
 * provide title authority when at least one distinctive title token is preserved
 * in the translation. Starting at that anchor, the title-length target span is
 * deterministic and remains tied to an explicit source-title reference.
 */
function translatedTitleFromReference(document:SemanticDocumentV2,checkoutTitle:string):{nodeId:string;value:string}|null{
  const titleWords=words(checkoutTitle)
  if(!titleWords.length)return null
  for(const node of document.nodes){
    if(node.type!=='heading'||!node.translatedText?.trim()||!normalize(node.sourceText).includes(normalize(checkoutTitle)))continue
    const targetWords=words(node.translatedText)
    for(const sourceWord of titleWords){
      const anchor=normalize(sourceWord)
      if(anchor.length<4)continue
      const start=targetWords.findIndex(word=>normalize(word)===anchor)
      if(start<0||start+titleWords.length>targetWords.length)continue
      const value=targetWords.slice(start,start+titleWords.length).join(' ')
      if(normalize(value)&&normalize(value)!==normalize(checkoutTitle))return{nodeId:node.id,value}
    }
  }
  return null
}

export function extractSourceMetadataTitle(source:Buffer,format:SemanticDocumentV2['sourceFormat']):{kind:TitleSourceKind;value:string}|null{
  if(format==='txt')return null
  try{
    const zip:any=new AdmZip(source)
    if(format==='epub'){
      for(const entry of zip.getEntries().filter((candidate:any)=>/\.opf$/i.test(candidate.entryName))){
        const match=entry.getData().toString('utf8').match(/<dc:title(?:\s[^>]*)?>([\s\S]*?)<\/dc:title>/i)
        if(match&&decodeXml(match[1]))return{kind:'epub_metadata',value:decodeXml(match[1])}
      }
    }
    if(format==='docx'){
      const entry=zip.getEntry('docProps/core.xml'),match=entry?.getData().toString('utf8').match(/<dc:title(?:\s[^>]*)?>([\s\S]*?)<\/dc:title>/i)
      if(match&&decodeXml(match[1]))return{kind:'docx_metadata',value:decodeXml(match[1])}
    }
  }catch{}
  return null
}

export function resolveTitleAuthority(input:{document:SemanticDocumentV2;checkoutTitle:string;source:Buffer;retentionReason?:string}):TitleAuthority{
  const checkoutTitle=cleanBookTitle(input.checkoutTitle)
  const metadata=extractSourceMetadataTitle(input.source,input.document.sourceFormat)
  const manuscriptTitle=cleanBookTitle(metadata?.value||checkoutTitle)
  const semantic=input.document.nodes.find(node=>node.type==='heading'&&Boolean(node.translatedText?.trim())&&(
    isVerifiedSemanticTitle(cleanBookTitle(node.sourceText),manuscriptTitle)||isVerifiedSemanticTitle(cleanBookTitle(node.sourceText),checkoutTitle)
  ))
  // A model echoing the English title in a title-page node is not title
  // authority. It may only remain English when the author/order supplied an
  // explicit retention decision. Otherwise fall through to generation so the
  // canonical title can be applied to every title-bearing pass-2 node.
  if(semantic?.translatedText&&(!titlesAreEquivalent(semantic.sourceText,semantic.translatedText)||input.retentionReason))return{
    sourceKind:'semantic_title_node',sourceValue:cleanBookTitle(semantic.sourceText),translatedValue:semantic.translatedText.trim(),effectiveValue:semantic.translatedText.trim(),
    confidence:'verified',fallbackUsed:false,semanticNodeId:semantic.id,
    ...(titlesAreEquivalent(semantic.sourceText,semantic.translatedText)&&input.retentionReason?{retentionReason:input.retentionReason}:{}),
  }
  const reference=translatedTitleFromReference(input.document,checkoutTitle)
  if(reference)return{
    sourceKind:'semantic_title_node',sourceValue:checkoutTitle,translatedValue:reference.value,effectiveValue:reference.value,
    confidence:'verified',fallbackUsed:false,
  }
  const sourceValue=manuscriptTitle
  return{
    sourceKind:metadata?.kind||'checkout_metadata',sourceValue,effectiveValue:sourceValue,confidence:'preserved',fallbackUsed:true,
    warning:{code:'TITLE_TRANSLATION_UNAVAILABLE',message:'No verified translated title authority was available; the original title was preserved for review.'},
  }
}

function replaceTrailingTitlePhrase(text:string,canonical:string):string|null{
  const words=text.match(/[\w\u00c0-\u024f’'’-]+|[^\w\u00c0-\u024f’'’-]+/g)||[]
  const connectors=new Set(['a','à','au','aux','da','de','del','della','der','des','di','do','dos','du','of','the','van','von','zu','zur'])
  let end=words.length-1
  while(end>=0&&!/[\w\u00c0-\u024f]/.test(words[end]))end--
  if(end<0)return null
  let start=end,meaningful=0
  for(let i=end;i>=0;i--){
    const token=words[i]
    if(!/[\w\u00c0-\u024f]/.test(token))continue
    const plain=token.replace(/[’'’-]/g,''),first=plain.charAt(0)
    const isUpper=first&&first===first.toLocaleUpperCase()&&first!==first.toLocaleLowerCase()
    if(isUpper||connectors.has(plain.toLocaleLowerCase())){start=i;if(!connectors.has(plain.toLocaleLowerCase()))meaningful++;continue}
    break
  }
  return meaningful<2?null:`${words.slice(0,start).join('')}${canonical}${words.slice(end+1).join('')}`
}

function textMentionsTitle(text:string,title:string):boolean{
  const normalizedTitle=normalize(title)
  return Boolean(normalizedTitle&&normalize(text).includes(normalizedTitle))
}

function escapeRegExp(value:string):string{
  return value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
}

export function applyTitleAuthority(document:SemanticDocumentV2,checkoutTitle:string,authority:TitleAuthority):{document:SemanticDocumentV2;changedNodeIds:string[]}{
  if(!authority.translatedValue)return{document,changedNodeIds:[]}
  const title=authority.translatedValue,changedNodeIds:string[]=[]
  const nodes=document.nodes.map(node=>{
    if(!node.translatedText)return node
    const exactTitleNode=node.id===authority.semanticNodeId
    // Use the authority's cleaned source title as well as checkout metadata:
    // title and copyright pages often vary only in case/punctuation or carry
    // a subtitle. This intentionally targets title occurrences in source
    // nodes, rather than blindly replacing ordinary target-language prose.
    const explicitTitleReference=textMentionsTitle(node.sourceText,authority.sourceValue)||textMentionsTitle(node.sourceText,checkoutTitle)
    if(!exactTitleNode&&!explicitTitleReference)return node
    let translated=node.translatedText
    if(exactTitleNode||titlesAreEquivalent(node.sourceText,authority.sourceValue)||titlesAreEquivalent(node.sourceText,checkoutTitle))translated=title
    else if(textMentionsTitle(translated,authority.sourceValue))translated=translated.replace(new RegExp(escapeRegExp(authority.sourceValue),'gi'),title)
    else if(textMentionsTitle(translated,checkoutTitle))translated=translated.replace(new RegExp(escapeRegExp(checkoutTitle),'gi'),title)
    else if(!normalize(translated).includes(normalize(title))){
      const replaced=replaceTrailingTitlePhrase(translated,title)
      if(!replaced)return node
      translated=replaced
    }
    if(translated!==node.translatedText)changedNodeIds.push(node.id)
    return{...node,translatedText:translated}
  })
  return{document:{...document,nodes},changedNodeIds}
}
