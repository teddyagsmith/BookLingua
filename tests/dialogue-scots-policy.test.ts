import test from 'node:test'
import assert from 'node:assert/strict'
import { forbiddenScotsLeak, scotsGaelicEditorialGuidance, validateScotsGaelicRepair } from '../lib/scots-gaelic'

test('dialogue normalisation is not part of the production semantic pipeline',()=>{
  const pipeline=String(require('node:fs').readFileSync(require('node:path').join(process.cwd(),'lib/semantic-pipeline.ts'),'utf8'))
  assert.doesNotMatch(pipeline,/normalizeDialogueTypography/)
})

test('Scots contract is explicit-order opt-in and rejects contractions outside protected phrases',()=>{
  assert.equal(scotsGaelicEditorialGuidance('ordinary-order'), '')
  assert.match(scotsGaelicEditorialGuidance('56537e46-54e8-4770-a37b-0960e82455ba'),/Keep these Scots words/)
  validateScotsGaelicRepair('Aye, lassie. I dinnae ken.','Aye, lassie. I dinnae ken.')
  assert.equal(forbiddenScotsLeak('I dinnae ken, but ye ken.'),undefined)
  assert.equal(forbiddenScotsLeak('Dinnae draw attention to yourself.'),'dinnae')
  assert.throws(()=>validateScotsGaelicRepair('The bairn ran.','The child ran.'),/Required Scots term missing/)
})
