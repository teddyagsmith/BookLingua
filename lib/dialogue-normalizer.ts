/** Mechanical cleanup for direct-speech punctuation after editorial review. */
function isSpanish(language:string){return language==='es-es'||language==='es-latam'||language==='es-419'}

export function normalizeDialogueTypography(text:string, language:string):string{
  let value=text
  // Reversed inner quotation marks are repaired only inside an already-open outer
  // guillemet quotation. A global »...« regex corrupts the attribution between two
  // perfectly normal adjacent dialogue segments. German never enters this path.
  if(language==='fr'||isSpanish(language)){
    let depth=0,output=''
    for(let index=0;index<value.length;index++){
      const char=value[index]
      if(char==='«'){depth++;output+=char;continue}
      if(char==='»'&&depth===1){
        const close=value.indexOf('«',index+1),nextClose=value.indexOf('»',index+1)
        const inner=close>=0&&(nextClose<0||close<nextClose)?value.slice(index+1,close):''
        const before=value[index-1]||'',trimmed=inner.trim()
        if((before===':'||/\s/.test(before))&&/^[\p{L}]/u.test(trimmed)&&!/^[,;:]/.test(trimmed)){
          output+='“'+trimmed+'”';index=close;continue
        }
        depth--;output+=char;continue
      }
      output+=char
    }
    value=output
  }
  if(language==='fr'){
    // Keep the existing French no-break spaces inside guillemets. Only place a comma
    // after the closing mark when it is an attribution comma.
    return value.replace(/,\s*\u00a0»(?=\s*(?:dit|répondit|demanda|cria|murmura|ajouta|déclara|pensa)\b)/gi, '\u00a0»,')
  }
  if(isSpanish(language)||language==='pt-br'){
    // Direct speech at a paragraph/line boundary should use a raya. This narrow rule
    // avoids converting quotations used inside narration, letters or thoughts.
    value=value.replace(/(^|\n)\s*[«“"]\s*([^«»“”"\n]+?)\s*[»”"](?=(?:\s*(?:,|—|\.|!|\?|…)|\s*$))/g, (_m,prefix,speech)=>`${prefix}—${speech.trim()}`)
    // A reporting clause immediately after direct speech is an inciso.
    value=value.replace(/—([^\n—]+?)([,.])\s+((?:dijo|dijo él|dijo ella|preguntó|gritó|susurró|respondió|llamó|disse|perguntou|gritou|sussurrou|respondeu)\b[^\n.!?…]*)([.!?…]?)/gi, (_m,speech,_punct,tag,end)=>`—${speech.trim()} —${tag.trim()}—${end||'.'}`)
  }
  return value
}
