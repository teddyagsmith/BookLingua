/**
 * Author-approved handling for the Scots and Gaelic used in the Witch books.
 * This is deliberately order-opt-in. Marker matching is unsafe: ordinary books can
 * contain words such as “aye”, “wee” or “ken”, and accented names are not Gaelic.
 */
const KEEP_WORDS = ['aye', 'wee', 'bairn', 'bairns', 'wean', 'weans', 'lass', 'lassie', 'laird', 'wheest', 'handfast'] as const
const KEEP_PHRASES = ['dinnae fash', 'dinnae fash yourself', 'i dinnae ken', 'ye ken', 'puir man'] as const
const TRANSLATE_WORDS = ['dinnae', 'dinna', 'cannae', 'canna', 'couldna', 'haena', 'isna', 'shouldna', 'willnae', 'wouldnae', 'wouldna', 'didnae', 'doesnae', 'wasnae', 'kent', 'ken'] as const

function escaped(value:string){return value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}
export const SCOTS_GAELIC_ORDER_IDS=new Set([
  '56537e46-54e8-4770-a37b-0960e82455ba', // To Rescue a Witch
  'c79ffb94-1844-4197-9373-aacf7a01b3e2', // To Condemn a Witch
])

export function scotsGaelicEditorialGuidance(orderId:string):string{
  if(!SCOTS_GAELIC_ORDER_IDS.has(orderId))return ''
  return `\nSCOTS AND GAELIC — author-approved, source-aware rule:\n- Keep these Scots words exactly as written wherever they occur in the source: ${KEEP_WORDS.join(', ')}. Adjust only surrounding target-language articles/agreement.\n- Keep whole set phrases exactly as written: ${KEEP_PHRASES.map(value=>`“${value}”`).join(', ')}.\n- Keep all Gaelic exactly as written (including spells, prayers, toasts, Hogmanay/festival names and Tìr nan Òg).\n- Translate normally, never leave in a translated sentence: ${TRANSLATE_WORDS.join(', ')}; “ken” is only retained in “Ye ken” or “I dinnae ken”. Translate any other leftover English fragment.\n- Do not change an in-book glossary entry that explicitly defines a Scots word (for example “canna – no puede”).`
}

export function forbiddenScotsLeak(text:string):string|undefined{
  const protectedPhrases=KEEP_PHRASES.map(escaped).join('|')
  const withoutPhrases=text.replace(new RegExp(`\\b(?:${protectedPhrases})\\b`,'gi'),'')
  const forbidden=TRANSLATE_WORDS.filter(word=>new RegExp(`\\b${escaped(word)}\\b`,'i').test(withoutPhrases))
  return forbidden[0]
}

export function requiredScotsTerms(source:string):string[]{
  const terms=[...KEEP_WORDS,...KEEP_PHRASES]
  return terms.filter(term=>new RegExp(`\\b${escaped(term)}\\b`,'i').test(source))
}

export function validateScotsGaelicRepair(source:string, translation:string):void{
  for(const term of requiredScotsTerms(source))if(!new RegExp(`\\b${escaped(term)}\\b`,'i').test(translation))throw new Error(`Required Scots term missing: ${term}`)
  const forbidden=forbiddenScotsLeak(translation)
  if(forbidden)throw new Error(`Scots contraction leaked: ${forbidden}`)
}
