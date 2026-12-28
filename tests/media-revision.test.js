import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, webcrypto} from 'node:crypto';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {createPreparedSource} from '../playback.js';

const source=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');
const app=source('app.js'),scope='https://example.test/afterlight/';
const revised='replacement bytes',revision=createHash('sha256').update(revised).digest('hex').slice(0,16);
const old={id:'story-01',src:'audio/story.mp3',transcript:'text/story.json'};
const chapter={...old,audioRevision:revision};
const currentKey=old.id+'@'+revision;
const audioURL=scope+old.src+'?v='+revision,readerURL=scope+old.transcript+'?v='+revision;
function harness(){
 const files=new Map([[old.id,new Blob(['legacy bytes'])],['other',new Blob(['unrelated'])]]);
 const requests=[];
 const context={
  URL,crypto:webcrypto,location:{href:scope},downloaded:new Set(files.keys()),
  getAudio:async key=>files.get(key),
  fetch:async url=>{requests.push(url);return new Response(revised);},
  putAudio:async (key,blob,obsolete)=>{files.set(key,blob);for(const k of obsolete)files.delete(k);}
 };
 const part=(first,end)=>app.slice(app.indexOf(first),app.indexOf(end,app.indexOf(first)));
 vm.runInNewContext(part('function mediaKey(', 'function prepareNextSource(')+
   part('function previousDownloads(', 'async function downloadChapter('),context);
 return {context,requests,files};
}

test('a revised stream skips the previous offline copy and only an explicit update replaces it',async()=>{
 const {context:c,requests,files}=harness();
 assert.equal(await c.fullSource(chapter),audioURL);
 assert.equal(c.mediaURL(chapter,chapter.transcript),readerURL);
 assert.equal(c.mediaURL({...chapter,src:'audio/story.mp3?test=1'}),scope+old.src+'?test=1&v='+revision);
 assert.equal(c.mediaKey(old),old.id);
 assert.equal(c.mediaURL(old),scope+old.src);
 assert.equal(c.mediaKey(chapter),currentKey);
 assert.deepEqual(requests,[]);
 assert.ok(!c.downloaded.has(currentKey));
 assert.equal(await files.get(old.id).text(),'legacy bytes');
 const imported=await c.fullSource({id:'other',src:'local:other'});
 assert.match(imported,/^blob:/);
 URL.revokeObjectURL(imported);
 await c.saveDownload(chapter);
 assert.deepEqual(requests,[audioURL]);
 assert.deepEqual([...files.keys()],['other',currentKey]);
 assert.deepEqual([...c.downloaded],['other',currentKey]);
 assert.equal(await files.get(currentKey).text(),revised);
 const offline=await c.fullSource(chapter);
 assert.match(offline,/^blob:/);
 URL.revokeObjectURL(offline);
 assert.equal(await c.fullSource({...chapter,audioRevision:'0123456789abcdef'}),scope+old.src+'?v=0123456789abcdef');
});

test('mismatched bytes and failed storage leave the previous copy intact and never advertise it as current',async()=>{
 const {context:c,files}=harness();
 const fetch=c.fetch;
 c.fetch=async()=>new Response('stale content');
 await assert.rejects(c.saveDownload(chapter),/updated audio/);
 c.fetch=fetch;
 c.putAudio=async()=>{throw Error('Quota exceeded');};
 await assert.rejects(c.saveDownload(chapter),/Quota/);
 assert.equal(await files.get(old.id).text(),'legacy bytes');
 assert.equal(await c.fullSource(chapter),audioURL);
 assert.ok(!c.downloaded.has(currentKey));
});

test('next-chapter preparation never transfers an older recording for the same ID and path',async()=>{
 const released=[];
 const prep=createPreparedSource(async c=>c.audioRevision?audioURL:'blob:stale',{release:s=>released.push(s)});
 await prep.prepare(old);
 assert.equal(prep.take(chapter),null);
 await prep.prepare(chapter);
 assert.deepEqual(released,['blob:stale']);
 assert.equal(prep.take(chapter),audioURL);
});

test('a revised background transition uses the versioned source synchronously and clears previous timings',async()=>{
 const {context:c}=harness(),starts=[];
 Object.assign(c,{
  books:[{id:'book',chapters:[chapter]}],book:null,chapter:old,
  readerData:{chapterId:old.id},readerChapterId:old.id,readerOwnsPosition:true,
  state:{positions:{}},nextSource:createPreparedSource(c.fullSource),selectionToken:0,
  sourceToken:0,sourceLoad:null,audio:{pause(){},paused:true},checkpoint(){},save(){},
  resumePosition:()=>0,prepareNextSource(){},renderPlayer(){},showView(){},$:()=>({}),
  setSource:async (src,p,play,{nativeStart})=>starts.push([src,p,play,nativeStart]),
  getAudio:()=>new Promise(()=>{})
 });
 vm.runInNewContext(app.slice(app.indexOf('async function choose('),app.indexOf('async function playAudio(')),c);
 const switching=c.choose('book',chapter.id,true,true,{continuation:true});
 assert.deepEqual(starts,[[audioURL,0,true,true]]);
 await switching;
 assert.equal(c.readerData,null);
 assert.equal(c.readerChapterId,null);
});

test('replacement and obsolete key deletion share one IndexedDB write transaction',async()=>{
 const transactions=[];
 const connection={transaction(storeName,mode){
  const operations=[];
  transactions.push({storeName,mode,operations});
  const tx={objectStore:()=>({
   put:(blob,id)=>{operations.push(['put',id]);return {};},
   delete:id=>operations.push(['delete',id])
  })};
  queueMicrotask(()=>tx.oncomplete());
  return tx;
 }};
 const context={indexedDB:{open(){
  const req={result:connection};
  queueMicrotask(()=>req.onsuccess());
  return req;
 }}};
 vm.runInNewContext(source('storage.js').replaceAll('export const ','var '),context);
 await context.putAudio(currentKey,new Blob([revised]),[old.id,currentKey]);
 await context.putAudio('import',new Blob(['local bytes']));
 assert.deepEqual(transactions,[
  {storeName:'audio',mode:'readwrite',operations:[['put',currentKey],['delete',old.id]]},
  {storeName:'audio',mode:'readwrite',operations:[['put','import']]}
 ]);
});

test('worker seeds revised reader timings offline without precaching MP3s or allowing cross-revision fallback',async()=>{
 const handlers={},stored=new Map(),network=[];
 const cache={
  async addAll(requests){
   for(const r of requests){
    assert.ok(!r.url.includes('.mp3'));
    if(r.url===scope+'catalog.json')stored.set(r.url,Response.json({books:[{chapters:[chapter]}]}));
    if(r.url===scope+old.transcript)stored.set(r.url,new Response('revised timing'));
   }
  },
  async match(url){return stored.get(url.href||url.url)?.clone();},
  async put(url,text){stored.set(url.href||url.url,text);}
 };
 const script=source('sw.js').replace('const TEXT_ASSETS=[];', 'const TEXT_ASSETS=["text/story.json"];');
 vm.runInNewContext(script,{
  self:{registration:{scope},location:{origin:new URL(scope).origin},addEventListener:(name,fn)=>handlers[name]=fn},
  caches:{open:async()=>cache},URL,Request,fetch:async r=>{network.push(r.url);throw Error('offline');}
 });
 let work;
 handlers.install({waitUntil:p=>work=p});
 await work;
 stored.set(scope+old.transcript,new Response('other timing'));
 const get=url=>{let response;handlers.fetch({request:new Request(url),respondWith:p=>response=p});return response;};
 assert.equal(get(audioURL),undefined);
 assert.equal(await (await get(readerURL)).text(),'revised timing');
 assert.deepEqual(network,[]);
 await assert.rejects(get(scope+old.transcript+'?v=future'),/offline/);
});
