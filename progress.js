import {STATE_KEY,restoreState} from './core.js';

const JOURNAL_KEY='afterlight-progress-v1';
const read=(storage,key)=>{try{return JSON.parse(storage.getItem(key));}catch{return null;}};
const lastUpdated=state=>Number(state.last?.updatedAt)||state.positions[state.last?.chapterId]?.updatedAt||0;
function mergeRecords(a={},b={}){const out={...a};for(const [id,p] of Object.entries(b)){const old=out[id],winner=!old||p.updatedAt>old.updatedAt||(p.updatedAt===old.updatedAt&&p.audioRevision&&!old.audioRevision)?p:old;out[id]={...winner,...((old?.finishedAt||p.finishedAt)?{finishedAt:old?.finishedAt||p.finishedAt}:{})};}return out;}

// The two clocks agree at corresponding line boundaries. Interpolate within
// the line or silence, so unchanged dialogue keeps its original offset.
export function revisedPosition(seconds,{sampleRate,anchors}){
 const frame=seconds*sampleRate;
 if(frame<=0)return 0;
 let lo=0,hi=anchors.length-1;
 if(frame>=anchors[hi][0])return anchors[hi][1]/sampleRate;
 while(hi-lo>1){
  const mid=(lo+hi)>>1;
  if(anchors[mid][0]<=frame)lo=mid;
  else hi=mid;
 }
 const [start,from]=anchors[lo],[end,to]=anchors[hi];
 return (from+(frame-start)*(to-from)/(end-start))/sampleRate;
}

export function updateRecordingTimes(state,catalog){
 let changed=false;
 for(const book of catalog)for(const c of book.chapters){
  if(!c.audioRevision||!c.timingMap)continue;
  const update=record=>{
   if(!record||record.audioRevision===c.audioRevision||record.audioRevision!==c.timingMap.fromRevision)return;
   record.position=record.completed?c.duration:revisedPosition(record.position,c.timingMap);
   record.audioRevision=c.audioRevision;
   changed=true;
  };
  update(state.positions[c.id]);
  update(state.reading[c.id]);
  for(const mark of state.bookmarks)if(mark.chapterId===c.id&&mark.bookId===book.id)update(mark);
 }
 return changed;
}
/** Keep a separate progress journal: older tabs/releases only write STATE_KEY. */
export function restoreProgress(storage){
 const state=restoreState(read(storage,STATE_KEY)),journal=restoreState(read(storage,JOURNAL_KEY));
 state.positions=mergeRecords(state.positions,journal.positions);
 state.reading=mergeRecords(state.reading,journal.reading);
 if(journal.last&&lastUpdated(journal)>=lastUpdated(state))state.last=journal.last;
 return state;
}
export function persistProgress(storage,state,{replace=false,selection=false,catalog=[]}={}){
 const latest=restoreProgress(storage);
 if(!replace)updateRecordingTimes(latest,catalog);
 const next={...state};
 if(!replace){next.positions=mergeRecords(state.positions,latest.positions);next.reading=mergeRecords(state.reading,latest.reading);if(!selection&&lastUpdated(latest)>lastUpdated(state))next.last=latest.last;}
 // Journal first so an interrupted main-state write still preserves progress.
 storage.setItem(JOURNAL_KEY,JSON.stringify({version:1,positions:next.positions,reading:next.reading,last:next.last}));
 storage.setItem(STATE_KEY,JSON.stringify(next));
 return next;
}

/** Browser media resets are not user seeks. Only an explicit seek may rewind. */
export function createPositionTracker(){
 let saved=0;
 return {reset(p){saved=Math.max(0,Number(p)||0);},sample(audio,duration){
  const raw=Number(audio.currentTime);
  if(audio.readyState>=2&&!audio.seeking&&Number.isFinite(raw)&&raw>=saved-.25)saved=Math.min(duration,Math.max(saved,raw));
  return Math.min(duration,saved);
 },get value(){return saved;}};
}
