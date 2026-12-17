import test from 'node:test';import assert from 'node:assert/strict';
import {createTempDbPath} from '../fixtures/temp-dir.js';import {createRoomStore} from '../../src/room/store.js';import {createRoomService} from '../../src/room/service.js';
const user=(id='user.local')=>({sessionId:'s',requestSource:'user',actor:{kind:'user',userId:id},allowedLogicalAgentIds:[],issuedAt:new Date().toISOString()});
function fixture(){const dbPath=createTempDbPath();const store=createRoomStore({dbPath});store.migrate();return {store,service:createRoomService({store})};}
const input={title:'协作',description:'目标',memberAgentIds:['xiaok-worker'],clientRequestKey:'create-123'};
test('reuses one durable room for a retried creation key after service restart',()=>{const f=fixture();const first=f.service.createRoom(input,user());assert.equal(first.ok,true);const second=createRoomService({store:f.store}).createRoom(input,user());assert.equal(second.room.roomId,first.room.roomId);assert.equal(second.reused,true);assert.equal(f.store.listRoomRows().length,1);});
test('keeps key namespace separate for each authenticated owner',()=>{const f=fixture();assert.notEqual(f.service.createRoom(input,user()).room.roomId,f.service.createRoom(input,user('other')).room.roomId);});
test('rejects changed definitions on the same key',()=>{const f=fixture();f.service.createRoom(input,user());assert.equal(f.service.createRoom({...input,title:'different'},user()).code,'room_create_request_conflict');assert.equal(f.store.listRoomRows().length,1);});
test('agent cannot use a known creation key to obtain a user room',()=>{const f=fixture();f.service.createRoom(input,user());const result=f.service.createRoom(input,{sessionId:'a',requestSource:'agent',actor:{kind:'agent',logicalAgentId:'a'},hostParticipantId:'xiaok-desktop',allowedLogicalAgentIds:['a'],issuedAt:new Date().toISOString()});assert.equal(result.code,'room_actor_forbidden');});

test('only keyed one-to-one creation can write the opening agent message, once', () => {
  const f = fixture();
  const intro = {text:'你好，我是学习督导。你在学什么？', suggestions:['制定学习计划']};
  const creation = {...input, botIntroduction:intro};
  for (const change of [{memberAgentIds:[]}, {memberAgentIds:['a','b']}, {clientRequestKey:undefined}]) {
    assert.equal(f.service.createRoom({...creation,...change},user()).code,'room_actor_forbidden');
  }
  assert.equal(f.service.createRoom({...creation,botIntroduction:{...intro,actor:'other'}},user()).code,'room_input_invalid');
  const {room} = f.service.createRoom(creation,user());
  const restarted = createRoomService({store:f.store});
  assert.equal(restarted.createRoom(creation,user()).reused,true);
  assert.equal(restarted.createRoom({...creation,botIntroduction:{...intro,text:'不同的问题'}},user()).code,'room_create_request_conflict');
  const [first] = f.store.listMessages(room.roomId);
  assert.equal(first.roomSequence,1);
  assert.deepEqual(first.sender,{kind:'agent',logicalAgentId:input.memberAgentIds[0]});
  assert.equal(first.text,intro.text);
  assert.deepEqual(first.sourceRef,{kind:'bot_introduction',suggestions:intro.suggestions});
  assert.equal(first.responsePolicy,'none');
  assert.equal(restarted.sendRoomMessage({roomId:room.roomId,text:'冒用',idempotencyKey:'copy',sourceRef:first.sourceRef},user()).code,'room_actor_forbidden');
  assert.equal(f.store.listMessages(room.roomId).length,1);
});

test('a failed opening message rolls back the entire room', () => {
  const f = fixture();
  const failing = createRoomService({store:{...f.store,insertMessage(){throw Error('write failed');}}});
  assert.throws(()=>failing.createRoom({...input,botIntroduction:{text:'你好',suggestions:[]}},user()),/write failed/);
  assert.equal(f.store.listRoomRows().length,0);
});
