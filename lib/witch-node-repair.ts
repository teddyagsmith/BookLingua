export type WitchRepairKind = 'scots'|'quotes'|'dialogue'

const SCOTS_OR_GAELIC=/\b(?:aye|wee|bairns?|weans?|lassie?|laird|wheest|handfast|dinnae|dinna|cannae|canna|couldna|haena|isna|shouldna|willnae|wouldnae|wouldna|didnae|doesnae|wasnae|kent|ken)\b/i
const GLOSSARY=/^\s*(?:aye|wee|bairns?|weans?|lassie?|laird|wheest|handfast|dinnae|dinna|cannae|canna|couldna|haena|isna|shouldna|willnae|wouldnae|wouldna|didnae|doesnae|wasnae|kent|ken)\s*[–—-]/i

/** Removes every punctuation and whitespace character, preserving letters and words. */
export function lettersAndWordsOnly(value:string){return value.replace(/[\p{P}\p{Z}\s]/gu,'')}

export function assertPunctuationOnlyRepair(before:string,after:string){
  if(lettersAndWordsOnly(before)!==lettersAndWordsOnly(after))throw new Error('Dialogue repair changed letters or words')
}

export function isScotsGlossary(source:string,translation:string){return GLOSSARY.test(source)&&/[–—-]/.test(translation)}
export function hasScotsSourceMarker(source:string){return SCOTS_OR_GAELIC.test(source)}

/**
 * A reversed quote is eligible only where the English source contains a true inner
 * single-quoted quotation. This deliberately does not infer a repair from target
 * punctuation alone: normal French adjacent dialogue has the same surface shape.
 */
export function hasSourceNestedSingleQuote(source:string){
  return /‘[^’\n]+’/.test(source)
}

export function hasReversedNestedTargetQuote(value:string){
  // A normal run of French dialogue is also «... » narration «... ».
  // The broken shape is an inner opening quote rendered as a closing guillemet:
  // « ... : »Inner text ... « ... ».  In particular, the internal » opens a
  // word immediately; normal French closes have a space/narration after them
  // and Spanish closures are followed by punctuation.  The source gate below
  // remains mandatory in repairKinds.
  return /«[^»\n]*»\p{L}[^«\n]*«[^»\n]*»/u.test(value)
}

export function hasFrenchIncisoComma(value:string){
  return /,\s*»\s*(?:dit|répondit|demanda|cria|murmura|ajouta|déclara|pensa)\b/iu.test(value)
}

/** Only paragraph-opening direct speech is eligible for Spanish/pt-BR conversion. */
export function hasOpeningDialogueQuote(value:string,language:string){
  if(!(language==='es-es'||language==='es-latam'||language==='es-419'||language==='pt-br'))return false
  return /^\s*[«“"]\S[\s\S]*[»”"]/.test(value)
}

export function repairKinds(source:string,before:string,language:string,scots:boolean):WitchRepairKind[]{
  const kinds:WitchRepairKind[]=[]
  if(scots&&!isScotsGlossary(source,before))kinds.push('scots')
  if(language==='fr'&&((hasSourceNestedSingleQuote(source)&&hasReversedNestedTargetQuote(before))||hasFrenchIncisoComma(before)))kinds.push('quotes')
  if((language==='es-es'||language==='es-latam'||language==='es-419')&&hasSourceNestedSingleQuote(source)&&hasReversedNestedTargetQuote(before))kinds.push('quotes')
  if(hasOpeningDialogueQuote(before,language))kinds.push('dialogue')
  return kinds
}
