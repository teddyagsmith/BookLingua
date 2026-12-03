/** Mechanical cleanup for direct-speech punctuation after editorial review. */
function isSpanish(language:string){return language==='es-es'||language==='es-latam'||language==='es-419'}

export function normalizeDialogueTypography(text:string, language:string):string{
  // Reversed inner quotation marks are never a legitimate nested-quote style in the
  // target languages covered by this policy.
  let value=text.replace(/»\s*([^«]+?)\s*«/g, '“$1”')
  if(language==='fr'){
    // Keep the existing French no-break spaces inside guillemets. Only place a comma
    // after the closing mark when it is an attribution comma.
    return value.replace(/,\s*\u00a0»(?=\s*(?:dit|répondit|demanda|cria|murmura|ajouta|déclara|pensa)\b)/gi, '\u00a0»,')
  }
  if(isSpanish(language)||language==='pt-br'){
    // Direct speech at a paragraph/line boundary should use a raya. This narrow rule
    // avoids converting quotations used inside narration, letters or thoughts.
    value=value.replace(/(^|\n|(?<=[.!?…]\s))\s*[«“"]\s*([^«»“”"\n]+?)\s*[»”"](?=(?:\s*(?:,|—|\.|!|\?|…)|\s*$))/g, (_m,prefix,speech)=>`${prefix}—${speech.trim()}`)
    // A reporting clause immediately after direct speech is an inciso.
    value=value.replace(/—([^\n—]+?)([,.])\s+((?:dijo|dijo él|dijo ella|preguntó|gritó|susurró|respondió|llamó|disse|perguntou|gritou|sussurrou|respondeu)\b[^\n.!?…]*)([.!?…]?)/gi, (_m,speech,_punct,tag,end)=>`—${speech.trim()} —${tag.trim()}—${end||'.'}`)
  }
  return value
}
