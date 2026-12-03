import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeDialogueTypography } from '../lib/dialogue-normalizer'
import { forbiddenScotsLeak, scotsGaelicEditorialGuidance, validateScotsGaelicRepair } from '../lib/scots-gaelic'

test('French reversed nested quotes and attribution comma are repaired without losing no-break spaces',()=>{
  assert.equal(normalizeDialogueTypography('«\u00a0Il a dit : »Bon sang, Annaliese. «\u00a0»','fr'),'«\u00a0Il a dit : “Bon sang, Annaliese.”\u00a0»')
  assert.equal(normalizeDialogueTypography('«\u00a0Je suis marié,\u00a0» dit-il.','fr'),'«\u00a0Je suis marié\u00a0», dit-il.')
})

test('normal adjacent dialogue and German reversed-style quotation are untouched',()=>{
  assert.equal(normalizeDialogueTypography('«\u00a0Je suis marié\u00a0», dit-il, «\u00a0et toi\u00a0?\u00a0»','fr'),'«\u00a0Je suis marié\u00a0», dit-il, «\u00a0et toi\u00a0?\u00a0»')
  assert.equal(normalizeDialogueTypography('«Estoy casado», dijo. «¿Y tú?»','es-es'),'—Estoy casado —dijo—. «¿Y tú?»')
  assert.equal(normalizeDialogueTypography('“Estou casado”, disse. “E você?”','pt-br'),'—Estou casado —disse—. “E você?”')
  assert.equal(normalizeDialogueTypography('»Komm her«, und ging. »Jetzt!«','de'),'»Komm her«, und ging. »Jetzt!«')
})

test('Spanish and Brazilian Portuguese quoted direct speech becomes raya dialogue',()=>{
  assert.equal(normalizeDialogueTypography('«Hola», dijo ella.','es-es'),'—Hola —dijo ella—.')
  assert.equal(normalizeDialogueTypography('“Não”, disse ele.','pt-br'),'—Não —disse ele—.')
  assert.equal(normalizeDialogueTypography('Se fue. «Vuelve», gritó.','es-es'),'Se fue. «Vuelve», gritó.')
  assert.equal(normalizeDialogueTypography('Ele saiu. “Volte”, gritou.','pt-br'),'Ele saiu. “Volte”, gritou.')
})

test('Scots contract is explicit-order opt-in and rejects contractions outside protected phrases',()=>{
  assert.equal(scotsGaelicEditorialGuidance('ordinary-order'), '')
  assert.match(scotsGaelicEditorialGuidance('56537e46-54e8-4770-a37b-0960e82455ba'),/Keep these Scots words/)
  validateScotsGaelicRepair('Aye, lassie. I dinnae ken.','Aye, lassie. I dinnae ken.')
  assert.equal(forbiddenScotsLeak('I dinnae ken, but ye ken.'),undefined)
  assert.equal(forbiddenScotsLeak('Dinnae draw attention to yourself.'),'dinnae')
  assert.throws(()=>validateScotsGaelicRepair('The bairn ran.','The child ran.'),/Required Scots term missing/)
})
