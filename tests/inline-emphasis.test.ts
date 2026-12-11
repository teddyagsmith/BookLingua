import test from 'node:test'
import assert from 'node:assert/strict'
import { blockEmphasisRuns, distributeEmphasis, parseInlineStyles } from '../lib/inline-emphasis'

const STYLES = parseInlineStyles('.Italic{font-style:italic}.CharOverride-22{font-weight:bold}.CharOverride-14{vertical-align:super}.Body{font-size:1em}')

test('inline character styles are read from the book stylesheet', () => {
  assert.deepEqual(STYLES.get('italic'), { italic: true, bold: undefined, superscript: undefined })
  assert.deepEqual(STYLES.get('charoverride-22'), { italic: undefined, bold: true, superscript: undefined })
  assert.deepEqual(STYLES.get('charoverride-14'), { italic: undefined, bold: undefined, superscript: true })
  assert.equal(STYLES.get('body'), undefined)
})

test('styled spans and emphasis tags both produce runs', () => {
  // The shape this book actually uses: emphasis by class, no <em> anywhere.
  const runs = blockEmphasisRuns('Try <span class="Italic _idGenCharOverride-1">Cold exposure:</span> daily<span class="CharOverride-14">1</span>.', STYLES)
  assert.deepEqual(runs.map(r => [r.text, !!r.italic, !!r.superscript]), [
    ['Try ', false, false],
    ['Cold exposure:', true, false],
    [' daily', false, false],
    ['1', false, true],
    ['.', false, false],
  ])
  assert.equal(blockEmphasisRuns('An <em>emphasised</em> word.', STYLES)[1].italic, true)
  assert.equal(blockEmphasisRuns('A <strong>strong</strong> word.', STYLES)[1].bold, true)
})

test('emphasis is mapped onto the translated words and merged where formatting matches', () => {
  const runs = blockEmphasisRuns('The <span class="Italic">quick brown</span> fox runs', STYLES)
  const mapped = distributeEmphasis(runs, 'Le renard brun rapide court vite')!
  assert.equal(mapped.map(r => r.text).join(''), 'Le renard brun rapide court vite')
  assert.ok(mapped.some(r => r.italic), 'some run carries the emphasis')
  assert.equal(mapped.filter(r => r.italic).length, 1, 'adjacent italic runs are merged')
})

test('an italic phrase in mid-sentence retains spaces on both sides',()=>{
  const runs=blockEmphasisRuns('The <em>very important</em> sentence.',STYLES)
  const mapped=distributeEmphasis(runs,'Der sehr wichtige Satz.')!
  assert.equal(mapped.map(run=>run.text).join(''),'Der sehr wichtige Satz.')
  const italic=mapped.findIndex(run=>run.italic)
  assert.ok(italic>0&&italic<mapped.length-1)
  assert.match(`${mapped[italic-1].text}${mapped[italic].text}${mapped[italic+1].text}`,/Der sehr wichtige Satz\./)
})

test('adjacent source runs do not move a thought italic boundary into the preceding translated word',()=>{
  // Word split the ordinary source sentence across two runs before the italic
  // thought. Allocation must be by the contiguous normal/italic spans, not
  // the editor's run breaks.
  const runs=[
    {text:'It rumbled in her ',italic:false},
    {text:'ears. ',italic:false},
    {text:'This cannot be happening.',italic:true},
  ]
  const mapped=distributeEmphasis(runs,'Retumbaba en sus oídos. Esto no puede estar pasando.')!
  assert.equal(mapped.map(run=>run.text).join(''),'Retumbaba en sus oídos. Esto no puede estar pasando.')
  assert.deepEqual(mapped.filter(run=>run.italic).map(run=>run.text),['Esto no puede estar pasando.'])
  assert.ok(!mapped.find(run=>run.text.includes('oídos'))?.italic)
})

test('superscript footnote markers stay attached and do not consume nearby words', () => {
  const runs = blockEmphasisRuns('Genes load the gun<span class="CharOverride-14">1</span>. Lifestyle pulls it.', STYLES)
  const mapped = distributeEmphasis(runs, 'Gene laden die Waffe¹. Der Lebensstil drückt ab.')!
  assert.equal(mapped.map(run => run.text).join(''), 'Gene laden die Waffe¹. Der Lebensstil drückt ab.')
  assert.deepEqual(mapped.filter(run => run.superscript).map(run => run.text), ['¹'])
})

test('blocks without emphasis stay on the plain path', () => {
  assert.equal(distributeEmphasis(blockEmphasisRuns('Just ordinary text here.', STYLES), 'Solo texto corriente.'), undefined)
})

test('every translated word survives the mapping', () => {
  const runs = blockEmphasisRuns('a <span class="Italic">b</span> c <span class="CharOverride-22">d</span> e', STYLES)
  for (const translated of ['uno dos tres', 'uno dos tres cuatro cinco seis siete ocho', 'palabra']) {
    const mapped = distributeEmphasis(runs, translated)!
    assert.equal(mapped.map(r => r.text).join(' ').split(/\s+/).length, translated.split(/\s+/).length)
  }
})
