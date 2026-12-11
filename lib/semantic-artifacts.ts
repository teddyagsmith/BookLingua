import AdmZip from 'adm-zip'
import { createHash } from 'node:crypto'
import path from 'node:path'
import sharp from 'sharp'
import { AlignmentType, Document, HeadingLevel, Packer, Paragraph, TextRun } from 'docx'
import { SemanticDocumentV2, SemanticNodeV2, validateSemanticDocument } from './semantic-document'
import { deterministicDocx } from './deterministic-docx'
import { BOOKLINGUA_CLEAN_BOOK_STYLE } from './formatting-policy'
import { TitleAuthority } from './authoritative-title'
import { blockEmphasisRuns, distributeEmphasis, EmphasisRun, parseInlineStyles } from './inline-emphasis'
import { epubBlockMarkup } from './semantic-parser'
import { localeEpubTag } from './locales'

function heading(level: number | null): typeof HeadingLevel[keyof typeof HeadingLevel] {
  return level === 1 ? HeadingLevel.HEADING_1 : level === 2 ? HeadingLevel.HEADING_2 : level === 3 ? HeadingLevel.HEADING_3 : HeadingLevel.HEADING_4
}

function assertTranslated(document: SemanticDocumentV2): void {
  const errors = validateSemanticDocument(document)
  if (errors.length) throw new Error(errors.join('; '))
  if (document.nodes.some(node => !node.translatedText?.trim())) throw new Error('Semantic artifact input has missing translated nodes')
}

function emphasisTextRuns(runs: EmphasisRun[]): TextRun[] {
  return runs.map(run => new TextRun({
    text: decodeVisibleEntities(run.text),
    italics: run.italic || undefined,
    bold: run.bold || undefined,
    superScript: run.superscript || undefined,
  }))
}

/** Emphasis for each node, keyed by sourceLocation, recovered from an EPUB source. */
export function epubEmphasisByLocation(source: Buffer): Map<string, EmphasisRun[]> {
  const zip: any = new AdmZip(source)
  const css = zip.getEntries()
    .filter((entry: any) => entry.entryName.toLowerCase().endsWith('.css'))
    .map((entry: any) => entry.getData().toString('utf8')).join('\n')
  const styles = parseInlineStyles(css)
  const result = new Map<string, EmphasisRun[]>()
  for (const [location, inner] of Array.from(epubBlockMarkup(source))) {
    const runs = blockEmphasisRuns(inner, styles)
    if (runs.some(run => run.italic || run.bold || run.superscript)) result.set(location, runs)
  }
  return result
}

/** Recover the aligned runs actually written to a Final DOCX, keyed back to its
 * semantic nodes. This lets a DOCX-origin dual-format build carry the same
 * italic/bold spans into its generated EPUB. */
export function docxEmphasisByLocation(source:Buffer,document:SemanticDocumentV2):Map<string,EmphasisRun[]>{
  const zip:any=new AdmZip(source),xml=zip.getEntry('word/document.xml')?.getData().toString('utf8')||''
  const paragraphs=(Array.from(xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) as RegExpMatchArray[]).map(match=>{
    const runs=(Array.from(match[1].matchAll(/<w:r\b[^>]*>([\s\S]*?)<\/w:r>/g)) as RegExpMatchArray[]).map(run=>({
      text:decodeXml((Array.from(run[1].matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)) as RegExpMatchArray[]).map(text=>text[1]).join('')),
      italic:/<w:i(?:\s[^>]*)?\/?\s*>/.test(run[1]),bold:/<w:b(?:\s[^>]*)?\/?\s*>/.test(run[1]),superscript:/<w:vertAlign\b[^>]*w:val=["']superscript["']/.test(run[1]),
    })).filter(run=>run.text)
    return {text:runs.map(run=>run.text).join(''),runs}
  })
  const normal=(value:string)=>decodeVisibleEntities(value).replace(/\s+/g,' ').trim()
  const result=new Map<string,EmphasisRun[]>();let cursor=0
  for(const node of document.nodes){
    const expected=normal(node.translatedText||'')
    while(cursor<paragraphs.length&&normal(paragraphs[cursor].text)!==expected)cursor++
    if(cursor>=paragraphs.length)break
    const runs=paragraphs[cursor++].runs
    if(runs.some(run=>run.italic||run.bold||run.superscript))result.set(node.sourceLocation,runs)
  }
  return result
}

function nodeParagraph(node: SemanticNodeV2, text: string, runs?: TextRun[], index = 0): Paragraph {
  text = decodeVisibleEntities(text)
  if (node.type === 'heading') return new Paragraph({
    children: runs || [new TextRun(text)],
    heading: heading(node.headingLevel),
    pageBreakBefore: node.headingLevel === 1 && index > 0,
    alignment: node.headingLevel === 1 ? AlignmentType.CENTER : undefined,
    spacing: { before: node.headingLevel === 1 ? 360 : 180, after: 240 },
    keepNext: true,
  })
  return new Paragraph({
    children: runs || [new TextRun(text)],
    bullet: node.type === 'list_item' ? { level: 0 } : undefined,
    alignment: AlignmentType.JUSTIFIED,
    indent: node.type === 'paragraph' ? { firstLine: BOOKLINGUA_CLEAN_BOOK_STYLE.firstLineIndentTwips } : undefined,
    spacing: { line: BOOKLINGUA_CLEAN_BOOK_STYLE.bodyLineSpacingTwips, after: 80 },
    widowControl: true,
  })
}

function semanticStyles() {
  return {
    // Override docx's built-in semantic styles in place. Adding Title/Heading1
    // again through paragraphStyles creates duplicate style IDs; Word and Drive
    // are then free to choose the oversized built-in definition.
    default: {
      document: { run: { font: BOOKLINGUA_CLEAN_BOOK_STYLE.bodyFont, size: BOOKLINGUA_CLEAN_BOOK_STYLE.bodySizeHalfPoints } },
      title: { run: { font: BOOKLINGUA_CLEAN_BOOK_STYLE.bodyFont, size: BOOKLINGUA_CLEAN_BOOK_STYLE.titleSizeHalfPoints, bold: true }, paragraph: { alignment: AlignmentType.CENTER, spacing: { after: 240 } } },
      heading1: { run: { font: BOOKLINGUA_CLEAN_BOOK_STYLE.chapterHeadingFont, size: BOOKLINGUA_CLEAN_BOOK_STYLE.chapterHeadingSizeHalfPoints, bold: true }, paragraph: { alignment: AlignmentType.CENTER, spacing: { before: 240, after: 200 } } },
      heading2: { run: { font: BOOKLINGUA_CLEAN_BOOK_STYLE.chapterHeadingFont, size: 30, bold: true }, paragraph: { spacing: { before: 200, after: 120 } } },
      heading3: { run: { font: BOOKLINGUA_CLEAN_BOOK_STYLE.chapterHeadingFont, size: 26, bold: true }, paragraph: { spacing: { before: 160, after: 100 } } },
      heading4: { run: { font: BOOKLINGUA_CLEAN_BOOK_STYLE.chapterHeadingFont, size: 24, bold: true }, paragraph: { spacing: { before: 140, after: 80 } } },
      heading5: { run: { font: BOOKLINGUA_CLEAN_BOOK_STYLE.chapterHeadingFont, size: 22, bold: true }, paragraph: { spacing: { before: 120, after: 60 } } },
      heading6: { run: { font: BOOKLINGUA_CLEAN_BOOK_STYLE.chapterHeadingFont, size: 22, bold: true }, paragraph: { spacing: { before: 120, after: 60 } } },
    },
  }
}

/** Ensure every renderer has one concrete baseline for otherwise unstyled body paragraphs. */
export function ensureDefaultNormalStyle(buffer: Buffer): Buffer {
  const zip: any = new AdmZip(buffer)
  const stylesEntry = zip.getEntry('word/styles.xml')
  if (!stylesEntry) return buffer
  let styles = stylesEntry.getData().toString('utf8')
  const defaultParagraphStyles = Array.from(styles.matchAll(/<w:style\b[^>]*\bw:type=["']paragraph["'][^>]*\bw:default=["']1["']|<w:style\b[^>]*\bw:default=["']1["'][^>]*\bw:type=["']paragraph["']/gi))
  if (defaultParagraphStyles.length === 0) {
    const normalStyle=`<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:line="${BOOKLINGUA_CLEAN_BOOK_STYLE.bodyLineSpacingTwips}" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="${BOOKLINGUA_CLEAN_BOOK_STYLE.bodySizeHalfPoints}"/><w:szCs w:val="${BOOKLINGUA_CLEAN_BOOK_STYLE.bodySizeHalfPoints}"/><w:rFonts w:ascii="${BOOKLINGUA_CLEAN_BOOK_STYLE.bodyFont}" w:cs="${BOOKLINGUA_CLEAN_BOOK_STYLE.bodyFont}" w:eastAsia="${BOOKLINGUA_CLEAN_BOOK_STYLE.bodyFont}" w:hAnsi="${BOOKLINGUA_CLEAN_BOOK_STYLE.bodyFont}"/></w:rPr></w:style>`
    styles=styles.replace(/(<w:styles\b[^>]*>)/,`$1${normalStyle}`)
    zip.updateFile('word/styles.xml',Buffer.from(styles))
  }
  return zip.toBuffer()
}

function translatedTitleAlreadyPresent(document: SemanticDocumentV2, title: string): boolean {
  const normalized = (value: string) => value.normalize('NFKC').toLocaleLowerCase().replace(/[^\w\u00c0-\u024f]+/g, ' ').trim()
  return document.nodes.some(node => node.type === 'heading' && normalized(node.translatedText || '') === normalized(title))
}

function joinHeadingFragments(values:string[]):string{
  return values.reduce((result,value)=>{
    const clean=decodeVisibleEntities(value).trim()
    if(!result)return clean
    if(/[-‐-―]\s*$/.test(result))return /^[a-zà-öø-ÿäöüß]/.test(clean)?`${result.replace(/[-‐-―]\s*$/,'')}${clean}`:`${result}${clean}`
    return `${result} ${clean}`
  },'')
}

/** Collapse a numbered chapter heading split across adjacent display blocks. */
export function consolidatedArtifactNodes(document:SemanticDocumentV2):SemanticNodeV2[]{
  const output:SemanticNodeV2[]=[]
  for(let index=0;index<document.nodes.length;index++){
    const node=document.nodes[index]
    if(node.type==='heading'&&/^(?:chapter\s+(?:\d+|[ivxlcdm]+)|part\s+[ivxlcdm]+)\s*:?$/i.test(decodeVisibleEntities(node.sourceText).trim())){
      const group=[node]
      while((document.nodes[index+1]?.type==='heading'&&!/^(?:chapter\s+(?:\d+|[ivxlcdm]+)|part\s+[ivxlcdm]+)\b/i.test(decodeVisibleEntities(document.nodes[index+1].sourceText).trim()))||(document.nodes[index+1]?.type==='paragraph'&&document.nodes[index+2]?.type==='heading'&&!/^(?:chapter\s+(?:\d+|[ivxlcdm]+)|part\s+[ivxlcdm]+)\b/i.test(decodeVisibleEntities(document.nodes[index+2].sourceText).trim())&&decodeVisibleEntities(document.nodes[index+1].sourceText).trim().split(/\s+/).length<=8&&!/[.!?]$/.test(decodeVisibleEntities(document.nodes[index+1].sourceText).trim())))group.push(document.nodes[++index])
      output.push({...node,sourceText:joinHeadingFragments(group.map(item=>item.sourceText)),translatedText:joinHeadingFragments(group.map(item=>item.translatedText||''))})
    }else output.push(node)
  }
  return output
}

export function artifactDocxNodes(document:SemanticDocumentV2):SemanticNodeV2[]{
  const nodes=consolidatedArtifactNodes(document)
  const tocIndex=nodes.findIndex(node=>/^(?:table of contents|contents)$/i.test(decodeVisibleEntities(node.sourceText).trim()))
  const firstBodyHeading=nodes.findIndex((node,index)=>index>tocIndex&&node.type==='heading')
  if(tocIndex<0||firstBodyHeading<0)return nodes
  const chapterHeadings=nodes.slice(firstBodyHeading).filter(node=>node.type==='heading'&&(/^(?:introduction|chapter\s+(?:\d+|[ivxlcdm]+)\b)/i.test(decodeVisibleEntities(node.sourceText).trim())))
  if(!chapterHeadings.length)return nodes
  const tocRows=chapterHeadings.map((node,index)=>({...node,id:`${node.id}-toc`,order:nodes[tocIndex].order+index+1,type:'paragraph' as const,headingLevel:null,chapterId:null}))
  return [...nodes.slice(0,tocIndex+1),...tocRows,...nodes.slice(firstBodyHeading)]
}

/** The order author is authoritative; source heuristics are only a legacy fallback. */
export function resolveBookAuthor(document:SemanticDocumentV2,fallback?:string):string|undefined{
  const clean=decodeVisibleEntities(fallback||'').replace(/^prepared for\s+/i,'').trim()
  if(clean)return clean
  const about=document.nodes.findIndex(node=>/^about the author$/i.test(decodeVisibleEntities(node.sourceText).trim()))
  const candidate=about>=0?decodeVisibleEntities(document.nodes[about+1]?.sourceText||'').trim():''
  if(candidate&&candidate.length<=120&&!/[.!?]$/.test(candidate))return candidate
  return undefined
}

export function decodeVisibleEntities(value:string):string{
  const named:Record<string,string>={
    nbsp:'\u00a0',ensp:'\u2002',emsp:'\u2003',thinsp:'\u2009',
    ndash:'–',mdash:'—',hellip:'…',
    lsquo:'‘',rsquo:'’',sbquo:'‚',ldquo:'“',rdquo:'”',bdquo:'„',
    laquo:'«',raquo:'»',lsaquo:'‹',rsaquo:'›',bull:'•',middot:'·',
    copy:'©',reg:'®',trade:'™',deg:'°',plusmn:'±',times:'×',divide:'÷',
  }
  let previous=''
  let output=value
  for(let i=0;i<3&&output!==previous;i++){
    previous=output
    output=output
      .replace(/&#x([0-9a-f]+);/gi,(_m,hex)=>String.fromCodePoint(parseInt(hex,16)))
      .replace(/&#(\d+);/g,(_m,decimal)=>String.fromCodePoint(parseInt(decimal,10)))
      .replace(/&(?:amp|apos|quot|lt|gt|nbsp);/g,entity=>({ '&amp;':'&','&apos;':"'",'&quot;':'"','&lt;':'<','&gt;':'>','&nbsp;':'\u00a0' }[entity]!))
      .replace(/&([a-z]+);/gi,(entity,name)=>named[name.toLowerCase()]??entity)
  }
  return output
}

export async function buildSemanticDocx(document: SemanticDocumentV2, title: string, mode: 'pass1' | 'final', emphasis?: Map<string, EmphasisRun[]>): Promise<Buffer> {
  assertTranslated(document)
  const children: Paragraph[] = []
  if (!translatedTitleAlreadyPresent(document, title)) children.push(new Paragraph({ text: title, heading: HeadingLevel.TITLE }))
  artifactDocxNodes(document).forEach((node, index) => {
    const sourceRuns = emphasis?.get(node.sourceLocation)
    const distributed = sourceRuns && distributeEmphasis(sourceRuns, node.translatedText!)
    children.push(nodeParagraph(node, node.translatedText!, distributed ? emphasisTextRuns(distributed) : undefined, index))
  })
  return deterministicDocx(ensureDefaultNormalStyle(Buffer.from(await Packer.toBuffer(new Document({
    styles: semanticStyles(),
    sections: [{ properties: { page: { margin: BOOKLINGUA_CLEAN_BOOK_STYLE.pageMarginsTwips } }, children }],
  })))))
}

type DiffToken = { text: string; kind: 'same' | 'delete' | 'insert' }

export function wordLevelDiff(before: string, after: string): DiffToken[] {
  const typography=(value:string)=>value.normalize('NFC').replace(/[’‘]/g,"'").replace(/[“”]/g,'"').replace(/\u00a0/g,' ')
  if(typography(before)===typography(after))return [{text:after,kind:'same'}]
  const a = before.match(/\s+|[^\s]+/g) || []
  const b = after.match(/\s+|[^\s]+/g) || []
  const meaningfulA=new Set(a.filter(token=>/[A-Za-zÀ-ÿ0-9]/.test(token)).map(token=>token.toLocaleLowerCase()))
  if(!b.some(token=>meaningfulA.has(token.toLocaleLowerCase())))return [{text:before,kind:'delete'},{text:after,kind:'insert'}]
  if (a.length * b.length > 250_000) {
    let prefix = 0; while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
    let suffix = 0; while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++
    return [
      ...a.slice(0,prefix).map(text=>({text,kind:'same' as const})),
      ...a.slice(prefix,a.length-suffix).map(text=>({text,kind:'delete' as const})),
      ...b.slice(prefix,b.length-suffix).map(text=>({text,kind:'insert' as const})),
      ...a.slice(a.length-suffix).map(text=>({text,kind:'same' as const})),
    ]
  }
  const matrix = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) matrix[i][j] = a[i] === b[j] ? matrix[i + 1][j + 1] + 1 : Math.max(matrix[i + 1][j], matrix[i][j + 1])
  const result: DiffToken[] = []; let i = 0; let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { result.push({ text: a[i++], kind: 'same' }); j++ }
    else if (i < a.length && j < b.length && matrix[i][j + 1] === matrix[i + 1][j]) result.push({ text: a[i++], kind: 'delete' })
    else if (j < b.length && (i === a.length || matrix[i][j + 1] > matrix[i + 1][j])) result.push({ text: b[j++], kind: 'insert' })
    else result.push({ text: a[i++], kind: 'delete' })
  }
  return result
}

function reviewDiffRuns(before:string,after:string):TextRun[]{
  const tokens=wordLevelDiff(before,after)
  return tokens.map((token,index)=>{
    const previous=tokens[index-1]
    const separatesReplacement=previous&&previous.kind!==token.kind&&previous.kind!=='same'&&token.kind!=='same'
      &&!/[\s]$/.test(previous.text)&&!/^\s/.test(token.text)
    return new TextRun({
      text:`${separatesReplacement?' ':''}${decodeVisibleEntities(token.text)}`,
      strike:token.kind==='delete',highlight:token.kind==='same'?undefined:'yellow',
    })
  })
}

export async function buildSemanticReviewDocx(pass1: SemanticDocumentV2, pass2: SemanticDocumentV2, title: string): Promise<Buffer> {
  assertTranslated(pass1); assertTranslated(pass2)
  if (pass1.sourceHash !== pass2.sourceHash) throw new Error('Review documents have different source fingerprints')
  const changeCount = pass1.nodes.filter((first, index) => first.translatedText !== pass2.nodes[index]?.translatedText).length
  const children: Paragraph[] = [
    new Paragraph({ text: `${title} — Review`, heading: HeadingLevel.TITLE }),
    new Paragraph({ text: 'How to use this file', heading: HeadingLevel.HEADING_1 }),
    new Paragraph('Read this as a polished translation with editorial changes marked in place. Yellow strikethrough shows wording removed during editorial review; adjacent yellow text shows its replacement. Unmarked text was unchanged. Accept or reject marked revisions in Word as appropriate.'),
    ...(changeCount === 0 ? [new Paragraph('Editorial review completed: no wording changes were required, so this document intentionally contains no highlighted revisions.')] : []),
  ]
  // A source-preserving DOCX already contains its author's TOC paragraphs. Replacing
  // them with synthesized rows makes Review a different book from Final. EPUB/clean
  // output still uses the synthesized artifact sequence where it is required.
  const firstNodes=pass1.sourceFormat==='docx'?pass1.nodes:artifactDocxNodes(pass1)
  const secondNodes=pass2.sourceFormat==='docx'?pass2.nodes:artifactDocxNodes(pass2)
  firstNodes.forEach((first, index) => {
    const second = secondNodes[index]
    if (!second || second.id !== first.id) throw new Error('Review semantic identity mismatch')
    if (first.translatedText === second.translatedText) children.push(nodeParagraph(second, second.translatedText!, undefined, index))
    else children.push(nodeParagraph(second, '', reviewDiffRuns(decodeVisibleEntities(first.translatedText!),decodeVisibleEntities(second.translatedText!)), index))
  })
  return deterministicDocx(ensureDefaultNormalStyle(Buffer.from(await Packer.toBuffer(new Document({ styles: semanticStyles(), sections: [{ properties: { page: { margin: BOOKLINGUA_CLEAN_BOOK_STYLE.pageMarginsTwips } }, children }] })))))
}

const CORE_EPUB_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/svg+xml'])

/** Convert non-core raster images and rewrite every EPUB reference before validation. */
export async function normalizeEpubImages(buffer: Buffer): Promise<Buffer> {
  const zip: any = new AdmZip(buffer)
  const opfEntry = zip.getEntries().find((entry: any) => /\.opf$/i.test(entry.entryName))
  if (!opfEntry) throw new Error('EPUB OPF missing while normalizing images')
  let opf = opfEntry.getData().toString('utf8')
  const opfDir = path.posix.dirname(opfEntry.entryName) === '.' ? '' : path.posix.dirname(opfEntry.entryName)
  const replacements = new Map<string, string>()
  const itemPattern = /<item\b[^>]*\bhref=(['"])(.*?)\1[^>]*\bmedia-type=(['"])(.*?)\3[^>]*\/?\s*>/gi
  for (const match of Array.from(opf.matchAll(itemPattern)) as RegExpMatchArray[]) {
    const href = match[2], mediaType = match[4].toLowerCase()
    if (!mediaType.startsWith('image/') || CORE_EPUB_IMAGE_TYPES.has(mediaType)) continue
    const oldPath = path.posix.normalize(path.posix.join(opfDir, decodeURIComponent(href)))
    const entry = zip.getEntry(oldPath)
    if (!entry) throw new Error(`EPUB image declared in OPF is missing: ${oldPath}`)
    const newPath = oldPath.replace(/\.[^./]+$/, '') + '.png'
    const png = await sharp(entry.getData(), { pages: 1 }).png().toBuffer()
    zip.addFile(newPath, png)
    zip.deleteFile(oldPath)
    replacements.set(oldPath, newPath)
  }
  if (!replacements.size) return buffer
  for (const entry of zip.getEntries()) {
    if (!/\.(?:opf|xhtml?|html|css|ncx)$/i.test(entry.entryName)) continue
    let text = entry.getData().toString('utf8')
    for (const [oldPath, newPath] of Array.from(replacements.entries())) {
      const relativeOld = path.posix.relative(path.posix.dirname(entry.entryName), oldPath)
      const relativeNew = path.posix.relative(path.posix.dirname(entry.entryName), newPath)
      text = text.split(relativeOld).join(relativeNew).split(encodeURI(relativeOld)).join(encodeURI(relativeNew))
      if (entry.entryName === opfEntry.entryName) text = text.replace(new RegExp(`(href=["'])${relativeNew.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(["'][^>]*media-type=["'])image/[^"']+`, 'g'), (_match: string, prefix: string, suffix: string) => `${prefix}${relativeNew}${suffix}image/png`)
    }
    zip.updateFile(entry.entryName, Buffer.from(text))
  }
  const output: any = new (AdmZip as any)(undefined, { noSort: true })
  const mimetype = zip.getEntry('mimetype')
  if (!mimetype) throw new Error('EPUB mimetype missing while normalizing images')
  output.addFile('mimetype', mimetype.getData()); output.getEntry('mimetype').header.method = 0
  for (const entry of zip.getEntries()) if (entry.entryName !== 'mimetype') output.addFile(entry.entryName, entry.getData())
  return output.toBuffer()
}

function escapeXml(text: string): string {
  return decodeVisibleEntities(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function decodeXml(text: string): string {
  return text.replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,'&')
}

function replaceDocxParagraphText(inner: string, translated: string): string {
  const textPattern=/<w:t\b([^>]*)>([\s\S]*?)<\/w:t>/g
  const matches=Array.from(inner.matchAll(textPattern))
  const styledRuns:EmphasisRun[]=matches.map(match=>{
    const start=inner.lastIndexOf('<w:r',match.index),end=inner.indexOf('</w:r>',match.index)
    const run=start>=0&&end>=0?inner.slice(start,end):''
    return {text:decodeXml(match[2]),italic:/<w:i(?:\s[^>]*)?\/?\s*>/.test(run),bold:/<w:b(?:\s[^>]*)?\/?\s*>/.test(run)}
  })
  const distributed=distributeEmphasis(styledRuns,translated)
  if(distributed){
    // Allocate within a same-style group only.  Formatting boundaries now follow
    // the aligned target span; Word's arbitrary source run fragmentation cannot
    // shift italic/bold onto an adjacent translated word.
    const style=(run:EmphasisRun)=>`${run.italic?'i':''}${run.bold?'b':''}${run.superscript?'s':''}`
    const values=Array(matches.length).fill('') as string[]
    let sourceAt=0,targetAt=0
    while(sourceAt<styledRuns.length&&targetAt<distributed.length){
      const sourceStyle=style(styledRuns[sourceAt]),targetStyle=style(distributed[targetAt])
      if(sourceStyle!==targetStyle)break
      let sourceEnd=sourceAt+1
      while(sourceEnd<styledRuns.length&&style(styledRuns[sourceEnd])===sourceStyle)sourceEnd++
      const targetText=distributed[targetAt].text
      const sourceWords=styledRuns.slice(sourceAt,sourceEnd).map(run=>(run.text.trim().match(/\S+/g)||[]).length)
      const targetWordCount=(targetText.match(/\S+/g)||[]).length
      const targetTokens=targetText.match(/\s+|\S+/g)||[]
      const total=Math.max(1,sourceWords.reduce((sum,count)=>sum+count,0));let wordAt=0,tokenAt=0
      for(let index=sourceAt;index<sourceEnd;index++){
        const last=index===sourceEnd-1,remaining=targetWordCount-wordAt
        const count=last?remaining:Math.max(0,Math.min(remaining,Math.round(targetWordCount*sourceWords[index-sourceAt]/total)))
        let value='',taken=0
        while(tokenAt<targetTokens.length&&(taken<count||/^\s+$/.test(targetTokens[tokenAt]))){
          const token=targetTokens[tokenAt++];value+=token;if(!/^\s+$/.test(token))taken++
        }
        if(last&&tokenAt<targetTokens.length)value+=targetTokens.slice(tokenAt).join('')
        values[index]=value;wordAt+=taken
      }
      sourceAt=sourceEnd;targetAt++
    }
    if(sourceAt===styledRuns.length&&targetAt===distributed.length){
      let index=0
      return inner.replace(textPattern,(_full:string,attrs:string)=>{
        const value=values[index++]||''
        if(!value)return ''
        return `<w:t${attrs}${/^\s|\s$/.test(value)&&!attrs.includes('xml:space')?' xml:space="preserve"':''}>${escapeXml(value)}</w:t>`
      })
    }
  }
  const sourceWeights=matches.map(match=>decodeXml(match[2]).trim().split(/\s+/).filter(Boolean).length)
  // Keep the target text's separators with their preceding word. Splitting on
  // `\s+` and joining with an ASCII space silently corrupts French U+00A0/U+202F
  // while reflowing a source DOCX across its original formatting runs.
  const words=translated.trim().match(/\S+(?:\s+|$)/g)||[];let offset=0;const total=Math.max(1,sourceWeights.reduce((a,b)=>a+b,0));let index=0
  return inner.replace(textPattern,(_full:string,attrs:string)=>{
    const current=index++
    const remaining=words.length-offset,count=current===matches.length-1?remaining:Math.max(0,Math.min(remaining,Math.round(words.length*(sourceWeights[current]||0)/total)))
    const value=words.slice(offset,offset+count).join('');offset+=count
    // A source paragraph can contain formatting-only or whitespace-only text runs.
    // Leaving an empty w:t between populated runs creates a real Word boundary that
    // downstream readers handle inconsistently. Keep the surrounding w:r formatting
    // container, but omit the empty text element entirely.
    if(!value)return ''
    return `<w:t${attrs}${/^\s|\s$/.test(value)&&!attrs.includes('xml:space')?' xml:space="preserve"':''}>${escapeXml(value)}</w:t>`
  })
}

/** Empty text elements add no WordprocessingML semantics. Preserve their runs,
 * drawings, bookmarks and page-break properties, but remove the obsolete w:t node. */
export async function removeObsoleteEmptyTextElements(buffer:Buffer):Promise<Buffer>{
  const zip:any=new AdmZip(buffer),entry=zip.getEntry('word/document.xml')
  if(!entry)throw new Error('DOCX document.xml missing while removing empty text elements')
  const xml=entry.getData().toString('utf8').replace(/<w:t\b[^>]*>\s*<\/w:t>/g,'')
  zip.updateFile('word/document.xml',Buffer.from(xml))
  return deterministicDocx(zip.toBuffer())
}

function applySemanticParagraphStyle(inner:string,node:SemanticNodeV2):string{
  if(node.type!=='heading')return inner
  const style=`Heading${Math.max(1,Math.min(3,node.headingLevel||1))}`
  if(/<w:pPr\b[^>]*>/.test(inner)){
    if(/<w:pStyle\b[^>]*\/?\s*>/.test(inner))return inner.replace(/<w:pStyle\b[^>]*\/?\s*>/,`<w:pStyle w:val="${style}"/>`)
    return inner.replace(/<w:pPr\b([^>]*)>/,`<w:pPr$1><w:pStyle w:val="${style}"/>`)
  }
  return `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>${inner}`
}

export async function buildSemanticDocxPreservingSource(source:Buffer,document:SemanticDocumentV2):Promise<Buffer>{
  assertTranslated(document)
  if(document.sourceFormat!=='docx')throw new Error('Source-preserving DOCX output requires a DOCX semantic source')
  const zip:any=new AdmZip(source),entry=zip.getEntry('word/document.xml');if(!entry)throw new Error('DOCX document.xml missing')
  let nodeIndex=0
  // Ignore pictographs only while matching: the original run remains untouched.
  const normalize=(value:string)=>value.normalize('NFKC').replace(/[\u2600-\u27bf]/g,'').replace(/\s+/g,' ').trim()
  // Text boxes often hold a visual TOC duplicate that the semantic parser omits.
  const sourceXml=entry.getData().toString('utf8')
  const matchableXml=sourceXml.replace(/<w:txbxContent\b[^>]*>[\s\S]*?<\/w:txbxContent>/g,(block:string)=>block.replace(/<\/?w:p\b/g,(tag:string)=>tag.replace('w:p','bl:p')))
  const xml=matchableXml.replace(/<w:p\b([^>]*)>([\s\S]*?)<\/w:p>/g,(full:string,attrs:string,inner:string)=>{
    const sourceText=normalize(Array.from(inner.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)).map(match=>decodeXml(match[1])).join(''))
    if(!sourceText)return full
    const node=document.nodes[nodeIndex]
    if(!node||normalize(node.sourceText)!==sourceText)throw new Error(`DOCX source presentation does not align at semantic node ${nodeIndex+1}`)
    nodeIndex++
    return `<w:p${attrs}>${applySemanticParagraphStyle(replaceDocxParagraphText(inner,node.translatedText!),node)}</w:p>`
  }).replace(/<\/?bl:p\b/g,(tag:string)=>tag.replace('bl:p','w:p'))
  if(nodeIndex!==document.nodes.length)throw new Error('DOCX source presentation has incomplete semantic coverage')
  zip.updateFile('word/document.xml',Buffer.from(xml))
  const stylesEntry=zip.getEntry('word/styles.xml')
  if(stylesEntry){
    let styles=stylesEntry.getData().toString('utf8')
    // Preserved source stylesheets sometimes point every style at a "Normal" base that is
    // never actually defined (no styleId="Normal", nothing flagged w:default). Different
    // renderers guess differently when that reference dangles (Word/Pages can fall back to
    // bold+centered), so guarantee a real default paragraph style exists before shipping.
    const missing=[1,2,3].filter(level=>!new RegExp(`w:styleId=["']Heading${level}["']`).test(styles))
    if(missing.length)styles=styles.replace(/<\/w:styles>\s*$/,`${missing.map(level=>`<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:outlineLvl w:val="${level-1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${level===1?32:28}"/></w:rPr></w:style>`).join('')}</w:styles>`)
    zip.updateFile('word/styles.xml',Buffer.from(styles))
  }
  return removeObsoleteEmptyTextElements(ensureDefaultNormalStyle(zip.toBuffer()))
}

export async function buildFinalSemanticDocx(source:Buffer,document:SemanticDocumentV2,title:string):Promise<Buffer>{
  let finalDocx:Buffer|undefined
  if(document.sourceFormat==='docx'&&document.parserConfidence>=0.6){
    try{finalDocx=await buildSemanticDocxPreservingSource(source,document)}catch(error){
      if(document.parserConfidence>=0.85)throw error
    }
  }
  if(finalDocx)return finalDocx
  const emphasis = document.sourceFormat === 'epub' ? epubEmphasisByLocation(source) : undefined
  const clean=await buildSemanticDocx(document,title,'final',emphasis)
  if(document.sourceFormat==='docx')assertDocxPresentationParity(source,clean)
  return clean
}

type DocxPresentationMetrics={images:number;bold:number;italics:number}
function docxPresentationMetrics(buffer:Buffer):DocxPresentationMetrics{
  const zip:any=new AdmZip(buffer),document=zip.getEntry('word/document.xml')?.getData().toString('utf8')||''
  const rels=zip.getEntry('word/_rels/document.xml.rels')?.getData().toString('utf8')||''
  const media=zip.getEntries().filter((entry:any)=>/^word\/media\//i.test(entry.entryName)).length
  return {images:Math.max(media,(document.match(/<a:blip\b[^>]*\br:embed=/g)||[]).length,(rels.match(/relationships\/image/gi)||[]).length),bold:(document.match(/<w:b(?:\s[^>]*)?\/?>(?:<\/w:b>)?/g)||[]).length,italics:(document.match(/<w:i(?:\s[^>]*)?\/?>(?:<\/w:i>)?/g)||[]).length}
}
/** Reject a clean fallback that silently strips meaningful DOCX presentation. */
export function assertDocxPresentationParity(source:Buffer,finalDocx:Buffer):void{
  const before=docxPresentationMetrics(source),after=docxPresentationMetrics(finalDocx)
  const losses=(Object.keys(before) as Array<keyof DocxPresentationMetrics>).filter(key=>after[key]<before[key])
  if(losses.length)throw new Error(`Final DOCX lost source presentation: ${losses.map(key=>`${key} ${before[key]}→${after[key]}`).join(', ')}`)
}

function replaceTextPreservingInline(inner: string, translated: string): string {
  // Publisher EPUBs commonly render a drop cap as a single letter in <big>
  // followed immediately by the remainder of the word. Never assign a whole
  // translated word to that inline node: doing so produces <big>La</big>MDMA
  // and then the generic inline-spacing cleanup corrupts the word boundary.
  const dropCap = inner.match(/^\s*<big\b([^>]*)>([A-Za-zÀ-ÖØ-öø-ÿ])<\/big>(?=[A-Za-zÀ-ÖØ-öø-ÿ])/i)
  if (dropCap) {
    const leading = translated.match(/^\s*/)?.[0] || ''
    const visible = translated.slice(leading.length)
    if (visible) return `${leading}<big${dropCap[1]}>${escapeXml(visible.charAt(0))}</big>${escapeXml(visible.slice(1))}`
  }
  const superscripts=Array.from(inner.matchAll(/<sup\b[^>]*>[\s\S]*?<\/sup>/gi)).map(match=>({
    markup:match[0],
    marker:decodeVisibleEntities(match[0].replace(/<[^>]+>/g,'')).trim(),
    sourceOffset:decodeVisibleEntities(inner.slice(0,match.index).replace(/<[^>]+>/g,'')).length,
  })).filter(item=>/^\d+$/.test(item.marker))
  const sourceVisible=decodeVisibleEntities(inner.replace(/<[^>]+>/g,'')).length||1
  const bodyMarkers=superscripts.filter(item=>item.sourceOffset>0)
  const markerPlaceholders=new Map<string,string>()
  for(const [index,item] of Array.from(bodyMarkers.entries())){
    const candidates=Array.from(translated.matchAll(new RegExp(`(?<!\\d)${item.marker}(?!\\d)`,'g')))
    if(!candidates.length)continue
    const expected=item.sourceOffset/sourceVisible*translated.length
    const candidate=candidates.reduce((best,current)=>Math.abs((current.index||0)-expected)<Math.abs((best.index||0)-expected)?current:best)
    const placeholder=`FOOTNOTEMARKER${index}TOKEN`
    translated=`${translated.slice(0,candidate.index)}${placeholder}${translated.slice((candidate.index||0)+item.marker.length)}`
    markerPlaceholders.set(placeholder,item.markup)
  }
  // A note paragraph already has its raised marker at the start. Reviewed text
  // from an earlier rebuild may also contain one or more plain copies there.
  for(const item of superscripts.filter(item=>item.sourceOffset===0)){
    translated=translated.replace(new RegExp(`^\\s*(?:${item.marker}\\s*)+`),'')
  }
  const tokens = inner.split(/(<[^>]+>)/g)
  let inSup=false
  const protectedSupIndexes=new Set<number>()
  tokens.forEach((token,index)=>{
    if(/^<sup\b/i.test(token))inSup=true
    else if(/^<\/sup/i.test(token))inSup=false
    else if(inSup&&!token.startsWith('<')&&token.trim())protectedSupIndexes.add(index)
  })
  const externalLinks=Array.from(inner.matchAll(/<a\b([^>]*\bhref\s*=\s*(["'])(https?:\/\/|mailto:)[^"']+\2[^>]*)>([\s\S]*?)<\/a>/gi)).map(match=>({
    open:`<a${match[1]}>`,
    href:match[1].match(/\bhref\s*=\s*(["'])([^"']+)\1/i)?.[2]||'',
    label:decodeVisibleEntities(match[4].replace(/<[^>]+>/g,'')).trim(),
  }))
  const textIndexes = tokens.map((token,index) => !token.startsWith('<') && token.trim()&&!protectedSupIndexes.has(index) ? index : -1).filter(index => index >= 0)
  if (!textIndexes.length) return inner
  const weights = textIndexes.map(index => tokens[index].trim().split(/\s+/).length)
  const words = translated.trim().split(/\s+/); let offset = 0; const total = weights.reduce((a,b)=>a+b,0)
  textIndexes.forEach((tokenIndex, i) => {
    const remaining = words.length-offset
    const count = i === textIndexes.length-1 ? remaining : Math.max(1, Math.min(remaining-(textIndexes.length-i-1), Math.round(words.length*weights[i]/total)))
    const leading = tokens[tokenIndex].match(/^\s*/)?.[0] || ''; const trailing = tokens[tokenIndex].match(/\s*$/)?.[0] || ''
    tokens[tokenIndex] = `${leading}${escapeXml(words.slice(offset,offset+count).join(' '))}${trailing}`; offset += count
  })
  let output=tokens.join('')
  for(const [placeholder,markup] of Array.from(markerPlaceholders.entries())){
    output=output.replace(markup,'')
    output=output.replace(placeholder,markup)
  }
  for(const link of externalLinks){
    output=output.replace(/<\/a>(?=[A-Za-zÀ-ÖØ-öø-ÿ0-9„“])/gi,'</a> ')
    const escapedHref=link.href.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
    output=output.replace(new RegExp(`<a\\b([^>]*\\bhref\\s*=\\s*(["'])${escapedHref}\\2[^>]*)>([\\s\\S]*?)<\\/a>`,'i'),'$3')
    const escapedLabel=escapeXml(link.label)
    const parts=output.split(/(<[^>]+>)/g)
    const labelIndex=parts.findIndex(part=>!part.startsWith('<')&&part.includes(escapedLabel))
    if(labelIndex<0)throw new Error(`External link label is absent from translated EPUB text: ${link.label}`)
    parts[labelIndex]=parts[labelIndex].replace(escapedLabel,`${link.open}${escapedLabel}</a>`)
    output=parts.join('')
  }
  return output
    .replace(/<\/(?:a|b|strong|i|em|span)>(?=[A-Za-zÀ-ÖØ-öø-ÿ0-9„“])/gi,match=>`${match} `)
    .replace(/([A-Za-zÀ-ÖØ-öø-ÿ0-9”])(?=<(?:a|b|strong|i|em|big|span)\b)/gi,'$1 ')
}

function editionIdentifier(seed:string,language:string):string{
  const hex=createHash('sha256').update(`${seed}:${language}`).digest('hex').slice(0,32).split('')
  hex[12]='5';hex[16]=((parseInt(hex[16],16)&3)|8).toString(16)
  return `urn:uuid:${hex.slice(0,8).join('')}-${hex.slice(8,12).join('')}-${hex.slice(12,16).join('')}-${hex.slice(16,20).join('')}-${hex.slice(20).join('')}`
}

function epubLanguageTag(language:string):string{
  return localeEpubTag(language)
}

function setEpubDocumentLanguage(xml:string,language:string):string{
  xml=xml.replace(/<html\b([^>]*)>/i,(full:string,attrs:string)=>/\b(?:xml:)?lang\s*=/i.test(attrs)
    ? `<html${attrs.replace(/\b(xml:)?lang\s*=\s*(["'])[^"']*\2/gi,(_m:string,prefix:string|undefined,q:string)=>`${prefix||''}lang=${q}${escapeXml(language)}${q}`)}>`
    : `<html${attrs} lang="${escapeXml(language)}" xml:lang="${escapeXml(language)}">`)
  return xml.replace(/<body\b([^>]*)>/i,(full:string,attrs:string)=>/\blang\s*=/i.test(attrs)
    ? `<body${attrs.replace(/\blang\s*=\s*(["'])[^"']*\1/i,`lang="${escapeXml(language)}"`)}>`
    : `<body${attrs} lang="${escapeXml(language)}">`)
}

function normalizedEpubHeadingLabel(value:string):string{
  return decodeVisibleEntities(value.replace(/<[^>]+>/g,' ')).normalize('NFKC').toLocaleLowerCase().replace(/\s+/g,' ').trim().replace(/^\d+\s*[.)]\s+/,'')
}

export function buildSemanticEpub(source: Buffer, document: SemanticDocumentV2, titleAuthority?: TitleAuthority, language?:string,authorName?:string,editionSeed?:string): Buffer {
  assertTranslated(document)
  if (document.sourceFormat !== 'epub') throw new Error('EPUB output requires an EPUB semantic source')
  const zip: any = new AdmZip(source)
  const epubLanguage=language?epubLanguageTag(language):undefined
  // EPUB is a source-preserving format.  Consolidation is useful when making a
  // clean DOCX, but it must never be used here: publisher files can put a
  // chapter number and its anchored title in adjacent blocks.  Removing or
  // merging either loses fragment targets and produces invalid navigation.
  const retainedIds=new Set(document.nodes.map(node=>node.id))
  const byPath = new Map<string, SemanticNodeV2[]>()
  for (const node of document.nodes) {
    const split = node.sourceLocation.match(/^(.*):block:(\d+)$/)
    if (!split) throw new Error('Invalid semantic EPUB source location')
    const rows = byPath.get(split[1]) || []; rows[Number(split[2])] = node; byPath.set(split[1], rows)
  }
  for (const [entryPath, nodes] of Array.from(byPath.entries())) {
    const entry = zip.getEntry(entryPath); if (!entry) throw new Error(`EPUB source entry missing: ${entryPath}`)
    let index = 0
    const sourceXml=entry.getData().toString('utf8')
    const semanticBlockMatches = Array.from(
      sourceXml.matchAll(/<(h[1-6]|p|li)\b([^>]*)>([\s\S]*?)<\/\1>/gi)
    ) as RegExpMatchArray[]
    const semanticBlocks = semanticBlockMatches
      .filter(match=>Boolean(match[3].replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim()))
    let xml = sourceXml.replace(/<(h[1-6]|p|li)\b([^>]*)>([\s\S]*?)<\/\1>/gi, (_full: string, tag: string, attrs: string, inner: string) => {
      // The canonical parser deliberately omits empty/markup-only blocks. The
      // rebuilder must apply the identical selection rule or its source-location
      // indexes diverge on real EPUBs containing empty layout paragraphs.
      if (!inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()) return _full
      const node = nodes[index++]
      if (!node) throw new Error(`EPUB semantic block count changed: ${entryPath}`)
      const outputTag=node.type==='heading'?`h${Math.max(1,Math.min(6,node.headingLevel||1))}`:tag
      return `<${outputTag}${attrs}>${replaceTextPreservingInline(inner,node.translatedText!)}</${outputTag}>`
    })
    if(epubLanguage)xml=setEpubDocumentLanguage(xml,epubLanguage)
    if (index !== nodes.length) throw new Error(`EPUB semantic block count changed: ${entryPath}`)
    zip.updateFile(entryPath, Buffer.from(xml))
  }
  if(epubLanguage)for(const entry of zip.getEntries().filter((e:any)=>/\.xhtml?$/i.test(e.entryName))){
    zip.updateFile(entry.entryName,Buffer.from(setEpubDocumentLanguage(entry.getData().toString('utf8'),epubLanguage)))
  }
  const headingMap = new Map(document.nodes.filter(n => n.type === 'heading').map(n => [n.sourceText.trim(), n.translatedText!]))
  for (const entry of zip.getEntries().filter((e: any) => /(?:nav|toc|\.ncx$)/i.test(e.entryName))) {
    let xml = entry.getData().toString('utf8')
    for (const [sourceText, translatedText] of Array.from(headingMap.entries())) xml = xml.split(`>${sourceText}<`).join(`>${escapeXml(translatedText)}<`)
    const normalizedHeadings=new Map(document.nodes.map(node=>[normalizedEpubHeadingLabel(node.sourceText),node.translatedText!]))
    for(const node of document.nodes.filter(item=>item.type==='heading'&&retainedIds.has(item.id))){
      normalizedHeadings.set(decodeVisibleEntities(node.sourceText).normalize('NFKC').toLocaleLowerCase().replace(/\s+/g,' ').trim(),node.translatedText!)
    }
    // TOC rows are translated in their own semantic nodes and can otherwise
    // choose a synonym that differs from the canonical chapter heading. Bind
    // every source-equivalent TOC translation back to the actual translated
    // heading so navigation and content cannot drift apart.
    const canonicalHeadings=new Map(document.nodes.filter(node=>node.type==='heading').map(node=>[normalizedEpubHeadingLabel(node.sourceText),node.translatedText!]))
    for(const node of document.nodes){
      const canonical=canonicalHeadings.get(normalizedEpubHeadingLabel(node.sourceText))
      if(canonical&&node.translatedText)normalizedHeadings.set(normalizedEpubHeadingLabel(node.translatedText),canonical)
    }
    const systemLabels:Record<string,Record<string,string>>={
      'pt-br':{cover:'Capa','cover page':'Capa','table of contents':'Sumário'},
      de:{cover:'Umschlag','cover page':'Umschlag','title page':'Titelseite','copyright page':'Impressum','free resources for you':'Kostenlose Ressourcen für Sie',"author's note and disclaimer":'Anmerkung des Autors und Haftungsausschluss','table of contents':'Inhaltsverzeichnis'},
      fr:{cover:'Couverture','cover page':'Couverture','table of contents':'Table des matières'},
      'es-es':{cover:'Portada','cover page':'Portada','table of contents':'Índice'},
    }
    if(language&&systemLabels[language])for(const [sourceLabel,targetLabel] of Object.entries(systemLabels[language]))normalizedHeadings.set(normalizedEpubHeadingLabel(sourceLabel),targetLabel)
    const linkedHeadingForHref=(rawHref:string):string|undefined=>{
      const href=decodeVisibleEntities(rawHref)
      if(!href||/^[a-z][a-z0-9+.-]*:/i.test(href))return undefined
      const [relativePath,fragment]=href.split('#',2)
      const targetPath=path.posix.normalize(path.posix.join(path.posix.dirname(entry.entryName),relativePath||path.posix.basename(entry.entryName)))
      const target=zip.getEntry(targetPath)?.getData().toString('utf8')
      if(!target)return undefined
      let linked:string|undefined
      if(fragment){
        const escapedFragment=fragment.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
        linked=target.match(new RegExp(`<h[1-6]\\b[^>]*\\bid=["']${escapedFragment}["'][^>]*>([\\s\\S]*?)<\\/h[1-6]>`,'i'))?.[1]
        linked ||= target.match(new RegExp(`<h[1-6]\\b[^>]*>([\\s\\S]*?<a\\b[^>]*\\bid=["']${escapedFragment}["'][^>]*>[\\s\\S]*?)<\\/h[1-6]>`,'i'))?.[1]
        // Many publisher EPUBs use styled paragraphs for chapter openings.
        // The anchor is often an empty <a id="chapterN"> at the start of the
        // title paragraph, so only looking for h1–h6 silently replaces every
        // TOC label with an unrelated heading from the file.
        if(!linked){
          const blocks: RegExpMatchArray[]=Array.from(target.matchAll(/<(h[1-6]|p|li)\b([^>]*)>([\s\S]*?)<\/\1>/gi))
          const block=blocks.find(match=>new RegExp(`\\bid=["']${escapedFragment}["']`,'i').test(`${match[2]} ${match[3]}`))
          linked=block?.[3]
        }
      }
      // Split part headings in publisher EPUBs often put the anchor inside a
      // paragraph that gets consolidated into the page's first semantic h1.
      linked ||= target.match(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i)?.[1]
      const linkedText=linked&&decodeVisibleEntities(linked.replace(/<[^>]+>/g,' ')).replace(/\s+/g,' ').trim()
      return linkedText||undefined
    }
    // EPUB 2 NCX keeps the label and destination in sibling elements, so bind
    // each navPoint as a unit before the generic <text> translation below.
    xml=xml.replace(/<navPoint\b[^>]*>[\s\S]*?<\/navPoint>/gi,(block:string)=>{
      const href=block.match(/<content\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i)?.[1]
      const linked=href&&linkedHeadingForHref(href)
      return linked?block.replace(/<text\b([^>]*)>[\s\S]*?<\/text>/i,`<text$1>${escapeXml(linked)}</text>`):block
    })
    xml=xml.replace(/<(a|text)\b([^>]*)>([\s\S]*?)<\/\1>/gi,(full:string,tag:string,attrs:string,inner:string)=>{
      const visible=decodeVisibleEntities(inner.replace(/<[^>]+>/g,' ')).replace(/\s+/g,' ').trim()
      const key=normalizedEpubHeadingLabel(visible)
      let translated=normalizedHeadings.get(key)
      // A TOC label can be translated independently from the heading it links
      // to and therefore choose different (but individually valid) wording.
      // The linked content heading is authoritative for navigation: readers
      // should see the exact same title in both places.
      if(tag.toLowerCase()==='a'){
        const href=decodeVisibleEntities(attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1]||'')
        translated=linkedHeadingForHref(href)||translated
      }
      const ordinal=visible.match(/^(\d+\s*[.)])\s+/)?.[1]
      const alreadyNumbered=Boolean(ordinal&&translated&&new RegExp(`^(?:${ordinal.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}|(?:Kapitel|Chapter|Chapitre|Cap[ií]tulo)\\s+${ordinal.match(/\d+/)?.[0]}\\b)`,'i').test(translated.trim()))
      return translated?`<${tag}${attrs}>${escapeXml(ordinal&&!alreadyNumbered?`${ordinal} ${translated}`:translated)}</${tag}>`:full
    })
    if(titleAuthority?.translatedValue)xml=xml.replace(/<docTitle\b([^>]*)>[\s\S]*?<\/docTitle>/i,`<docTitle$1><text>${escapeXml(titleAuthority.translatedValue)}</text></docTitle>`)
    if(titleAuthority?.translatedValue)xml=xml.replace(/<title\b([^>]*)>[\s\S]*?<\/title>/gi,`<title$1>${escapeXml(titleAuthority.translatedValue)}</title>`)
    if(language&&systemLabels[language])xml=xml.replace(/<h([1-6])\b([^>]*)>\s*(?:Contents|Table of Contents)\s*<\/h\1>/gi,`<h$1$2>${escapeXml(systemLabels[language]['table of contents'])}</h$1>`)
    zip.updateFile(entry.entryName, Buffer.from(xml))
  }
  let packageIdentifier:string|undefined
  if (titleAuthority?.translatedValue || language) for (const entry of zip.getEntries().filter((e: any) => /\.opf$/i.test(e.entryName))) {
    let xml = entry.getData().toString('utf8')
    if(titleAuthority?.translatedValue)xml=xml.replace(/<dc:title(?:\s[^>]*)?>[\s\S]*?<\/dc:title>/i, (match: string) => match.replace(/>[^<]*</, `>${escapeXml(titleAuthority.translatedValue!)}<`))
    if(epubLanguage){
      xml=/<dc:language(?:\s[^>]*)?>/i.test(xml)?xml.replace(/<dc:language(?:\s[^>]*)?>[\s\S]*?<\/dc:language>/gi,`<dc:language>${escapeXml(epubLanguage)}</dc:language>`):xml.replace(/<metadata\b([^>]*)>/i,`<metadata$1><dc:language>${escapeXml(epubLanguage)}</dc:language>`)
      xml=xml.replace(/<meta\b([^>]*property=["']dcterms:language["'][^>]*)>[\s\S]*?<\/meta>/gi,`<meta$1>${escapeXml(epubLanguage)}</meta>`)
      const creator=resolveBookAuthor(document,authorName)
      if(creator)xml=/<dc:creator(?:\s[^>]*)?>/i.test(xml)?xml.replace(/<dc:creator(?:\s[^>]*)?>[\s\S]*?<\/dc:creator>/gi,`<dc:creator>${escapeXml(creator)}</dc:creator>`):xml.replace(/<metadata\b([^>]*)>/i,`<metadata$1><dc:creator>${escapeXml(creator)}</dc:creator>`)
      const identifier=editionIdentifier(editionSeed||document.sourceHash,epubLanguage)
      packageIdentifier=identifier
      xml=/<dc:identifier(?:\s[^>]*)?>/i.test(xml)?xml.replace(/<dc:identifier(?:\s[^>]*)?>[\s\S]*?<\/dc:identifier>/i,(match:string)=>match.replace(/>[^<]*</,`>${identifier}<`)):xml.replace(/<metadata\b([^>]*)>/i,`<metadata$1><dc:identifier id="bookid">${identifier}</dc:identifier>`)
    }
    const copyright=document.nodes.find(node=>/^Copyright\b/i.test(decodeVisibleEntities(node.sourceText)))?.translatedText
    if(copyright){
      xml=xml.replace(/<dc:rights(?:\s[^>]*)?>[\s\S]*?<\/dc:rights>/gi,`<dc:rights>${escapeXml(copyright)}</dc:rights>`)
      xml=xml.replace(/<meta\b([^>]*property=["']dcterms:rights["'][^>]*)>[\s\S]*?<\/meta>/gi,`<meta$1>${escapeXml(copyright)}</meta>`)
    }
    zip.updateFile(entry.entryName, Buffer.from(xml))
  }
  if(epubLanguage)for(const entry of zip.getEntries().filter((e:any)=>/\.ncx$/i.test(e.entryName))){
    let xml=entry.getData().toString('utf8')
    xml=xml.replace(/<ncx\b([^>]*)>/i,(_full:string,attrs:string)=>`<ncx${/\bxml:lang\s*=/i.test(attrs)?attrs.replace(/\bxml:lang\s*=\s*(["'])[^"']*\1/i,`xml:lang="${escapeXml(epubLanguage)}"`):`${attrs} xml:lang="${escapeXml(epubLanguage)}"`}>`)
    if(packageIdentifier)xml=/<meta\b[^>]*name=["']dtb:uid["'][^>]*\/?\s*>/i.test(xml)
      ?xml.replace(/<meta\b[^>]*name=["']dtb:uid["'][^>]*\/?\s*>/i,`<meta name="dtb:uid" content="${packageIdentifier}"/>`)
      :xml
    zip.updateFile(entry.entryName,Buffer.from(xml))
  }
  // Repack instead of serializing the mutated source archive directly. Some
  // Google Docs EPUBs use ZIP data descriptors; adm-zip otherwise preserves
  // that flag without writing a new descriptor and produces unreadable output.
  // Repacking also restores the required first, uncompressed mimetype entry.
  const output: any = new (AdmZip as any)(undefined, { noSort: true })
  const entries = zip.getEntries()
  const mimetype = entries.find((entry: any) => entry.entryName === 'mimetype')
  if (mimetype) {
    output.addFile('mimetype', mimetype.getData())
    output.getEntry('mimetype').header.method = 0
  }
  for (const entry of entries) {
    if (entry.entryName === 'mimetype') continue
    output.addFile(entry.entryName, entry.getData())
  }
  return output.toBuffer()
}

export function buildSemanticEpubFromDocument(document: SemanticDocumentV2, title: string,language='en',authorName='Unknown',editionSeed=document.sourceHash,emphasis?:Map<string,EmphasisRun[]>): Buffer {
  assertTranslated(document)
  const zip: any = new (AdmZip as any)(undefined, { noSort: true })
  zip.addFile('mimetype', Buffer.from('application/epub+zip'))
  zip.getEntry('mimetype').header.method = 0
  zip.addFile('META-INF/container.xml', Buffer.from('<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'))
  const chapters: Array<{ id: string; title: string; nodes: SemanticNodeV2[] }> = []
  for (const node of document.nodes) {
    if (node.type === 'heading' && node.headingLevel === 1 || !chapters.length) chapters.push({ id: `c${chapters.length + 1}`, title: node.type === 'heading' ? node.translatedText! : title, nodes: [] })
    chapters[chapters.length - 1].nodes.push(node)
  }
  for (const chapter of chapters) {
    const body = chapter.nodes.map(n => {
      const sourceRuns=emphasis?.get(n.sourceLocation)
      const distributed=sourceRuns&&distributeEmphasis(sourceRuns,n.translatedText!)
      const text=distributed?distributed.map(run=>{
        let markup=escapeXml(run.text)
        if(run.italic)markup=`<em>${markup}</em>`
        if(run.bold)markup=`<strong>${markup}</strong>`
        return markup
      }).join(''):escapeXml(n.translatedText!)
      return n.type === 'heading' ? `<h${Math.min(6,n.headingLevel||1)}>${text}</h${Math.min(6,n.headingLevel||1)}>` : `<p>${text}</p>`
    }).join('')
    zip.addFile(`OPS/${chapter.id}.xhtml`, Buffer.from(`<html xmlns="http://www.w3.org/1999/xhtml" lang="${escapeXml(language)}" xml:lang="${escapeXml(language)}"><head><title>${escapeXml(chapter.title)}</title></head><body lang="${escapeXml(language)}">${body}</body></html>`))
  }
  const nav = `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${escapeXml(language)}" xml:lang="${escapeXml(language)}"><head><title>Contents</title></head><body lang="${escapeXml(language)}"><nav epub:type="toc" id="toc"><ol>${chapters.map(c=>`<li><a href="${c.id}.xhtml">${escapeXml(c.title)}</a></li>`).join('')}</ol></nav></body></html>`
  zip.addFile('OPS/nav.xhtml', Buffer.from(nav))
  const manifest = `${chapters.map(c=>`<item id="${c.id}" href="${c.id}.xhtml" media-type="application/xhtml+xml"/>`).join('')}<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`
  const spine = chapters.map(c=>`<itemref idref="${c.id}"/>`).join('')
  const modified = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  zip.addFile('OPS/book.opf', Buffer.from(`<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="bookid">${editionIdentifier(editionSeed,language)}</dc:identifier><dc:title>${escapeXml(title)}</dc:title><dc:creator>${escapeXml(authorName)}</dc:creator><dc:language>${escapeXml(language)}</dc:language><meta property="dcterms:modified">${modified}</meta></metadata><manifest>${manifest}</manifest><spine>${spine}</spine></package>`))
  return zip.toBuffer()
}
