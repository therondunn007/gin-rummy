/* Push (merged into the app worker 2026-12-21 so taps can open the
   installed app; firebase-messaging-sw.js kept for old tokens). */
try{
  importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js');
  importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js');
  if(self.firebase&&firebase.messaging){
    firebase.initializeApp({"apiKey": "AIzaSyDC0o2Q11GSJKxylTsyDQMBDDZRx0iVi1g", "authDomain": "spades-multiplayer-65d6c.firebaseapp.com", "databaseURL": "https://spades-multiplayer-65d6c-default-rtdb.firebaseio.com", "projectId": "spades-multiplayer-65d6c", "storageBucket": "spades-multiplayer-65d6c.firebasestorage.app", "messagingSenderId": "402065821930", "appId": "1:402065821930:web:0f5e76ba3c3ee9bc824793"});
    const messaging=firebase.messaging();
    messaging.onBackgroundMessage(function (payload) {
      var data = payload.data || {};
      var notif = payload.notification || {};
      var title = data.title || notif.title || 'Someone joined your Gin Rummy table';
      var body = data.body || notif.body || 'Tap to jump in.';
      var url = data.url || 'https://gin-rummy-nu.vercel.app';
      return self.registration.showNotification(title, {
        body: body,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        data: { url: url },
        tag: data.tag || 'gin-rummy-table-join'
      });
    });
  }
}catch(e){}

/* ===== push-open-app-v2-2026-12-21: notification tap opens the installed
   app when there is one, browser only as fallback =====
   The page reports (postMessage) whether it is running standalone
   (installed app) or in a browser tab; we remember standalone client
   ids + that an installed app exists on this device in IndexedDB
   (shared by sw.js and firebase-messaging-sw.js, same origin).
   Tap order: 1) focus/navigate the installed-app window if open;
   2) if an installed app is known, clients.openWindow() so Chrome/OS
      routes into the app (browser window if it was uninstalled);
   3) no app known: focus an existing tab; 4) openWindow = browser. */
function __routingDb(){return new Promise(function(res,rej){
  var rq=indexedDB.open('push-routing-v1',1);
  rq.onupgradeneeded=function(){rq.result.createObjectStore('kv');};
  rq.onsuccess=function(){res(rq.result);}; rq.onerror=function(){rej(rq.error);};});}
function __routingGet(){return __routingDb().then(function(db){return new Promise(function(res,rej){
  var rq=db.transaction('kv').objectStore('kv').get('state');
  rq.onsuccess=function(){res(rq.result||null);}; rq.onerror=function(){rej(rq.error);};});});}
function __routingSet(state){return __routingDb().then(function(db){return new Promise(function(res,rej){
  var tx=db.transaction('kv','readwrite'); tx.objectStore('kv').put(state,'state');
  tx.oncomplete=function(){res();}; tx.onerror=function(){rej(tx.error);};});});}
self.addEventListener('message',function(event){
  var d=event.data||{};
  if(d.type!=='push-routing-client'||!event.source||!event.source.id)return;
  var id=event.source.id, now=Date.now();
  event.waitUntil(__routingGet().catch(function(){return null;}).then(function(state){
    state=state||{appKnownAt:0,standaloneIds:{}};
    state.standaloneIds=state.standaloneIds||{};
    Object.keys(state.standaloneIds).forEach(function(k){
      if(now-state.standaloneIds[k]>30*864e5)delete state.standaloneIds[k];});
    if(d.standalone){state.standaloneIds[id]=now;state.appKnownAt=now;}
    else delete state.standaloneIds[id];
    return __routingSet(state);
  }).catch(function(){}));
});
self.addEventListener('notificationclick',function(event){
  event.notification.close();
  var raw=(event.notification.data&&event.notification.data.url)||'/';
  var url;
  try{url=new URL(raw,self.location.origin);
      if(url.origin!==self.location.origin)url=new URL('/',self.location.origin);}
  catch(e){url=new URL('/',self.location.origin);}
  /* push-open-app-v2-2026-12-21: ask every open window whether it is the
     installed app (standalone) right now -- remembered client ids go
     stale on navigation/reload and made taps focus a browser tab. */
  function pingStandalone(client){
    return new Promise(function(res){
      var done=false;
      var timer=setTimeout(function(){if(!done){done=true;res(false);}},400);
      try{
        var ch=new MessageChannel();
        ch.port1.onmessage=function(e){
          if(done)return;done=true;clearTimeout(timer);
          res(!!(e.data&&e.data.standalone));};
        client.postMessage({type:'push-routing-ping'},[ch.port2]);
      }catch(e){if(!done){done=true;clearTimeout(timer);res(false);}}
    });
  }
  event.waitUntil((async function(){
    var state=null;
    try{state=await __routingGet();}catch(e){}
    var list=[];
    try{list=await clients.matchAll({type:'window',includeUncontrolled:true});}catch(e){}
    var ids=(state&&state.standaloneIds)||{};
    var appClient=null;
    for(var i=0;i<list.length;i++){if(ids[list[i].id]){appClient=list[i];break;}}
    if(!appClient&&list.length){
      var answers=await Promise.all(list.map(pingStandalone));
      for(var j=0;j<list.length;j++){if(answers[j]){appClient=list[j];break;}}
    }
    if(appClient){
      try{await appClient.navigate(url.href);}catch(e){}
      try{return await appClient.focus();}catch(e){return;}
    }
    var appKnown=state&&state.appKnownAt&&(Date.now()-state.appKnownAt<180*864e5);
    if(appKnown&&clients.openWindow){
      var opened=null;
      try{opened=await clients.openWindow(url.href);}catch(e){}
      if(opened){try{await opened.focus();}catch(e){} return;}
    }
    if(list.length){
      try{await list[0].navigate(url.href);}catch(e){}
      try{return await list[0].focus();}catch(e){return;}
    }
    if(clients.openWindow)return clients.openWindow(url.href);
  })());
});

/* Gin Rummy service worker — caches the game so the installed app works offline.
   Network-first for the page so updates arrive, cache-first for icons. */
var CACHE = 'gin-rummy-v1';
var CORE = ['./', './index.html', 'icon-192.png', 'icon-512.png', 'manifest.webmanifest'];
self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(CORE).catch(function(){}); }).then(function(){ return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.map(function (k) { return k !== CACHE ? caches.delete(k) : null; }));
  }).then(function(){ return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') return;
  /* Cross-origin requests (the Firebase SDK, push) go straight to the
     network — intercepting them only risks resolving respondWith with
     a cache miss when the network fails. */
  if (new URL(e.request.url).origin !== self.location.origin) return;
  e.respondWith(
    fetch(e.request).then(function (res) {
      var copy = res.clone();
      caches.open(CACHE).then(function (c) { c.put(e.request, copy); });
      return res;
    }).catch(function () { return caches.match(e.request, { ignoreSearch: true }).then(function (r) { return r || Response.error(); }); })
  );
});
