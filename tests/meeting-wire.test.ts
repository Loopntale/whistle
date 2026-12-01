import test from "node:test";
import assert from "node:assert/strict";
import { createMeetingCodec } from "../lib/meeting-wire.ts";
import type { Tile } from "../lib/terrain.ts";

test("terrain runs preserve old and new elevations and flags, and clients negotiate before packing uploads",()=>{
  const empty:Tile = {height:0,surface:"plain",void:true};
  const make=(size:number)=>({size,terrain:{tiles:Array.from({length:size*size},()=>({...empty}))}});
  const world=make(38), ownWorld=make(12);
  ownWorld.terrain.tiles.splice(3,5,
    {height:-5,surface:"rough",hole:false},{height:-1,surface:"plain"},{height:-1,surface:"plain",hole:false},
    {height:5,surface:"slick"},{height:6,surface:"soft",void:false});
  const state={type:"state",view:{world,ownWorld}}, upload={type:"import",world:ownWorld};
  const server=createMeetingCodec(true), client=createMeetingCodec(), legacy=createMeetingCodec();
  assert.deepEqual(JSON.parse(client.encode(upload)[0]),upload);
  assert.deepEqual(client.decode(legacy.encode(state)[0]),state);
  assert.deepEqual(JSON.parse(client.encode(upload)[0]),upload);
  const packed=server.encode(state)[0];
  assert.ok(packed.length < JSON.stringify(state).length/15);
  const decoded=client.decode<typeof state>(packed)!;
  assert.deepEqual(decoded,state);
  decoded.view.world.terrain.tiles[1].height=-5;
  assert.equal(decoded.view.world.terrain.tiles[2].height,0);
  const outgoing=client.encode(upload)[0];
  assert.ok(outgoing.length < JSON.stringify(upload).length/4);
  assert.deepEqual(server.decode(outgoing),upload);
  const custom=make(12);
  Object.assign(custom.terrain.tiles[1],{custom:"kept"});
  const extended={type:"publish",world:custom};
  assert.deepEqual(JSON.parse(client.encode(extended)[0]),extended);
});

test("terrain repeats must fit the advertised board and repeat only an ordinary tile",()=>{
  const codec=createMeetingCodec(), tile={height:0,surface:"plain"};
  const read=(tiles:unknown[],size=12)=>codec.decode(JSON.stringify({type:"publish",world:{size,terrain:{tiles}}}));
  for(const invalid of [[143],[tile,0],[tile,-1],[tile,1.5],[tile,142],[tile,144],[tile,1e6],[{...tile,extra:{}},143]])
    assert.throws(()=>read(invalid),/지형/);
  assert.throws(()=>read([tile,999999],1000),/지형/);
  assert.doesNotThrow(()=>read([tile,143]));
});

test("media is sent once and reused across a library, a shared world, and later terrain changes",()=>{
  const sender=createMeetingCodec(),receiver=createMeetingCodec();
  const image="data:image/png;base64,"+"a".repeat(400_000);
  const sound="data:audio/mpeg;base64,"+"b".repeat(1_280_000);
  const asset={id:"a",image},recording={data:sound};
  const message={type:"state",world:{assets:[asset]},ownWorld:{assets:[asset]},sound:recording,text:"whistle-media:1"};
  const first=sender.encode(message);
  assert.equal(first.length,3);
  assert.ok(first.at(-1)!.length<400);
  assert.equal(receiver.decode(first[0]),null);assert.equal(receiver.decode(first[1]),null);
  assert.deepEqual(receiver.decode(first[2]),message);
  const next=sender.encode({...message,revision:2});
  assert.equal(next.length,1);assert.ok(next[0].length<400);
  assert.deepEqual(receiver.decode(next[0]),{...message,revision:2});
  assert.equal(createMeetingCodec().encode(message).length,3);
});

test("missing media, conflicting identifiers, and malformed cache frames are rejected",()=>{
  const codec=createMeetingCodec();
  assert.throws(()=>codec.decode('{"image":"whistle-media:9"}'),/받지 못/);
  assert.throws(()=>codec.decode('{"type":"media","id":"bad","data":"data:image/png;base64,AA=="}'));
  const frame={type:"media",id:"whistle-media:1",data:"data:image/png;base64,AA=="};
  assert.equal(codec.decode(JSON.stringify(frame)),null);
  assert.equal(codec.decode(JSON.stringify(frame)),null);
  assert.throws(()=>codec.decode(JSON.stringify({...frame,data:"data:image/png;base64,BB=="})),/일치/);
});

test("snapshot replacement releases old media while presence messages keep live references",()=>{
  const sender=createMeetingCodec(),receiver=createMeetingCodec();
  const retained="data:image/png;base64,retained";
  for(let i=0;i<120;i++) {
    const message={type:"publish",world:{assets:[{image:retained},{sound:{data:`data:audio/mpeg;base64,${i}`+"a".repeat(1_280_000)}}]}};
    const frames=sender.encode(message);
    if(i)assert.equal(JSON.parse(frames[0]).type,"media-drop");
    let decoded;
    for(const frame of frames)decoded=receiver.decode(frame)??decoded;
    assert.deepEqual(decoded,message);
    assert.equal(sender.encode({type:"position",player:{x:1,z:1}}).length,1);
    assert.equal(sender.encode(message).length,1);
  }
  assert.throws(()=>receiver.decode('{"image":"whistle-media:2"}'),/받지 못/);
  assert.throws(()=>receiver.decode('{"type":"media-drop","ids":[1]}'));
});
