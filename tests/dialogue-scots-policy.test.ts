import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeDialogueTypography } from '../lib/dialogue-normalizer'
import { forbiddenScotsLeak, scotsGaelicEditorialGuidance, validateScotsGaelicRepair } from '../lib/scots-gaelic'

test('French reversed nested quotes and attribution comma are repaired without losing no-break spaces',()=>{
  assert.equal(normalizeDialogueTypography('«\u00a0Il a dit : »Bon sang, Annaliese. «\u00a0»','fr'),'«\u00a0Il a dit : “Bon sang, Annaliese.”\u00a0»')
  assert.equal(normalizeDialogueTypography('«\u00a0Je suis marié,\u00a0» dit-il.','fr'),'«\u00a0Je suis marié\u00a0», dit-il.')
})

test('Spanish and Brazilian Portuguese quoted direct speech becomes raya dialogue',()=>{
  assert.equal(normalizeDialogueTypography('«Hola», dijo ella.','es-es'),'—Hola —dijo ella—.')
  assert.equal(normalizeDialogueTypography('“Não”, disse ele.','pt-br'),'—Não —disse ele—.')
})

test('Scots contract preserves approved terms and rejects contractions outside protected phrases',()=>{
  assert.match(scotsGaelicEditorialGuidance('Aye, lassie, Tìr nan Òg.'),/Keep these Scots words/)
  validateScotsGaelicRepair('Aye, lassie. I dinnae ken.','Aye, lassie. I dinnae ken.')
  assert.equal(forbiddenScotsLeak('I dinnae ken, but ye ken.'),undefined)
  assert.equal(forbiddenScotsLeak('Dinnae draw attention to yourself.'),'dinnae')
  assert.throws(()=>validateScotsGaelicRepair('The bairn ran.','The child ran.'),/Required Scots term missing/)
})
