/* Phone and laptop sync.
   The browser's own copy (localStorage) stays the working copy, so the tracker works offline and without signing in.
   Signed in, each device merges its copy with one private Firestore document, trackers/<user id>.
   Merging is per item: the copy both sides last agreed on ("base") shows what each device added, changed or deleted.
   FIREBASE_CONFIG only names the project and is public by design; the Firestore rules keep the data private.
   Set to null, this file does nothing. */
const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyCwYi4bRhoBrMZMVGqXCh8VN9MJejpMyKg',
  authDomain: 'ca-tracker-3896b.firebaseapp.com',
  projectId: 'ca-tracker-3896b',
  storageBucket: 'ca-tracker-3896b.firebasestorage.app',
  messagingSenderId: '68823029266',
  appId: '1:68823029266:web:2d50455be427f3eb276acb'
};
const FIREBASE_SDK = 'https://www.gstatic.com/firebasejs/13.5.1/';
const CLOUD_BASE_KEY = 'ca-inter-cloud-base';
// Looks belong to a device: the phone can stay dark while the laptop is light.
const DEVICE_ONLY = ['theme','visualStyle','plannerSeen','driveView','calMode'];

/* ---------- Merge ---------- */
function isObj(x){ return !!x && typeof x==='object' && !Array.isArray(x); }
function sameData(a, b){
  if(a===b) return true;
  if(Array.isArray(a) && Array.isArray(b)) return a.length===b.length && a.every((x,i)=>sameData(x,b[i]));
  if(!isObj(a) || !isObj(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length===kb.length && ka.every(k=>Object.prototype.hasOwnProperty.call(b,k) && sameData(a[k],b[k]));
}
function hasIds(list){ return Array.isArray(list) && list.every(x=>isObj(x) && x.id!==undefined); }
// base: last agreed copy (undefined the first time), mine: this device, theirs: the online copy.
function mergeData(base, mine, theirs, key){
  if(sameData(mine, theirs)) return mine;
  if(base!==undefined){
    if(sameData(mine, base)) return theirs;
    if(sameData(theirs, base)) return mine;
  }
  // Changed on both sides, or never compared before: keep as much as possible of both.
  if(mine===undefined || mine===null) return theirs;
  if(theirs===undefined || theirs===null) return mine;
  if(hasIds(mine) && hasIds(theirs)){
    const index = list => new Map((hasIds(list) ? list : []).map(x=>[x.id,x]));
    const b = index(base), m = index(mine), t = index(theirs);
    return [...new Set([...t.keys(), ...m.keys()])].map(id=>mergeData(b.get(id), m.get(id), t.get(id))).filter(x=>x!==undefined);
  }
  if(isObj(mine) && isObj(theirs)){
    const out = {}, b = isObj(base) ? base : {};
    new Set([...Object.keys(theirs), ...Object.keys(mine)]).forEach(k=>{
      const v = mergeData(b[k], mine[k], theirs[k], k);
      if(v!==undefined) out[k] = v;
    });
    return out;
  }
  if(typeof mine==='boolean' && typeof theirs==='boolean') return mine || theirs;
  if(typeof mine==='number' && typeof theirs==='number') return Math.max(mine, theirs);
  if((key==='doubtText' || key==='body') && typeof mine==='string' && typeof theirs==='string'){
    if(theirs.includes(mine)) return theirs;
    return mine.includes(theirs) ? mine : theirs+'\n'+mine;
  }
  return base===undefined ? theirs : mine;
}

/* ---------- Sync ---------- */
let cloud = null, cloudUser = null, cloudStop = null, cloudTimer = null, cloudFailed = false;
let cloudStatus = '';

function readLocal(){ return JSON.parse(localStorage.getItem(STORAGE_KEY)); }
function sharedPart(data){ const out = {...data}; DEVICE_ONLY.forEach(k=>delete out[k]); return out; }
function readBase(uid){
  try{ const b = JSON.parse(localStorage.getItem(CLOUD_BASE_KEY)); return b && b.uid===uid ? b.data : undefined; }catch(err){ return undefined; }
}

async function runSync(){
  const uid = cloudUser.uid, {fs, db} = cloud;
  const ref = fs.doc(db, 'trackers', uid);
  let base = readBase(uid);
  if(!localStorage.getItem(STORAGE_KEY)){ base = undefined; await save(); }
  const before = sharedPart(readLocal());
  const merged = await fs.runTransaction(db, async tx=>{
    const snap = await tx.get(ref);
    const theirs = snap.exists() ? JSON.parse(snap.data().data) : undefined;
    const result = theirs===undefined ? before : mergeData(base, before, theirs);
    if(!sameData(result, theirs)) tx.set(ref, {data:JSON.stringify(result), updatedAt:fs.serverTimestamp()});
    return result;
  });
  // Something may have been ticked here while that ran, so merge it in rather than overwrite it.
  const full = readLocal(), now = sharedPart(full);
  const next = mergeData(before, now, merged);
  // Local copy first, base second: the other way round, an interruption would look like deletions made here.
  if(!sameData(next, now)) localStorage.setItem(STORAGE_KEY, JSON.stringify({...full, ...next}));
  localStorage.setItem(CLOUD_BASE_KEY, JSON.stringify({uid, data:merged}));
  await syncFromStorage();
  if(!sameData(next, merged)) queueSync();
}
let syncing = null, syncAgain = false;
function syncNow(){
  clearTimeout(cloudTimer);
  if(!cloudUser) return;
  if(syncing){ syncAgain = true; return; }
  setCloudStatus('Syncing…');
  // One tab at a time, since open tabs share the same local copy and base.
  const locked = navigator.locks ? navigator.locks.request('ca-inter-cloud', ()=>cloudUser && runSync()) : runSync();
  syncing = Promise.resolve(locked).then(()=>{
    setCloudStatus('Synced');
  }).catch(err=>{
    console.error('Sync failed:', err);
    setCloudStatus(!navigator.onLine || err.code==='unavailable' ? 'Offline. Saved here; it syncs when you are back online'
      : err.code==='permission-denied' ? 'Sync blocked by the Firebase rules. Saved here only' : 'Sync failed. Saved here; it will try again');
  }).finally(()=>{
    syncing = null;
    if(syncAgain){ syncAgain = false; queueSync(); }
  });
}
function queueSync(){ clearTimeout(cloudTimer); if(cloudUser) cloudTimer = setTimeout(syncNow, 1200); }

/* ---------- Sign-in and status ---------- */
function setCloudStatus(text){ cloudStatus = text; paintCloud(); }
function paintCloud(){
  const bar = document.getElementById('cloudBar'), note = document.getElementById('cloudNote');
  if(!FIREBASE_CONFIG || !bar || !note) return;
  bar.hidden = !cloud || !!cloudUser;
  document.getElementById('cloudMsg').textContent = cloudUser ? '' : cloudStatus;
  note.hidden = !cloudUser;
  if(cloudUser) document.getElementById('cloudState').textContent = cloudStatus+' · '+(cloudUser.email||'signed in');
}
async function cloudSignIn(){
  try{
    const provider = new cloud.au.GoogleAuthProvider();
    provider.setCustomParameters({prompt:'select_account'});
    await cloud.au.signInWithPopup(cloud.auth, provider);
  }catch(err){
    console.error('Sign-in failed:', err);
    const why = {'auth/popup-closed-by-user':'Sign-in was closed before it finished.', 'auth/cancelled-popup-request':'', 'auth/popup-blocked':'Your browser blocked the sign-in window. Allow pop-ups for this site and try again.',
      'auth/unauthorized-domain':'This site is not on the authorized domains list in Firebase yet.', 'auth/operation-not-allowed':'Google sign-in is not turned on in Firebase yet.', 'auth/network-request-failed':'You seem to be offline.'}[err.code];
    setCloudStatus(why===undefined ? 'Sign-in did not work. Please try again.' : why);
  }
}
async function startCloud(){
  if(!FIREBASE_CONFIG || cloud) return;
  try{
    const [ap, au, fs] = await Promise.all(['app','auth','firestore'].map(n=>import(FIREBASE_SDK+'firebase-'+n+'.js')));
    const app = ap.initializeApp(FIREBASE_CONFIG);
    cloud = {au, fs, auth:au.getAuth(app), db:fs.getFirestore(app)};
    cloudFailed = false;
  }catch(err){ cloudFailed = true; console.error('Sync could not start:', err); return; }
  cloud.au.onAuthStateChanged(cloud.auth, user=>{
    if(cloudStop){ cloudStop(); cloudStop = null; }
    cloudUser = user;
    cloudStatus = '';
    paintCloud();
    if(!user) return;
    syncNow();
    // Another device saved: bring it in.
    cloudStop = cloud.fs.onSnapshot(cloud.fs.doc(cloud.db,'trackers',user.uid), snap=>{
      if(snap.metadata.hasPendingWrites || snap.metadata.fromCache || !snap.exists()) return;
      if(!sameData(JSON.parse(snap.data().data), readBase(user.uid))) syncNow();
    }, err=>console.error('Live updates stopped:', err));
  });
}
if(FIREBASE_CONFIG){
  document.getElementById('cloudSignInBtn').addEventListener('click', cloudSignIn);
  document.getElementById('cloudSignOutBtn').addEventListener('click', ()=>cloud.au.signOut(cloud.auth));
  window.addEventListener('online', ()=>{ if(cloudFailed) startCloud(); else syncNow(); });
  document.addEventListener('visibilitychange', ()=>{ if(cloudFailed && !document.hidden) startCloud(); else syncNow(); });
  loaded.then(startCloud);
}
