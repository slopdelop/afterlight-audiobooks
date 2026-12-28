import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {STATE_KEY,initialState,restoreState,validCatalog} from '../core.js';
import {revisedPosition,updateRecordingTimes,persistProgress,restoreProgress} from '../progress.js';

const file=p=>readFileSync(new URL('../'+p,import.meta.url));
const books=validCatalog(JSON.parse(file('catalog.json')));
const book=books.find(b=>b.id==='hollow-throne-stories');
const chapter=book.chapters.find(c=>c.id==='hollow-throne-stories-01');
const {id,timingMap,audioRevision,duration}=chapter;
const originalDuration=1691.1419375;
const map=t=>revisedPosition(t,timingMap);
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-7,`${a} differs from ${b}`);
const disk=()=>{
 const data=new Map();
 return {getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)};
};

test('the revised chapter preserves the 138 original character turns and retimes 190 Julian clips',()=>{
 assert.equal(audioRevision,createHash('sha256').update(file(chapter.src)).digest('hex').slice(0,16));
 const {anchors,sampleRate}=timingMap;
 assert.equal(sampleRate,48000);
 assert.equal(anchors.length,658);
 assert.deepEqual(anchors[0],[0,0]);
 assert.deepEqual(anchors.at(-1),[originalDuration*sampleRate,Math.round(duration*sampleRate)]);
 let actors=0,narration=0;
 for(let i=1;i<anchors.length;i++){
  const [a,b]=anchors[i-1],[x,y]=anchors[i];
  assert.ok(x>a&&y>=b);
  close(map(x/sampleRate),y/sampleRate);
  close(map((a+x)/(2*sampleRate)),(b+y)/(2*sampleRate));
  if(i%2===0){
   if(y-b===x-a)actors++;
   else{assert.equal(y-b,Math.round((x-a)/1.05));narration++;}
  }
 }
 assert.equal(actors,138);
 assert.equal(narration,190);
 const reader=JSON.parse(file(chapter.transcript));
 const starts=new Set(anchors.filter((_,i)=>i%2===1).map(a=>a[1]));
 for(const p of reader.paragraphs)assert.ok(starts.has(Math.round(p.start*sampleRate)));
 assert.equal(map(-4),0);
 assert.equal(map(originalDuration+9),duration);
});

test('a backup, bookmarks, journal and reader keep the same line when the audio gets shorter',()=>{
 const storage=disk();
 const state=initialState();
 state.positions[id]={position:742,updatedAt:735,completed:false,finishedAt:456};
 state.positions.other={position:592,updatedAt:100,completed:false,finishedAt:null};
 state.last={bookId:book.id,chapterId:id,updatedAt:735};
 state.reading[id]={position:810,paragraphId:'p0123',updatedAt:723};
 state.bookmarks=[{id:'first',chapterId:id,bookId:book.id,position:300,label:'A line'},
    {id:'other',chapterId:'other',bookId:'other-book',position:300,label:'Another line'}];
 const backup=JSON.stringify(state);
 persistProgress(storage,state);
 const converted=restoreProgress(storage);
 assert.equal(updateRecordingTimes(converted,books),true);
 assert.equal(updateRecordingTimes(converted,books),false);
 assert.deepEqual(converted.last,state.last);
 assert.deepEqual(converted.positions.other,state.positions.other);
 assert.deepEqual(converted.bookmarks[1],state.bookmarks[1]);
 assert.deepEqual(converted.positions[id],{...state.positions[id],position:map(742),audioRevision});
 assert.deepEqual(converted.reading[id],{...state.reading[id],position:map(810),audioRevision});
 assert.deepEqual(converted.bookmarks[0],{...state.bookmarks[0],position:map(300),audioRevision});
 persistProgress(storage,converted,{catalog:books});
 const again=restoreProgress(storage);
 assert.equal(updateRecordingTimes(again,books),false);
 assert.deepEqual(again,converted);
 const imported=restoreState(JSON.parse(backup));
 updateRecordingTimes(imported,books);
 assert.deepEqual(imported,converted);
 storage.setItem(STATE_KEY,'broken');
 const journal=restoreProgress(storage);
 assert.deepEqual(journal.positions,converted.positions);
 assert.deepEqual(journal.reading,converted.reading);
});

test('completion, an interrupted migration and a newer seek from an old tab remain valid',()=>{
 const storage=disk();
 const state=initialState();
 state.positions[id]={position:originalDuration,updatedAt:300,completed:true,finishedAt:300};
 persistProgress(storage,state);
 const migrated=restoreProgress(storage);
 updateRecordingTimes(migrated,books);
 assert.equal(migrated.positions[id].position,duration);
 assert.equal(migrated.positions[id].completed,true);
 const write=storage.setItem;
 storage.setItem=(k,v)=>{if(k===STATE_KEY)throw Error('interrupted');write(k,v);};
 assert.throws(()=>persistProgress(storage,migrated,{catalog:books}));
 storage.setItem=write;
 assert.deepEqual(restoreProgress(storage).positions,migrated.positions);
 state.positions[id]={position:510,updatedAt:400,completed:false,finishedAt:300};
 persistProgress(storage,state);
 persistProgress(storage,migrated,{catalog:books});
 assert.deepEqual(restoreProgress(storage).positions[id],{...state.positions[id],position:map(510),audioRevision});
});
