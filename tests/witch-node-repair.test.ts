import test from 'node:test'
import assert from 'node:assert/strict'
import { assertPunctuationOnlyRepair, repairKinds } from '../lib/witch-node-repair'

test('punctuation-only repair rejects altered words',()=>{
  assert.doesNotThrow(()=>assertPunctuationOnlyRepair('«Hola», dijo ella.','—Hola —dijo ella—.'))
  assert.throws(()=>assertPunctuationOnlyRepair('«Hola», dijo ella.','—Buenos días —dijo ella—.'),/letters or words/)
})

test('node repair detection is source-gated and never treats adjacent French dialogue as nested',()=>{
  assert.deepEqual(repairKinds('"You know my situation." Fiona bit her lip. "James had a good idea."','« Tu connais ma situation. » Fiona se mordit la lèvre. « James a eu une bonne idée. »','fr',false),[])
  assert.deepEqual(repairKinds('He said, ‘Come here,’ and she did.','« Il a dit : »Viens ici.« »','fr',false),['quotes'])
  assert.deepEqual(repairKinds('He said, ‘Come here,’ and she did.','« Tu connais ma situation. » Fiona se mordit la lèvre. « James a eu une bonne idée. »','fr',false),[])
  assert.deepEqual(repairKinds('"Hello," she said.','«Hola», dijo ella.','es-es',false),['dialogue'])
  assert.deepEqual(repairKinds('He left. "Come back," she shouted.','Se fue. «Vuelve», gritó.','es-es',false),[])
})
