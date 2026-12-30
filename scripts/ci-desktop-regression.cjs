"use strict";
const {app,BrowserWindow,session,nativeImage,ipcMain}=require("electron");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path"),http=require("node:http");
const {spawnSync}=require("node:child_process");
const assert=require("node:assert/strict");
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"localtify-ci-visual-"));
const output=path.resolve(process.env.LOCALTIFY_QA_OUTPUT||"qa-artifacts");
fs.mkdirSync(output,{recursive:true});
app.setPath("appData",dir);
fs.mkdirSync(path.join(dir,"localitfy"),{recursive:true});
app.setPath("userData",path.join(dir,"localitfy"));
const root=path.resolve(__dirname,"..");
const version=JSON.parse(fs.readFileSync(path.join(root,"package.json"),"utf8")).version;
// The manual performance comparison executes this harness against an older build, too.
const historicalBaseline=process.env.LOCALTIFY_QA_HISTORICAL_BASELINE==="1";
const scrollTracks=Number(process.env.LOCALTIFY_QA_SCROLL_TRACKS||0);
assert.ok([0,10000,50000,100000].includes(scrollTracks),"Supported scroll fixtures are 10k, 50k, or 100k tracks");
const glassFallback=process.env.LOCALTIFY_QA_GLASS_FALLBACK==="1";
// Hosted CI has no guaranteed physical GPU. This override is test-only.
if(process.env.LOCALTIFY_QA_SOFTWARE_GL==="1"){
  app.commandLine.appendSwitch("use-angle","swiftshader");
  app.commandLine.appendSwitch("enable-unsafe-swiftshader");
}
const liquidGlassToggle="Array.from(document.querySelectorAll('.toggleRow')).find(row=>row.textContent.includes('Liquid Glass'))?.querySelector('input')";
function wav(name){
  const samples=48000*20,buf=Buffer.alloc(44+samples*2);
  buf.write("RIFF",0);buf.writeUInt32LE(buf.length-8,4);buf.write("WAVEfmt ",8);buf.writeUInt32LE(16,16);
  buf.writeUInt16LE(1,20);buf.writeUInt16LE(1,22);buf.writeUInt32LE(48000,24);buf.writeUInt32LE(96000,28);
  buf.writeUInt16LE(2,32);buf.writeUInt16LE(16,34);buf.write("data",36);buf.writeUInt32LE(samples*2,40);
  for(let i=0;i<samples;i++)buf.writeInt16LE(Math.round(Math.sin(i*2*Math.PI*440/48000)*1000),44+i*2);
  const target=path.join(dir,name+".wav");fs.writeFileSync(target,buf);return target;
}
function fixtureCover(index) {
  const width=32,height=32,bitmap=Buffer.alloc(width*height*4);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const offset=(y*width+x)*4;
    bitmap[offset]=(80+index*19+y*3)%256;
    bitmap[offset+1]=(55+index*31+x*4)%256;
    bitmap[offset+2]=(120+index*13+y*2)%256;
    bitmap[offset+3]=255;
  }
  const target=path.join(dir,"qa-cover-"+index+".png");
  const image=nativeImage.createFromBitmap(bitmap,{width,height});
  if(image.isEmpty())throw Error("Could not build fixture cover");
  fs.writeFileSync(target,image.toPNG());return target;
}
const songs=Array.from({length:12},(_,i)=>({id:"qa-"+i,title:"test track "+i,artist:"test artist "+(i%8),album:"test album "+Math.floor(i/4),genre:"ambient",filePath:wav("qa-"+i),coverPath:fixtureCover(i),coverSource:"local",duration:20,dateAdded:"2026-01-01T00:00:00Z",playCount:12-i,lastPlayed:"2026-11-16T00:00:00Z",liked:i===0}));
for (const song of songs) fs.writeFileSync(song.filePath.replace(/\.wav$/, ".lrc"), "[00:00.00]<00:00.00>Local <00:01.00>lyric fixture\n[00:05.00]Second lyric line\n");
const seed=spawnSync(process.execPath,["-e",
  "const db=require(process.argv[1]);db.initDatabase(process.argv[2]);const songs=JSON.parse(process.argv[3]);db.insertSongs(songs);for(let i=0;i<180;i++){const startedAt=Date.now()-i*86400000-60000,msListened=1000+(i%7)*4000;db.recordPlayEvent({id:'qa-listen-'+i,sessionId:'qa-session',songId:songs[i%songs.length].id,startedAt,updatedAt:startedAt+msListened,endedAt:startedAt+msListened,msListened,outcome:'ended',contextType:'library',contextId:null});}db.savePlaylists([{id:'qa-playlist',name:'qa playlist',songIds:songs.map(s=>s.id),createdAt:Date.now()}]);db.saveSettings({startWithWindows:false,idleScreensaverEnabled:false,discordRpcEnabled:false,reducedMotion:false,discoverEnabled:true,lyricsEnabled:true,lyricsOnlineLookup:false,coverColorSyncMode:'strong',homeBannerType:'dynamic',showAmbientGradient:true,playerBackgroundStyle:'coverBlur',homeHiddenSections:['dailyMixes','likedSongs','rediscover','notPlayedYet']});",
  path.join(root,"electron/db.cjs"),path.join(app.getPath("userData"),"localitfy.sqlite"),JSON.stringify(songs)],{env:{...process.env,ELECTRON_RUN_AS_NODE:"1"},encoding:"utf8"});
if(seed.status!==0)throw Error("Synthetic database seed failed: "+seed.stderr);
if(scrollTracks){
  const scrollSeed=spawnSync(process.execPath,["-e",`
    const fs=require("node:fs"),path=require("node:path"),db=require(process.argv[1]);
    db.initDatabase(process.argv[2]);
    const song=JSON.parse(process.argv[3]),count=Number(process.argv[4]);
    const folder=path.join(path.dirname(song.filePath),"scroll-fixture");
    fs.mkdirSync(folder);
    for(let start=12;start<count;start+=1000){
      const batchSource=path.join(folder,"seed-"+start+".wav");
      fs.copyFileSync(song.filePath,batchSource);
      const tracks=Array.from({length:Math.min(1000,count-start)},(_,offset)=>{
        const index=start+offset,filePath=path.join(folder,"scroll-"+index+".wav");
        fs.linkSync(batchSource,filePath);
        return {...song,id:"scroll-"+index,title:"Track "+index,filePath,liked:false,playCount:0};
      });
      db.insertSongs(tracks);
    }
  `,path.join(root,"electron/db.cjs"),path.join(app.getPath("userData"),"localitfy.sqlite"),JSON.stringify(songs[0]),String(scrollTracks)],{env:{...process.env,ELECTRON_RUN_AS_NODE:"1"},encoding:"utf8"});
  if(scrollSeed.status!==0)throw Error("Large-library seed failed: "+scrollSeed.stderr);
}
const recoveryStore=require("../electron/download-jobs.cjs").createDownloadJobStore(app.getPath("userData"));
const recoveryJob=recoveryStore.prepare({source:"youtube",url:"https://www.youtube.com/watch?v=abcdefghijk",folder:dir,options:{autoAdd:false}});
recoveryStore.update(recoveryJob.id,{status:"downloading",progress:37,message:"Recover this interrupted download"});
const failedJob=recoveryStore.prepare({source:"youtube",url:"https://www.youtube.com/watch?v=abcdefghijl",folder:dir,options:{autoAdd:false}});
recoveryStore.update(failedJob.id,{status:"failed",progress:12,message:"Provider rejected audio",result:{error:"Provider rejected audio"}});
const cancelledJob=recoveryStore.prepare({source:"youtube",url:"https://www.youtube.com/watch?v=abcdefghijm",folder:dir,options:{autoAdd:false}});
recoveryStore.update(cancelledJob.id,{status:"cancelled",progress:9,message:"Cancelled by user"});
const dist=path.join(root,"dist"),mime={".html":"text/html",".js":"text/javascript",".css":"text/css",".png":"image/png",".jpg":"image/jpeg",".gif":"image/gif",".webp":"image/webp",".svg":"image/svg+xml",".woff2":"font/woff2",".woff":"font/woff"};
const server=http.createServer((req,res)=>{
  try{
    const name=decodeURIComponent(new URL(req.url,"http://localhost").pathname);
    if(name==="/qa-discover-cover.png"){res.writeHead(200,{"Content-Type":"image/png","Cache-Control":"public,max-age=3600"});fs.createReadStream(songs[0].coverPath).pipe(res);return;}
    const file=path.resolve(dist,"."+ (name==="/"?"/index.html":name));
    if(!file.startsWith(dist+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);res.end();return;}
    res.writeHead(200,{"Content-Type":mime[path.extname(file)]||"application/octet-stream"});fs.createReadStream(file).pipe(res);
  }catch{res.writeHead(400);res.end();}
});
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,label,timeout=35000,interval=200){const end=performance.now()+timeout;while(performance.now()<end){const v=await fn();if(v)return v;await sleep(interval);}throw Error("Timeout: "+label);}
async function screenshot(win,name){await win.webContents.executeJavaScript("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))");const image=await win.webContents.capturePage();assert.ok(!image.isEmpty());fs.writeFileSync(path.join(output,name+".png"),image.toPNG());}
async function metrics(label,sampleCount=5){
  // Prime Electron's interval-based CPU counters before sampling.
  app.getAppMetrics();
  const readings=[];
  for(let i=0;i<sampleCount;i++){
    await sleep(1000);
    const m=app.getAppMetrics();
    const totals={workingSetMiB:0,cpuPercent:0,processes:m.length};
    const byType={};
    for(const p of m){
      const memory=(p.memory?.workingSetSize||0)/1024, cpu=p.cpu?.percentCPUUsage||0;
      totals.workingSetMiB+=memory;totals.cpuPercent+=cpu;
      const bucket=byType[p.type]??={workingSetMiB:0,cpuPercent:0,processes:0};
      bucket.workingSetMiB+=memory;bucket.cpuPercent+=cpu;bucket.processes++;
    }
    readings.push({...totals,byType});
  }
  const median=key=>readings.map(r=>r[key]).sort((a,b)=>a-b)[Math.floor(readings.length/2)];
  return{label,readings,medianWorkingSetMiB:median("workingSetMiB"),peakWorkingSetMiB:Math.max(...readings.map(r=>r.workingSetMiB)),medianCpuPercent:median("cpuPercent")};
}
/** Measure real synchronous journal + output reuse work on this Electron main thread.
 * Synthetic temporary files only: never open or modify a user's library.
 */
async function profileMainThreadJournalBlocking() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"localtify-journal-profile-"));
  try {
    const cases=[];
    for(const [mib,videoId] of [[8,"abcdefghijk"],[64,"abcdefghijl"]]){
      const file=path.join(root,"fixture-"+mib+".wav"), data=Buffer.alloc(mib*1024*1024,0x53);
      fs.writeFileSync(file,data);
      const stat=fs.statSync(file);
      const digest=require("node:crypto").createHash("sha256").update(data).digest("hex");
      const store=require("../electron/download-jobs.cjs").createDownloadJobStore(root);
      const request={source:"youtube",url:"https://www.youtube.com/watch?v="+videoId,folder:root,options:{autoAdd:false}};
      const job=store.prepare(request);
      const checkpointStart=performance.now();
      store.update(job.id,{status:"done",result:{ok:true,filePath:file},sizeBytes:stat.size,mtimeMs:stat.mtimeMs,sha256:digest});
      const checkpointMs=performance.now()-checkpointStart;
      const syncStart=performance.now(), syncReused=store.prepare(request);
      const syncReuseMs=performance.now()-syncStart;
      assert.equal(syncReused.status,"done");
      const asyncReuseSamplesMs=[], eventLoopTicks=[];
      for(let i=0;i<3;i++){
        let ticks=0;
        const interval=setInterval(()=>{ticks++;},2);
        const began=performance.now();
        const reused=await store.prepareAsync(request);
        const elapsed=performance.now()-began;
        clearInterval(interval);
        asyncReuseSamplesMs.push(elapsed);
        eventLoopTicks.push(ticks);
        assert.equal(reused.status,"done","asynchronously verified output must be reused");
      }
      const sorted=[...asyncReuseSamplesMs].sort((a,b)=>a-b);
      cases.push({mib,bytes:stat.size,checkpointMs,syncReuseMs,asyncReuseSamplesMs,eventLoopTicks,medianAsyncReuseMs:sorted[1]});
    }
    return {cases,note:"Compare sync main-process SHA-256 with production async stream hashing. Timers fired during async verification demonstrate event-loop opportunities; temp files only."};
  } finally {fs.rmSync(root,{recursive:true,force:true});}
}
const watchdog=setTimeout(()=>{console.error("Integrated visual smoke timed out");server.close();app.exit(1);},210000);
server.listen(5173,async()=>{
  try{
    const started=performance.now();
    // Actual desktop entry, real preload and temp SQLite library. No user data.
    require(path.join(root,"electron/main.cjs"));
    await app.whenReady();
    session.defaultSession.webRequest.onBeforeRequest((details,callback)=>callback({cancel:/^https?:/i.test(details.url)&&!/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::|\/)/i.test(details.url)}));
    const win=await until(()=>BrowserWindow.getAllWindows().find(w=>!w.isDestroyed()&&w.webContents.getURL().includes("localhost:5173")),"desktop window");
    await until(()=>win.webContents.executeJavaScript("document.readyState === 'complete' && !!document.querySelector('#root')").catch(()=>false),"document ready");
    // A fresh profile initially shows onboarding, not the workspace. Record
    // first-render latency separately, then dismiss onboarding in the fixture.
    await until(()=>win.webContents.executeJavaScript("!document.querySelector('.appCrashBoundary') && (!!document.querySelector('.appShell') || !!document.querySelector('.onboardingLayer h2'))").catch(()=>false),"initial desktop render",35000,16);
    const startupMs=performance.now()-started;
    await win.webContents.executeJavaScript(`localStorage.setItem('localitfy.onboarding.v1','done');localStorage.setItem('localitfy.onboarding.release-showcase.' + ${JSON.stringify(version)},'done');localStorage.setItem('localitfy.whatsNewSeenVersion',${JSON.stringify(version)})`);
    const reloadStarted=performance.now();
    win.webContents.reload();
    await until(()=>win.webContents.executeJavaScript("!document.querySelector('.appCrashBoundary') && !!document.querySelector('.appShell')").catch(()=>false),"desktop shell",35000,16);
    const reloadMs=performance.now()-reloadStarted;
    win.setSize(1280,800);await sleep(700);
    if(glassFallback){
      await win.webContents.executeJavaScript(`(()=>{
        const getContext=HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext=function(type,...options){
          return type==="webgl2" ? null : getContext.call(this,type,...options);
        };
      })()`);
      assert.equal(await win.webContents.executeJavaScript("!!document.createElement('canvas').getContext('webgl2')"),false,"WebGL2 is disabled");
      await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=settings]').click()");
      await until(()=>win.webContents.executeJavaScript(`Boolean(${liquidGlassToggle})`),"fallback appearance toggle");
      await win.webContents.executeJavaScript(`${liquidGlassToggle}.click()`);
      await until(()=>win.webContents.executeJavaScript("document.querySelector('.app')?.dataset.liquidGlass==='true' && document.querySelectorAll('.settingsModeButton').length===2"),"glass CSS fallback");
      assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('[data-glass-ready]').length"),0);
      await screenshot(win,"glass-no-webgl-settings");
      await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=library]').click()");
      await until(()=>win.webContents.executeJavaScript("Boolean(document.querySelector('.libraryPage .songRow'))"),"fallback Library");
      await win.webContents.executeJavaScript("document.querySelector('.songButton').click()");
      await until(()=>win.webContents.executeJavaScript("Array.from(document.querySelectorAll('audio')).some(audio=>!audio.paused && audio.currentTime>0)"),"fallback playback");
      assert.ok(await win.webContents.executeJavaScript("Boolean(document.querySelector('.playerBar input[aria-label=\"volume level\"]'))"),"native volume stays usable without a canvas");
      await screenshot(win,"glass-no-webgl-library");
      clearTimeout(watchdog);server.close();app.exit(0);
      return;
    }
    if(scrollTracks){
      const runScroll=async()=>{
        const start=performance.now();
        await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=library]').click()");
        await until(()=>win.webContents.executeJavaScript(`Number(document.querySelector('.libraryCount')?.textContent.split(' ')[0])===${scrollTracks} && !!document.querySelector('.songRow')`),"large Library ready",60000,16);
        const navigationMs=performance.now()-start;
        const scrolling=await win.webContents.executeJavaScript(`(async()=>{
          const content=document.querySelector('.content');
          const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
          const height=content.scrollHeight-content.clientHeight;
          content.scrollTop=0;
          let previous=await frame(),mounts=0,canvases=0;
          const deltas=[];
          for(let index=1;index<=120;index++){
            content.scrollTop=Math.round(index*height/120);
            const time=await frame();
            deltas.push(time-previous);
            previous=time;
            mounts=Math.max(mounts,document.querySelectorAll('.libraryPage .songRow').length);
            canvases=Math.max(canvases,document.querySelectorAll('.libraryPage .songRow canvas').length);
          }
          deltas.sort((left,right)=>left-right);
          return {height,mounts,canvases,p50Ms:deltas[59],p95Ms:deltas[113],maxMs:deltas.at(-1)};
        })()`);
        assert.ok(scrolling.height>10000 && scrolling.mounts>0 && scrolling.mounts<100 && scrolling.canvases===0,`large Library remains virtualized: ${JSON.stringify(scrolling)}`);
        return {navigationMs,scrolling};
      };
      const disabled=await runScroll();
      let enabled;
      if(process.env.LOCALTIFY_QA_LIQUID_GLASS==="1"){
        await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=settings]').click()");
        await until(()=>win.webContents.executeJavaScript(`Boolean(${liquidGlassToggle})`),"large fixture appearance toggle");
        await win.webContents.executeJavaScript(`${liquidGlassToggle}.click()`);
        await until(()=>win.webContents.executeJavaScript("Boolean(document.querySelector('[data-glass-ready]'))"),"large fixture optics");
        enabled=await runScroll();
      }
      const result={scrollTracks,startupMs,reloadMs,disabled,enabled};
      fs.writeFileSync(path.join(output,"large-library-scroll.json"),JSON.stringify(result,null,2));
      console.log("[desktop-scroll]",JSON.stringify(result));
      clearTimeout(watchdog);server.close();app.exit(0);
      return;
    }
    if(process.env.LOCALTIFY_QA_LIQUID_GLASS==="1"){
      if(process.env.LOCALTIFY_QA_SOFTWARE_GL==="1"){
        win.webContents.debugger.attach("1.3");
        await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"no-preference"}]});
      }
      const capabilities=await win.webContents.executeJavaScript(`(()=>{
        const canvas=document.createElement("canvas"), context=canvas.getContext("webgl2");
        const ext=context?.getExtension("WEBGL_debug_renderer_info");
        const renderer=ext?context.getParameter(ext.UNMASKED_RENDERER_WEBGL):null;
        const result={webgl2:!!context,reducedMotion:matchMedia("(prefers-reduced-motion: reduce)").matches,hidden:document.hidden,renderer};
        context?.getExtension("WEBGL_lose_context")?.loseContext();return result;
      })()`);
      console.log("[glass-capabilities]",JSON.stringify({capabilities,features:app.getGPUFeatureStatus()}));
      assert.ok(capabilities.webgl2&&!capabilities.reducedMotion,"optical QA requires WebGL2 and no reduced-motion preference");
      win.webContents.on("console-message",(_event,details,legacyMessage)=>{
        const message=typeof details==="object"?details.message:legacyMessage;
        if(typeof message==="string"&&/liquid glass|webgl|shader|\buncaught\b/i.test(message))console.log("[glass-renderer]",message);
      });
      const tracks=["Paper Boats","Night Bus","Blue Hour","Soft Focus"].map(title=>({title,artist:"Fixture Artist",url:"https://www.last.fm/music/Fixture+Artist"}));
      ipcMain.removeHandler("discover:get");
      ipcMain.handle("discover:get",(event,payload)=>{
        assert.equal(event.sender,win.webContents);
        if(payload?.artwork)return {status:"artwork"};
        return {status:"ready",generatedAt:Date.now(),seeds:["Test Artist"],tracks:[],artists:[{name:"Fixture Artist",url:tracks[0].url,because:["Test Artist"],seedCount:1,topTracks:tracks}]};
      });
      const openView=async view=>{
        const selector=["artists","genres","playlists","albums","liked"].includes(view)?`.librarySectionNav [data-library-section="${view}"]`:`.sidebar [data-nav-id="${view}"]`;
        await until(()=>win.webContents.executeJavaScript(`Boolean(document.querySelector(${JSON.stringify(selector)}))`),"glass navigation target "+view);
        await win.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).click()`);
        await until(()=>win.webContents.executeJavaScript(`(()=>{const page=document.querySelector('.pageTransition[data-view="${view}"]');return !!page?.firstElementChild&&!page.querySelector('.collectionLoading')&&Number(getComputedStyle(page).opacity)>=.99})()`),"glass view "+view);
      };
      const toggle=liquidGlassToggle;
      await openView("settings");
      await until(()=>win.webContents.executeJavaScript("Boolean(document.querySelector('[data-preview-mode=light]')?.closest('button'))"),"initial appearance theme picker");
      await win.webContents.executeJavaScript("document.querySelector('[data-preview-mode=light]').closest('button').click()");
      await until(()=>win.webContents.executeJavaScript("document.querySelector('[data-preview-mode=light]')?.closest('button')?.getAttribute('aria-pressed')==='true'"),"initial light theme");
      await openView("library");
      await win.webContents.executeJavaScript("document.querySelector('.songButton').click()");
      await until(()=>win.webContents.executeJavaScript("[...document.querySelectorAll('audio')].some(audio=>!audio.paused&&audio.currentTime>0)"),"fixture playback");
      await win.webContents.executeJavaScript("document.querySelector('.playerBar .circleButton.main[aria-label=pause]').click()");
      await until(()=>win.webContents.executeJavaScript("document.querySelector('audio').paused"),"fixture paused");
      const beforeEnable=await metrics("before first enable, library idle",5);
      await openView("settings");
      await until(()=>win.webContents.executeJavaScript(`Boolean(${toggle})`).catch(()=>false),"Liquid Glass switch");
      const before=await win.webContents.executeJavaScript("document.querySelector('.app').dataset.liquidGlass");
      assert.equal(before,undefined,"Liquid Glass defaults off");
      await win.webContents.executeJavaScript(`(()=>{
        const getContext=HTMLCanvasElement.prototype.getContext;
        const contexts=new Set();
        window.qaGlassContexts=contexts;
        HTMLCanvasElement.prototype.getContext=function(type,...args){
          const context=getContext.call(this,type,...args);
          if(type==="webgl2"&&context) contexts.add(context);
          return context;
        };
      })()`);
      const switchStarted=performance.now();
      await win.webContents.executeJavaScript(`${toggle}.click()`);
      await until(()=>win.webContents.executeJavaScript("document.querySelector('.app').dataset.liquidGlass==='true'"),"glass setting activates without reload");
      try {
        await until(()=>win.webContents.executeJavaScript("Boolean(document.querySelector('[data-glass-ready]'))"),"glass first optical paint",35000,16);
      } catch(error) {
        console.error("[glass-state]",await win.webContents.executeJavaScript("JSON.stringify({app:document.querySelector('.app')?.dataset,visibility:document.visibilityState,reducedMotion:matchMedia('(prefers-reduced-motion: reduce)').matches,hosts:document.querySelectorAll('[data-glass-host]').length,canvas:document.querySelectorAll('[data-glass-host] canvas').length,contexts:[...window.qaGlassContexts].map(c=>({kind:c.canvas.dataset.glassRenderer,lost:c.isContextLost(),width:c.canvas.width,height:c.canvas.height}))})"));
        await screenshot(win,"glass-activation-failure");
        throw error;
      }
      const firstOpticalPaintMs=performance.now()-switchStarted;
      await until(()=>win.webContents.executeJavaScript("window.localitfy.getSettings().then(settings=>settings.liquidGlass===true)"),"glass persists in the settings store");
      await win.webContents.executeJavaScript("document.querySelector('.settingsCategoryButton[aria-label=Playback]').click()");
      const speedRange="#settings-playback-listening .ltOpticalRange";
      const speedInput=`document.querySelector('${speedRange} input[type=range], ${speedRange} [role=slider]')`;
      await until(()=>win.webContents.executeJavaScript(`Boolean(${speedInput})`),"optical playback speed control");
      await win.webContents.executeJavaScript(`${speedInput}.focus()`);
      win.webContents.sendInputEvent({type:"keyDown",keyCode:"Home"});
      win.webContents.sendInputEvent({type:"keyUp",keyCode:"Home"});
      await until(()=>win.webContents.executeJavaScript("window.localitfy.getSettings().then(settings=>settings.playbackSpeed===0.75)"),"fractional optical speed persisted");
      await until(()=>win.webContents.executeJavaScript(`document.querySelector('${speedRange}')?.textContent.includes("0.75×")`),"optical speed label retains fractional value and units");
      for(let i=1;i<=5;i++){
        await win.webContents.executeJavaScript(`${speedInput}.focus()`);
        win.webContents.sendInputEvent({type:"keyDown",keyCode:"Right"});
        win.webContents.sendInputEvent({type:"keyUp",keyCode:"Right"});
        await until(()=>win.webContents.executeJavaScript(`window.localitfy.getSettings().then(settings=>Math.abs(settings.playbackSpeed-${0.75+i*0.05})<0.000001)`),"optical speed keyboard step "+i);
      }
      await win.webContents.executeJavaScript("document.querySelector('.settingsCategoryButton[aria-label=Appearance]').click()");
      for(const mode of ["dark","light"]){
        await openView("settings");
        await until(()=>win.webContents.executeJavaScript(`Boolean(document.querySelector('[data-preview-mode="${mode}"]'))`),"glass theme picker");
        await win.webContents.executeJavaScript(`document.querySelector('[data-preview-mode="${mode}"]').closest('button').click()`);
        await until(()=>win.webContents.executeJavaScript(`document.querySelector('[data-preview-mode="${mode}"]')?.closest('button')?.getAttribute('aria-pressed')==='true'`),"glass theme "+mode);
        for(const view of ["settings","home","library","liked","albums","artists","genres","playlists","discover","downloads","analytics"]){
          await openView(view);
          if(view==="discover") await until(()=>win.webContents.executeJavaScript("document.querySelectorAll('section[aria-labelledby=discover-recommended] li').length===4"),"populated Discover recommendations");
          if(mode==="dark"&&view==="library") {
            const palette=await win.webContents.executeJavaScript(`(()=>{
              const app=document.querySelector(".app"), player=document.querySelector(".playerBar"), group=player.querySelector(".ltOpticalTransport");
              const probe=document.createElement("span");probe.style.color="var(--glass-tint)";probe.hidden=true;group.append(probe);
              const attributes=[["data-cover-sync","strong"],["data-ambient","strong"],["data-player-background","coverBlur"]];
              const prior=attributes.map(([name])=>[name,app.getAttribute(name)]);
              const ambient=player.getAttribute("data-ambient"), previous=player.style.getPropertyValue("--cover-average");
              try {
                attributes.forEach(([name,value])=>app.setAttribute(name,value));player.setAttribute("data-ambient","true");
                player.style.setProperty("--cover-average","#b16d36");const warm=getComputedStyle(probe).color;
                player.style.setProperty("--cover-average","#3678b1");const cool=getComputedStyle(probe).color;
                return {warm,cool};
              } finally {
                probe.remove();prior.forEach(([name,value])=>value===null?app.removeAttribute(name):app.setAttribute(name,value));
                ambient===null?player.removeAttribute("data-ambient"):player.setAttribute("data-ambient",ambient);
                previous?player.style.setProperty("--cover-average",previous):player.style.removeProperty("--cover-average");
              }
            })()`);
            assert.notEqual(palette.warm,palette.cool,"transport tint follows artwork palette");
          }
          if(view==="settings") assert.equal(await win.webContents.executeJavaScript("getComputedStyle(document.getElementById('settings-appearance-theme')).animationName"),"none","Glass settings panels render immediately");
          await screenshot(win,`glass-${mode}-${view}`);
          if(mode==="dark"&&view==="library") {
            const bounds=await win.webContents.executeJavaScript("(()=>{const r=document.querySelector('.ltOpticalTransport').getBoundingClientRect();return {x:Math.round(r.left+40),y:Math.round(r.top+4),width:Math.max(1,Math.round(r.width-80)),height:5}})()");
            const band=(await win.webContents.capturePage()).crop(bounds).toBitmap();
            const values=[];
            for(let i=0;i<band.length;i+=4)values.push((band[i]+band[i+1]+band[i+2])/3);
            values.sort((a,b)=>a-b);
            assert.ok(values[Math.floor(values.length/2)]>10,"artwork-aware transport must not render a black capsule");
          }
          if(view==="downloads") {
            for(const [menuKind,selector] of [["tools",".downloadsTools button"],["row",".downloadsRowMenu button"]]) {
              const triggerPoint=await win.webContents.executeJavaScript(`(()=>{
                const trigger=document.querySelector(${JSON.stringify(selector)});
                trigger.scrollIntoView({block:"nearest"});
                const r=trigger.getBoundingClientRect();
                return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};
              })()`);
              win.webContents.sendInputEvent({type:"mouseMove",...triggerPoint});
              win.webContents.sendInputEvent({type:"mouseDown",button:"left",clickCount:1,...triggerPoint});
              win.webContents.sendInputEvent({type:"mouseUp",button:"left",clickCount:1,...triggerPoint});
              await until(()=>win.webContents.executeJavaScript(`(()=>{
                const trigger=document.querySelector(${JSON.stringify(selector)});
                const menu=document.querySelector('.ltOpticalMenu[data-open]:not([data-ending-style])'),item=menu?.querySelector('[role=menuitem]:not([data-disabled])');
                if(!menu||!item||trigger?.getAttribute('aria-expanded')!=='true')return false;
                const list=menu.querySelector('[data-glass-list]'),r=item.getBoundingClientRect(),at=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
                if(!list||menu.hasAttribute('data-glass-off'))return false;
                const listStyle=getComputedStyle(list),menuStyle=getComputedStyle(menu),itemStyle=getComputedStyle(item);
                return Number(menuStyle.getPropertyValue('--glass-out'))>=.99 &&
                  menuStyle.outlineStyle==='none' && itemStyle.outlineStyle==='none' && getComputedStyle(trigger).outlineStyle==='none' &&
                  Number(listStyle.opacity)>.95 && listStyle.clipPath==='none' &&
                  Number(itemStyle.opacity)>.95 && item.contains(at) && (r.width>0&&r.height>0);
              })()`),"settled readable "+menuKind+" menu without decorative outline");
              await screenshot(win,`glass-${mode}-downloads-${menuKind}-menu`);
              win.webContents.sendInputEvent({type:"keyDown",keyCode:"Escape"});
              win.webContents.sendInputEvent({type:"keyUp",keyCode:"Escape"});
              await until(()=>win.webContents.executeJavaScript(`!document.querySelector('.ltOpticalMenu[data-open]') && !Array.from(document.querySelectorAll('.ltOpticalMenu')).some(menu=>menu.getClientRects().length>0) && document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-expanded')!=='true'`),"dismiss download glass menu");
            }
          }
        }
      }
      await openView("home");
      await win.webContents.executeJavaScript("document.querySelector('button[aria-label=\"Customize Home\"]').click()");
      await until(()=>win.webContents.executeJavaScript("Boolean(document.querySelector('.ltOpticalPopoverPanel'))"),"official Home glass popover");
      await screenshot(win,"glass-home-popover");
      await win.webContents.executeJavaScript("Array.from(document.querySelectorAll('[role=dialog] button')).find(button=>button.textContent==='Done').click()");
      await openView("library");
      win.setSize(860,760);
      await until(()=>win.webContents.executeJavaScript("innerWidth<=860"),"compact desktop viewport");
      const transport=await win.webContents.executeJavaScript(`(()=>{
        const group=document.querySelector('.playerBar .ltOpticalTransport');
        const seek=document.querySelector('.progressRow').getBoundingClientRect();
        return {width:group.getBoundingClientRect().width,seek:seek.width,buttons:group.querySelectorAll('button').length};
      })()`);
      assert.ok(transport.width<transport.seek && transport.buttons===5,`compact transport elides empty space: ${JSON.stringify(transport)}`);
      await screenshot(win,"glass-compact-library");
      win.setSize(1280,800);
      await win.webContents.executeJavaScript("document.querySelector('.immersiveEntry').click()");
      await until(()=>win.webContents.executeJavaScript("Boolean(document.querySelector('.immersiveTransport[data-glass-ready]'))"),"immersive optical transport");
      await screenshot(win,"glass-immersive-player");
      await win.webContents.executeJavaScript("document.querySelector('[aria-label=\"Close immersive player\"]').click()");
      const volume=".playerBar .ltOpticalVolume";
      const sliderInput=`document.querySelector('${volume} input[type=range], ${volume} [role=slider]')`;
      await until(()=>win.webContents.executeJavaScript(`Boolean(${sliderInput})`),"official volume slider");
      await win.webContents.executeJavaScript(`${sliderInput}.focus()`);
      win.webContents.sendInputEvent({type:"keyDown",keyCode:"End"});
      win.webContents.sendInputEvent({type:"keyUp",keyCode:"End"});
      await until(()=>win.webContents.executeJavaScript("window.localitfy.getSettings().then(settings=>settings.volume===1)"),"optical volume keyboard commit");
      const track=await win.webContents.executeJavaScript(`(()=>{const {x,y,width,height}=document.querySelector('${volume} [data-slot="slider-track"]').getBoundingClientRect();return {x:Math.round(x+width/2),y:Math.round(y+height/2)}})()`);
      win.webContents.sendInputEvent({type:"mouseDown",button:"left",clickCount:1,...track});
      win.webContents.sendInputEvent({type:"mouseUp",button:"left",clickCount:1,...track});
      await until(()=>win.webContents.executeJavaScript("window.localitfy.getSettings().then(settings=>Math.abs(settings.volume-.5)<.04)"),"optical volume pointer commit");
      win.webContents.sendInputEvent({type:"mouseMove",x:12,y:100});
      const playingAudio="Array.from(document.querySelectorAll('audio')).some(audio=>!audio.paused && audio.currentTime>0)";
      const enabledField="document.querySelector('.app')?.dataset.liquidGlass==='true'";
      const surfaceCount="document.querySelectorAll('[data-glass-host] canvas').length";
      const sample=async enabled=>{
        const label=enabled?"enabled":"disabled";
        await win.webContents.executeJavaScript("document.querySelector('.playerBar .circleButton.main[aria-label=pause]')?.click()");
        await until(()=>win.webContents.executeJavaScript(`!(${playingAudio})`),"idle "+label);
        await sleep(1500);
        const idleStats=await metrics(label+" settled library idle",5);
        const surfaces=await win.webContents.executeJavaScript(surfaceCount);
        await win.webContents.executeJavaScript("document.querySelector('.songButton').click()");
        await until(()=>win.webContents.executeJavaScript(playingAudio),"active glass sample playback");
        await sleep(800);
        const activeStats=await metrics(label+" library playback",5);
        assert.ok(await win.webContents.executeJavaScript(playingAudio),"audio remains active during the visible sample");
        try {
          win.hide();
          assert.equal(win.isVisible(),false,"the benchmark window is hidden");
          if(enabled) await until(()=>win.webContents.executeJavaScript(`${surfaceCount}===0`),"hidden optical surfaces unmount");
          const hiddenStats=await metrics(label+" hidden playback",5);
          assert.ok(await win.webContents.executeJavaScript(playingAudio),"audio remains active while hidden");
          return {surfaces,idleStats,activeStats,hiddenStats};
        } finally {
          win.show();
          win.focus();
        }
      };
      const enabledStats=await sample(true);
      await openView("settings");
      await win.webContents.executeJavaScript(`${toggle}.click()`);
      await until(()=>win.webContents.executeJavaScript("!document.querySelector('.app').dataset.liquidGlass && !document.querySelector('[data-glass-host] canvas')"),"disabling releases mounted glass surfaces");
      await openView("library");
      await until(()=>win.webContents.executeJavaScript("Array.from(window.qaGlassContexts, context=>context.canvas.width===1&&context.canvas.height===1).every(Boolean)"),"retired renderer buffers shrink");
      const contextSizesAfterDisable=await win.webContents.executeJavaScript("Array.from(window.qaGlassContexts, context=>[context.canvas.width,context.canvas.height])");
      assert.ok(contextSizesAfterDisable.length>0 && contextSizesAfterDisable.every(([w,h])=>w===1&&h===1),"shared drawing buffers shrink after disabling");
      // Do not retain old canvas/context references in the memory sample.
      await win.webContents.executeJavaScript("window.qaGlassContexts.clear()");
      const disabledStats=await sample(false);
      await openView("settings");
      await win.webContents.executeJavaScript(`${toggle}.click()`);
      await until(()=>win.webContents.executeJavaScript("window.localitfy.getSettings().then(settings=>settings.liquidGlass===true)"),"re-enabled preference saved");
      await until(()=>win.webContents.executeJavaScript("Boolean(document.querySelector('[data-glass-ready]'))"),"optics return after re-enable");
      await openView("library");
      await until(()=>win.webContents.executeJavaScript("Boolean(document.querySelector('.ltOpticalVolume canvas[data-glass-control-ready]'))"),"separate control renderer ready");
      const lose=async kind=>{
        const result=await win.webContents.executeJavaScript(`(()=>{
          const kind=${JSON.stringify(kind)};
          const context=[...window.qaGlassContexts].find(c=>c.canvas.dataset.glassRenderer===kind&&!c.isContextLost());
          const extension=context?.getExtension("WEBGL_lose_context");
          if(!extension)return false;
          window.qaLostContext=context;
          extension.loseContext();
          return true;
        })()`);
        if(!result)return false;
        await until(()=>win.webContents.executeJavaScript("window.qaLostContext.isContextLost()"),kind+" lost");
        await until(()=>win.webContents.executeJavaScript(`[...window.qaGlassContexts].some(c=>c.canvas.dataset.glassRenderer===${JSON.stringify(kind)}&&c!==window.qaLostContext&&!c.isContextLost())`),kind+" replacement renderer");
        return true;
      };
      const controlCanLose=await lose("controls");
      if(controlCanLose) await until(()=>win.webContents.executeJavaScript("Boolean(document.querySelector('.ltOpticalVolume canvas[data-glass-control-ready]'))"),"Three.js slider recovers after forced loss");
      // Keep a real open form and its focus through loss and recovery.
      await win.webContents.executeJavaScript(`(()=>{const row=document.querySelector('.libraryPage .songRow[data-library-song-id=qa-0]');row.focus();row.dispatchEvent(new KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true,cancelable:true}));})()`);
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.songContextMenu')"),"glass dialog context menu");
      await win.webContents.executeJavaScript("[...document.querySelectorAll('.songContextMenu [role=menuitem]')].find(e=>e.textContent.trim()==='add to playlist').click()");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.playlistPickerModal input[aria-label=\x22New playlist name\x22]')"),"glass dialog open");
      await win.webContents.executeJavaScript(`(()=>{
        window.qaDialog=document.querySelector('.playlistPickerModal');
        window.qaDialogInput=window.qaDialog.querySelector('input[aria-label="New playlist name"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(window.qaDialogInput,'retained draft');
        window.qaDialogInput.dispatchEvent(new Event('input',{bubbles:true}));
        window.qaDialogInput.focus();
      })()`);
      try {
        win.hide();
        await until(()=>win.webContents.executeJavaScript("!window.qaDialog.hasAttribute(\x27data-glass-host\x27)"),"hidden dialog suspends optics");
      } finally {win.show();win.focus();}
      await until(()=>win.webContents.executeJavaScript("window.qaDialog===document.querySelector(\x27.playlistPickerModal\x27) && window.qaDialogInput.value===\x27retained draft\x27 && window.qaDialog.hasAttribute(\x27data-glass-ready\x27)"),"dialog survives hide and restore");
      await win.webContents.executeJavaScript("window.qaDialogInput.focus()");
      const canLose=await lose("core");
      if(canLose) {
        await until(()=>win.webContents.executeJavaScript("Boolean(document.querySelector('.playlistPickerModal[data-glass-ready]'))"),"core renderer recovers while dialog stays open");
        const retained=await win.webContents.executeJavaScript("window.qaDialog===document.querySelector('.playlistPickerModal') && window.qaDialogInput.isConnected && window.qaDialogInput.value==='retained draft' && window.qaDialog.contains(document.activeElement)");
        assert.equal(retained,true,"dialog, unsaved input and focus survive core renderer replacement");
        await screenshot(win,"glass-dialog-after-context-loss");
      }
      await win.webContents.executeJavaScript("document.querySelector('.playlistPickerModal').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
      await until(()=>win.webContents.executeJavaScript("!document.querySelector('.playlistPickerModal')"),"recovered dialog closes");
      win.reload();
      await until(()=>win.webContents.executeJavaScript(enabledField).catch(()=>false),"appearance survives renderer reload");
      fs.writeFileSync(path.join(output,"glass-runtime.json"),JSON.stringify({firstOpticalPaintMs,beforeEnable,enabledStats,disabledStats,contextSizesAfterDisable,contextRecovery:canLose?"passed":"extension unavailable",controlsRecovery:controlCanLose?"passed":"extension unavailable"},null,2));
      clearTimeout(watchdog);server.close();app.exit(0);
      return;
    }
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('.app').dataset.sidebarBehavior"), "slim", "fresh installs use collapsed navigation");
    const originalMinSize=win.getMinimumSize();
    await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=library]').click()");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.libraryPage .songRow[data-library-song-id=qa-0]')"),"playlist picker fixture");
    await win.webContents.executeJavaScript(`(()=>{const row=document.querySelector('.libraryPage .songRow[data-library-song-id=qa-0]');row.focus();row.dispatchEvent(new KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true,cancelable:true}));})()`);
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.songContextMenu')"),"playlist picker context menu");
    await win.webContents.executeJavaScript(`[...document.querySelectorAll('.songContextMenu [role=menuitem]')].find(e=>e.textContent.trim()==='add to playlist').click()`);
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.playlistPickerModal .playlistPickerItem')"),"playlist picker visible");
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('.playlistPickerModal').getAttribute('aria-label')"),"Add song to playlist");
    if(!historicalBaseline) {
      const backdrop=await win.webContents.executeJavaScript(`(()=>{
        const wrap=document.querySelector(".playlistPickerWrap");
        return {blur:getComputedStyle(wrap).backdropFilter,quiet:wrap.closest(".app").dataset.platform==="linux" || matchMedia("(prefers-reduced-transparency: reduce)").matches};
      })()`);
      if(backdrop.quiet) assert.equal(backdrop.blur,"none","keep the low-transparency or Linux fallback");
      else assert.match(backdrop.blur,/blur\(22px\)/,"the built modal uses the standard backdrop-filter");
    }
    win.setMinimumSize(320,320);
    for(const [width,height] of [[480,320],[390,844],[1280,800]]) {
      win.setSize(width,height);
      await until(()=>win.webContents.executeJavaScript(`innerWidth===${width} && innerHeight===${height}`),"playlist picker viewport "+width+"x"+height,5000);
      const geometry=await win.webContents.executeJavaScript(`(()=>{
        const modal=document.querySelector('.playlistPickerModal'), list=modal.querySelector('.playlistPickerList'), button=modal.querySelector('.playlistPickerCreate button');
        list.scrollIntoView({block:'nearest'}); const listRect=list.getBoundingClientRect();
        button.scrollIntoView({block:'nearest'});const rect=button.getBoundingClientRect(), clip=modal.getBoundingClientRect();
        const wrap = modal.closest('.playlistPickerWrap'), bounds = wrap.getBoundingClientRect(), css = getComputedStyle(wrap);
        return {fitsInsets:Math.abs(bounds.top - parseFloat(css.top)) <= 1 && Math.abs(bounds.bottom - (innerHeight - parseFloat(css.bottom))) <= 1,listHeight:listRect.height,reachable:rect.top>=clip.top-1&&rect.bottom<=clip.bottom+1&&rect.bottom<=innerHeight+1&&rect.left>=0&&rect.right<=innerWidth+1,artwork:list.querySelector('.playlistPickerCollage').getBoundingClientRect().width};
      })()`);
      assert.ok(geometry.fitsInsets&&geometry.listHeight>=60&&geometry.reachable&&geometry.artwork<=50,"playlist picker geometry "+JSON.stringify(geometry));
    }
    await win.webContents.executeJavaScript(`(()=>{const input=document.querySelector('.playlistPickerModal input[type=search]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"no matching qa playlist 123");input.dispatchEvent(new Event("input",{bubbles:true}));})()`);
    await until(()=>win.webContents.executeJavaScript("document.querySelector('.playlistPickerModal').textContent.includes('No matching playlists')"),"playlist picker search");
    await win.webContents.executeJavaScript("document.querySelector('.playlistPickerModal').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
    await until(()=>win.webContents.executeJavaScript("!document.querySelector('.playlistPickerModal')"),"playlist picker Escape");
    win.setMinimumSize(...originalMinSize);
    await win.webContents.executeJavaScript("document.querySelector('.librarySectionNav [data-library-section=playlists]').click()");
    await until(()=>win.webContents.executeJavaScript("[...document.querySelectorAll('.playlistToolbar button')].some(e=>e.textContent.trim()==='Smart playlist')"),"smart playlist action");
    await win.webContents.executeJavaScript("[...document.querySelectorAll('.playlistToolbar button')].find(e=>e.textContent.trim()==='Smart playlist').click()");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.smartPlaylistComposer input[aria-label=\"Playlist name\"]')"),"smart playlist composer");
    await win.webContents.executeJavaScript(`(()=>{const input=document.querySelector('.smartPlaylistComposer input[aria-label="Playlist name"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"qa smart playlist");input.dispatchEvent(new Event("input",{bubbles:true}));})()`);
    await until(()=>win.webContents.executeJavaScript("document.querySelector('.smartPlaylistComposer .playlistComposerCount strong')?.textContent==='1 song'"),"smart playlist preview");
    await win.webContents.executeJavaScript("document.querySelector('.smartPlaylistComposer button[type=submit]').click()");
    await until(()=>win.webContents.executeJavaScript("!document.querySelector('.smartPlaylistComposer') && document.querySelector('.playlistDetailPage .collectionHero')?.textContent.includes('qa smart playlist')"),"smart playlist saved and opened");
    const savedSmart=await win.webContents.executeJavaScript("window.localitfy.getPlaylists().then(items=>items.find(item=>item.name==='qa smart playlist'))");
    assert.equal(savedSmart.rules.rules[0].field,"liked");
    assert.deepEqual(savedSmart.songIds,["qa-0"]);
    await win.webContents.executeJavaScript("document.querySelector('.playlistDetailPage [aria-label=\"edit rules\"]').click()");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.smartPlaylistComposer')"),"edit saved smart rules");
    await win.webContents.executeJavaScript(`(()=>{const input=document.querySelector('.smartPlaylistComposer input[aria-label="Song limit"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"1");input.dispatchEvent(new Event("input",{bubbles:true}));})()`);
    await win.webContents.executeJavaScript("document.querySelector('.smartPlaylistComposer button[type=submit]').click()");
    await until(()=>win.webContents.executeJavaScript("!document.querySelector('.smartPlaylistComposer')"),"smart playlist rule edit committed");
    assert.equal(await win.webContents.executeJavaScript("window.localitfy.getPlaylists().then(items=>items.find(item=>item.name==='qa smart playlist').rules.limit)"),1);
    await win.webContents.executeJavaScript("(()=>{const original=window.confirm;window.confirm=()=>false;try{document.querySelector('.playlistDetailPage .playlistManageActions button.danger').click()}finally{window.confirm=original}})()");
    assert.equal(await win.webContents.executeJavaScript("!!document.querySelector('.playlistDetailPage .collectionHero')"),true,"cancelled playlist deletion keeps page open");
    await win.webContents.executeJavaScript("(()=>{const original=window.confirm;window.confirm=()=>true;try{document.querySelector('.playlistDetailPage .playlistManageActions button.danger').click()}finally{window.confirm=original}})()");
    await until(()=>win.webContents.executeJavaScript("window.localitfy.getPlaylists().then(items=>!items.some(item=>item.name==='qa smart playlist'))"),"remove fixture smart playlist");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.playlistToolbar')"),"committed removal returns to playlists");
    await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=home]').click()");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.homeStartButton')"),"return home after picker");
    async function assertShellChrome() {
      const chrome=await win.webContents.executeJavaScript(`(()=>{
        const app=document.querySelector('.app'), sidebar=app.querySelector('.sidebar');
        const style=el=>getComputedStyle(el);
        const rect=el=>el.getBoundingClientRect();
        const buttons=[...sidebar.querySelectorAll('.navItem')].filter(el=>rect(el).width>0);
        const rgba=color=>{
          const canvas=document.createElement('canvas'); canvas.width=canvas.height=1;
          const ctx=canvas.getContext('2d'); ctx.fillStyle=color; ctx.fillRect(0,0,1,1);
          return [...ctx.getImageData(0,0,1,1).data];
        };
        const play=app.querySelector('.playerBar .circleButton.main');
        const playIcon=play?.querySelector('svg');
        const homePlay=app.querySelector('.homeStartButton');
        const home=sidebar.querySelector('[data-nav-id="home"]'), pinned=sidebar.querySelector('.sidebarPinnedNav [data-nav-id="settings"]');
        const scroll=sidebar.querySelector('.sidebarNavGroupsV467');
        const prev=app.querySelector('.playerBar button[aria-label="previous song"] svg');
        const panel=app.querySelector('.settingsPanelCard');
        const inside=(el,box)=>!!el&&rect(el).top>=rect(box).top-1&&rect(el).bottom<=rect(box).bottom+1;
        return {
          theme:app.dataset.theme,
          retired:!!sidebar.querySelector('[data-nav-id="liked"]'),
          albumsVisible:!!sidebar.querySelector('[data-nav-id="albums"]'),
          pinned:inside(pinned,sidebar),
          importVisible:inside(sidebar.querySelector('.importMainAction'),sidebar),
          sidebarClearOfPlayer:rect(sidebar).bottom<=rect(app.querySelector('.playerBar')).top+1,
          homeVisible:inside(home,scroll),
          prev:prev?rgba(style(prev).color):null,
          panel:panel?rgba(style(panel).backgroundColor):null,
          rail:rgba(style(sidebar).backgroundColor),
          play:play?rgba(style(play).backgroundColor):null,
          playIcon:playIcon?rgba(style(playIcon).color):null,
          homePlay:homePlay?rgba(style(homePlay).backgroundColor):null,
          mode:app.dataset.sidebarBehavior,
          width:rect(sidebar).width,
          title:style(app.querySelector('.titleBar')).backgroundColor,
          titleImage:style(app.querySelector('.titleBar')).backgroundImage,
          titleControls:[...app.querySelectorAll('.titleBar .titleHistoryNav,.titleBar .windowButtons')].map(e=>style(e).backgroundColor),
          sameGroupGaps:[...scroll.querySelectorAll('.navGroupedV467')].flatMap(group=>{
            const rows=[...group.querySelectorAll('.navItem')];
            return rows.slice(1).map((row,i)=>rect(row).top-rect(rows[i]).bottom);
          }),
          groupGap:(()=>{const groups=[...scroll.querySelectorAll('.sidebarNavGroupV467')];return groups.length>1?rect(groups[1]).top-rect(groups[0]).bottom:0})(),
          player:style(app.querySelector('.playerBar')).backgroundColor,
          clipped:buttons.some(el=>rect(el).left<rect(sidebar).left-1||rect(el).right>rect(sidebar).right+1)
        };
      })()`);
      assert.equal(chrome.mode,"slim");
      assert.equal(chrome.retired,false,"retired sidebar destinations");
       assert.equal(chrome.albumsVisible,true,"Albums must be available by default");
      assert.ok(chrome.pinned&&chrome.homeVisible&&chrome.importVisible,"Settings, Home and Import must remain visible: "+JSON.stringify(chrome));
      assert.ok(chrome.sidebarClearOfPlayer,"sidebar must end above the full-width playback bar: "+JSON.stringify(chrome));
      if(chrome.theme==="light"){
        if(chrome.prev)assert.ok(Math.max(...chrome.prev.slice(0,3))<170,"light-mode previous glyph must not be white");
        if(chrome.panel)assert.ok(chrome.panel[3]<72||Math.min(...chrome.panel.slice(0,3))>=180,"light-mode settings panel must use a light or softly translucent fill");
      }
      assert.ok(chrome.width>=48&&chrome.width<=88&&!chrome.clipped,"compact sidebar must contain its buttons: "+JSON.stringify(chrome));
      assert.ok(chrome.rail[3]>0&&chrome.rail[3]<=26,"sidebar must be a subtle translucent surface: "+JSON.stringify(chrome));
      const fill=chrome.theme==="light"?[24,24,27,255]:[255,255,255,255];
      const ink=chrome.theme==="light"?[255,255,255,255]:[0,0,0,255];
      assert.deepEqual(chrome.play,fill,"main playback button follows the active monochrome theme");
      assert.deepEqual(chrome.playIcon,ink,"playback glyph contrasts with its button");
      if(chrome.homePlay)assert.deepEqual(chrome.homePlay,fill,"Home primary button follows the theme");
      assert.equal(chrome.title,"rgba(0, 0, 0, 0)","title bar must be transparent");
      assert.equal(chrome.titleImage,"none","title bar must not paint a gradient");
      assert.ok(chrome.titleControls.every(color=>color==="rgba(0, 0, 0, 0)"),"title controls must not have filled containers");
      assert.ok(chrome.sameGroupGaps.every(gap=>gap>=-1&&gap<=12),"navigation rows must not stretch apart: "+JSON.stringify(chrome));
      assert.ok(chrome.groupGap>=-1&&chrome.groupGap<=12,"navigation groups must not stretch apart: "+JSON.stringify(chrome));
      assert.equal(chrome.player,"rgba(0, 0, 0, 0)","ambient player bar must be transparent");
    }
    await assertShellChrome();
    await screenshot(win,"desktop-home");
    await sleep(2000); // Let initial artwork and layout work settle before the idle sample.
    const idle=await metrics("desktop idle");
    // Exercise actual rendered library navigation and playback.
    const libraryNavigationStart=performance.now();
    const clicked=await win.webContents.executeJavaScript("(()=>{const b=document.querySelector('.sidebar [data-nav-id=library]');if(!b)return false;b.click();return true})()");
    assert.ok(clicked,"library navigation missing");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.sidebar [data-nav-id=library].active') && !!document.querySelector('.songButton')").catch(()=>false),"library tracks",35000,16);
    const libraryNavigationMs=performance.now()-libraryNavigationStart;
    await screenshot(win,"desktop-library");
    // Albums is a first-class destination, not merely a sidebar link.
    const albumNavigation=await win.webContents.executeJavaScript("(()=>{const button=document.querySelector('.sidebar [data-nav-id=albums]');if(!button)return false;button.click();return true})()");
    assert.ok(albumNavigation,"Albums sidebar destination must be clickable");
    await until(()=>win.webContents.executeJavaScript("document.querySelectorAll('.albumsPageV318 .albumCardV318').length>=3 && !document.querySelector('.appCrashBoundary')").catch(()=>false),"tagged album shelf",35000,16);
    await screenshot(win,"desktop-albums");
    const openAlbum=await win.webContents.executeJavaScript("(()=>{const button=document.querySelector('.albumCardV318 .mediaCardOpen');if(!button)return false;button.click();return true})()");
    assert.ok(openAlbum,"Album artwork must open its detail page");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('section[data-page-section=album] .collectionHero') && !!document.querySelector('section[data-page-section=album] .trackList .trackRow') && !document.querySelector('.appCrashBoundary')").catch(()=>false),"album detail with tracks",35000,16);
    assert.equal(await win.webContents.executeJavaScript("Boolean(document.querySelector('section[data-page-section=album]')?.textContent.match(/more by various artists/i))"),false,"compilation albums must not recommend unrelated records as the same artist");
    await screenshot(win,"desktop-album-detail");
    await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=library]').click()");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.songButton') && !document.querySelector('.appCrashBoundary')").catch(()=>false),"return from album to library",35000,16);
    const playbackStart=performance.now();
    await win.webContents.executeJavaScript("document.querySelector('.songButton').click()");
    await until(()=>win.webContents.executeJavaScript("[...document.querySelectorAll('audio')].some(a=>!a.paused&&a.currentTime>0)").catch(()=>false),"audio playing",35000,16);
    const playbackStartMs=performance.now()-playbackStart;
    // Focus changes must not reload, seek or pause a healthy audio element.
    await win.webContents.executeJavaScript(`(()=>{const audio=document.querySelector('audio');const q={start:audio.currentTime,src:audio.src,events:[]};window.qaFocusAudio=q;for(const type of ['pause','seeking','loadstart']) audio.addEventListener(type,()=>q.events.push(type),{once:true});window.dispatchEvent(new Event('blur'));})()`);
    win.blur();
    await sleep(300);
    win.focus();
    await win.webContents.executeJavaScript("window.dispatchEvent(new Event('focus'))");
    await sleep(700);
    const focusAudio=await win.webContents.executeJavaScript(`(()=>{const a=document.querySelector('audio'), q=window.qaFocusAudio;return {events:q.events,paused:a.paused,sameSource:a.src===q.src,advanced:a.currentTime-q.start}})()`);
    assert.ok(!focusAudio.paused && focusAudio.sameSource && focusAudio.advanced>0.3 && focusAudio.events.length===0,"focus interrupted playback: "+JSON.stringify(focusAudio));
    await screenshot(win,"desktop-playing");
    assert.equal(await win.webContents.executeJavaScript("typeof window.localitfy.onWatchedFoldersChange"), "function", "current preload exposes watched-folder events");
    assert.equal(await win.webContents.executeJavaScript("document.querySelector(\".app\")?.dataset.appVersion"), version, "renderer version matches package");
    const playing=await metrics("desktop playback",3);
    const beforeHidden=await win.webContents.executeJavaScript("(()=>{const a=document.querySelector('audio');return {src:a.src,time:a.currentTime}})()");
    let hiddenPlayback, hiddenAudio;
    let syntheticBackgroundCss = false;
    let backgroundAnimationsPaused = false;
    const baselineProfile = String(process.env.LOCALTIFY_QA_OUTPUT || "").replaceAll("\\", "/").includes("/desktop-baseline");
    try {
      win.hide();
      assert.equal(win.isVisible(),false,"the Electron window is actually hidden");
      // Offscreen Xvfb does not consistently deliver Chromium's visibility/blur
      // signals after BrowserWindow.hide(). When absent, activate only the
      // production background CSS class for this controlled resource sample.
      const backgroundCss = await win.webContents.executeJavaScript(
        "document.body.classList.contains('localtifyWindowBackgrounded') || document.body.classList.contains('localtifyBackgroundMode')");
      if (!backgroundCss) {
        syntheticBackgroundCss = true;
        await win.webContents.executeJavaScript("document.body.classList.add('localtifyWindowBackgrounded')");
      }
      // A pseudo-element without generated content may report the default
      // animation-play-state even when the corresponding CSS rule is correct.
      // Test a real descendant with an inline running state instead.
      backgroundAnimationsPaused = await win.webContents.executeJavaScript(`(()=>{
        const root=document.querySelector('.app');
        const probe=document.createElement('span');
        probe.style.animationPlayState='running';
        root.appendChild(probe);
        const paused=getComputedStyle(probe).animationPlayState==='paused';
        probe.remove();
        return paused;
      })()`);
      // The same harness also benchmarks an older main-branch worktree that
      // predates the performance policy; it must not require the new rule.
      if (!baselineProfile) assert.equal(backgroundAnimationsPaused,true,
        "candidate must pause decorative animations when its window is hidden");
      hiddenPlayback=await metrics("desktop hidden playback",3);
      hiddenAudio=await win.webContents.executeJavaScript(
        "(()=>{const a=document.querySelector('audio');return {src:a.src,time:a.currentTime,paused:a.paused,documentHidden:document.hidden,backgroundCssActive:document.body.classList.contains('localtifyWindowBackgrounded')||document.body.classList.contains('localtifyBackgroundMode')}})()");
    } finally {
      if (syntheticBackgroundCss) await win.webContents.executeJavaScript(
        "document.body.classList.remove('localtifyWindowBackgrounded')").catch(()=>undefined);
      win.show(); win.focus();
    }
    const hiddenPlaybackObservation={documentHidden:hiddenAudio.documentHidden,
      backgroundCssActive:hiddenAudio.backgroundCssActive,
      backgroundCssSimulated:syntheticBackgroundCss,
      backgroundAnimationsPaused, baselineProfile,
      browserWindowHidden:true,
      sameSource:hiddenAudio.src===beforeHidden.src,
      advancedSeconds:hiddenAudio.time-beforeHidden.time,paused:hiddenAudio.paused};
    await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=home]').click()");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.homeFeatureCover') && document.querySelector('.app').dataset.workspaceArtwork==='on'").catch(()=>false),"artwork-led Home");
    async function homeGeometry(width,height) {
      win.setSize(width,height);
      await until(()=>win.getSize()[0]===width && win.webContents.executeJavaScript("window.innerWidth").then(actual=>actual===width),"requested viewport "+width,5000);
      const state=await win.webContents.executeJavaScript(`(()=>{
        const page=document.querySelector('.homePage');
        const atmosphere=document.querySelector('.app');
        const artist=page.querySelector('.homeReleaseRail .mediaCardCover');
        const rail=page.querySelector('.homeReleaseRail');
        artist?.scrollIntoView({block:'center'});
        const rect=e=>{const r=e?.getBoundingClientRect();return r?{x:r.x,right:r.right,width:r.width,height:r.height}:null};
        const shelves=[...page.querySelectorAll('.homeReleaseRail')];
        return {viewport:window.innerWidth,page:rect(page),atmosphere:rect(atmosphere),artist:rect(artist),rail:rail?{width:rail.clientWidth,scrollWidth:rail.scrollWidth}:null,hidden:shelves.every(e=>getComputedStyle(e).scrollbarWidth==='none')};
      })()`);
      assert.equal(state.viewport,width,"actual renderer viewport");
      assert.ok(state.artist&&state.artist.width>=64&&Math.abs(state.artist.width-state.artist.height)<=3,"song artwork collapsed at "+width+": "+JSON.stringify(state));
      assert.ok(state.atmosphere&&state.atmosphere.x<=state.page.x&&state.atmosphere.right>=state.page.right-3,"ambient image should reach Home boundaries: "+JSON.stringify(state));
      assert.ok(state.hidden,"artwork shelves should not expose scrollbars");
      if(state.rail&&state.rail.scrollWidth>state.rail.width+10){
        const moved=await win.webContents.executeJavaScript("(()=>{const rail=document.querySelector('.homeReleaseRail');rail.scrollTo({left:Math.min(rail.scrollWidth-rail.clientWidth,180),behavior:'instant'});return rail.scrollLeft>0})()");
        assert.ok(moved,"hidden scrollbars must not prevent horizontal scrolling");
      }
      await win.webContents.executeJavaScript("document.querySelector('.homeFeatureCover').scrollIntoView({block:'start'})");
      await screenshot(win,"home-"+width);
      return state;
    }
    const layouts=[];
    for(const [width,height] of [[1280,800],[1920,1080],[860,760]])layouts.push(await homeGeometry(width,height));
    win.setSize(1280,800);
    const listenBackground = await win.webContents.executeJavaScript("getComputedStyle(document.querySelector('.homeListenGrid')).backgroundColor");
    assert.equal(listenBackground, "rgba(0, 0, 0, 0)", "Listen Now must not paint a separate container");
    const previous=await win.webContents.executeJavaScript("document.querySelector('.homeFeatureCover').dataset.coverTitle");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.workspaceArtworkBackdrop .artworkBackdropLayer[data-visible=true] img')"),"decoded shell artwork");
    const homeArtwork = await win.webContents.executeJavaScript("document.querySelector('.workspaceArtworkBackdrop .artworkBackdropLayer[data-visible=true] img').src");
    const shellArtworkGeometry = await win.webContents.executeJavaScript(`(()=>{
      const root=document.querySelector('.app'), backdrop=document.querySelector('.workspaceArtworkBackdrop');
      const cover=backdrop.querySelector('.artworkBackdropLayer[data-visible=true] .artworkBackdropCover');
      const img=cover.querySelector('img'), r=root.getBoundingClientRect(), b=backdrop.getBoundingClientRect(), css=getComputedStyle(cover);
      return {width:b.width,height:b.height,rootWidth:r.width,rootHeight:r.height,blur:css.filter,opacity:Number(getComputedStyle(backdrop.querySelector('.artworkBackdropStack')).opacity),loaded:img.complete&&img.naturalWidth>0,raster:cover.parentElement.dataset.raster==='true',naturalWidth:img.naturalWidth,naturalHeight:img.naturalHeight};
    })()`);
    assert.ok(shellArtworkGeometry.loaded&&shellArtworkGeometry.width>=shellArtworkGeometry.rootWidth-2&&shellArtworkGeometry.height>=shellArtworkGeometry.rootHeight-2&&(shellArtworkGeometry.raster?shellArtworkGeometry.naturalWidth===32&&shellArtworkGeometry.naturalHeight===32&&shellArtworkGeometry.blur==='none':shellArtworkGeometry.blur.includes('blur(64px)'))&&shellArtworkGeometry.opacity>0&&shellArtworkGeometry.opacity<=.27,"shell uses decoded bounded cover imagery: "+JSON.stringify(shellArtworkGeometry));
    await win.webContents.executeJavaScript("document.querySelector('.playerBar button[aria-label=\\\"next song\\\"]').click()");
    await until(()=>win.webContents.executeJavaScript("document.querySelector('.homeFeatureCover')?.dataset.coverTitle").then(title=>title&&title!==previous).catch(()=>false),"next track");
    const samples=[];
    for(let index=0;index<8;index++){samples.push(await win.webContents.executeJavaScript("document.querySelectorAll('.workspaceArtworkBackdrop .artworkBackdropLayer').length"));await sleep(100);}
    assert.ok(samples.every(n=>n<=2),"ambient transition must keep at most two artwork layers");
    await until(()=>win.webContents.executeJavaScript("document.querySelector('.workspaceArtworkBackdrop .artworkBackdropLayer[data-visible=true] img')?.src").catch(()=>false),"settled artwork transition",5000);
    await until(()=>win.webContents.executeJavaScript("document.querySelector('.workspaceArtworkBackdrop .artworkBackdropLayer[data-visible=true] img')?.src").then(src=>src&&src!==homeArtwork),"track cover drives shell");
    const playingArtwork = await win.webContents.executeJavaScript("document.querySelector('.workspaceArtworkBackdrop .artworkBackdropLayer[data-visible=true] img').src");
    await screenshot(win,"home-next-track");
    await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=settings]').click()");
    await until(()=>win.webContents.executeJavaScript("document.querySelectorAll('.settingsModeButton').length===2 && document.querySelector('.app').dataset.workspaceArtwork==='on'").catch(()=>false),"appearance controls");
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('.workspaceArtworkBackdrop .artworkBackdropLayer[data-visible=true] img')?.src"),playingArtwork,"navigation preserves active cover");
    const discoverTracks=["Paper Boats","Night Bus","Blue Hour","Soft Focus","Rain Garden","Silver Line"].map((title,index)=>({title,artist:"Fixture Artist",url:"https://www.last.fm/music/Fixture+Artist",...(index===1||index===2?{coverUrl:"https://lh3.googleusercontent.com/qa"+title.replace(/[^a-zA-Z0-9]/g,"")+"=w256-h256-l90-rj"}:{})}));
    let firstRecommendation=true, completedRecommendation=false;
    const artworkCalls=new Map();
    const fixtureImage=nativeImage.createFromPath(songs[0].coverPath).toDataURL();
    ipcMain.removeHandler("discover:get");
    ipcMain.handle("discover:get",async(event,payload)=>{
      assert.equal(event.sender,win.webContents);
      if(payload?.configuration)return {status:"configuration",lastfmSource:"missing"};
      if(payload?.artwork){
        const query=payload.artwork,key=query.title+":"+Boolean(query.fallback);
        artworkCalls.set(key,(artworkCalls.get(key)||0)+1);
        if(query.title==="Paper Boats"&&!query.fallback){await sleep(120);return {status:"artwork"};}
        if(query.fallback)await sleep(160);
        return {status:"artwork",coverUrl:"https://lh3.googleusercontent.com/qa"+query.title.replace(/[^a-zA-Z0-9]/g,"")+"=w256-h256-l90-rj"};
      }
      const result=tracks=>({status:"ready",generatedAt:Date.now(),seeds:["Test Artist"],tracks:[],artists:[{name:"Fixture Artist",url:discoverTracks[0].url,because:["Test Artist"],seedCount:1,topTracks:tracks}]});
      if(payload?.progress&&firstRecommendation){firstRecommendation=false;return {...result(discoverTracks.slice(0,3)),partial:true};}
      if(!completedRecommendation){
        await until(()=>win.webContents.executeJavaScript("document.querySelectorAll('section[aria-labelledby=discover-recommended] img[data-ready=true]').length>=2"),"early catalog-supplied images before final recommendation reply",5000,25);
        assert.ok(!slowPeekCompleted,"catalog images decoded while the slow disk lookup is still pending");
        completedRecommendation=true;
      }
      return result(discoverTracks);
    });
    ipcMain.removeHandler("covers:resolve-remote");
    let slowPeekCompleted=false, directImageRequests=0;
    const directFixture="https://lh3.googleusercontent.com/qaNightBus=w256-h256-l90-rj";
    session.defaultSession.webRequest.onBeforeRequest((details,callback)=>{
      if(details.url===directFixture){directImageRequests++;return callback({redirectURL:"http://localhost:5173/qa-discover-cover.png"});}
      callback({cancel:/^https?:/i.test(details.url)&&!/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::|\/)/i.test(details.url)});
    });
    ipcMain.handle("covers:resolve-remote",async(event,url,cacheOnly)=>{
      assert.equal(event.sender,win.webContents);
      assert.equal(cacheOnly,true,"renderer must never trigger a competing download");
      if(url===directFixture){await sleep(500);slowPeekCompleted=true;}
      return {url:fixtureImage,cacheTtlMs:30000};
    });
    for(const mode of ["light","dark"]){
      await win.webContents.executeJavaScript(`document.querySelector('.settingsModeButton:has([data-preview-mode="${mode}"])').click()`);
      // Compare the actual resolved color, not the spelling of a minified CSS token
      // (#000 and #000000 are identical). Also verify the selected control.
      await until(()=>win.webContents.executeJavaScript(`(()=>{
        const root=document.querySelector('.app');
        const mode=${JSON.stringify(mode)};
        const button=document.querySelector('.settingsModeButton:has([data-preview-mode="'+mode+'"])');
        if(!root||root.dataset.theme!==mode||button?.getAttribute('aria-pressed')!=='true')return false;
        const probe=document.createElement('span');
        probe.style.backgroundColor='var(--lt-bg)';
        root.appendChild(probe);
        const actual=getComputedStyle(probe).backgroundColor;
        probe.remove();
        return actual===(mode==='light'?'rgb(245, 245, 247)':'rgb(0, 0, 0)');
      })()`).catch(()=>false),"apply "+mode);
      await assertShellChrome();
      await screenshot(win,"settings-"+mode);
      await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=library]').click()");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.librarySectionNav') && document.querySelector('.app').dataset.workspaceArtwork==='on'").catch(()=>false),"library "+mode);
      if(!historicalBaseline) {
        // Check the bundled cascade: the shell stylesheet loads after App.css.
        const coverMotion=await win.webContents.executeJavaScript(`(()=>{
          const cover=document.querySelector(".libraryPage .songArt.coverAura");
          if(!cover)return null;
          const img=new Image();img.className="coverImage";cover.appendChild(img);
          try {
            const reduced=matchMedia("(prefers-reduced-motion: reduce)").matches || !!img.closest('.app.reducedMotion,.app[data-motion-level="reduced"]');
            const css=getComputedStyle(img),properties=css.transitionProperty.split(",").map(v=>v.trim());
            const durations=()=>css.transitionDuration.split(",").map(v=>Math.round(parseFloat(v)*(v.trim().endsWith("ms")?1:1000)*1000)/1000);
            const initial=durations();
            img.classList.add("coverImageInstant");
            return {reduced,properties,initial,swap:durations()};
          } finally {img.remove();}
        })()`);
        assert.ok(coverMotion,"library cover is mounted");
        assert.deepEqual(coverMotion.properties,["transform","filter","opacity"],"shell must preserve the cover fade");
        if(coverMotion.reduced) {
          assert.ok([...coverMotion.initial,...coverMotion.swap].every(ms=>ms<1),"reduced motion suppresses cover transitions");
        } else {
          assert.deepEqual(coverMotion.initial,[260,260,220],"first cover fades in");
          assert.deepEqual(coverMotion.swap,[260,260,0],"ready artwork swaps without an opacity gap");
        }
      }
      await screenshot(win,"library-"+mode);
      const selectionBefore = await win.webContents.executeJavaScript("document.querySelector('.playerMeta strong')?.textContent");
      await win.webContents.executeJavaScript("[...document.querySelectorAll('.libraryAction')].find(b=>b.textContent==='Select tracks').click()");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.librarySelectionTools') && !!document.querySelector('.songButton[aria-pressed=false]')"),"library selection "+mode);
      await win.webContents.executeJavaScript("document.querySelector('.songButton[aria-pressed=false]').click()");
      await until(()=>win.webContents.executeJavaScript("document.querySelector('.librarySelectionTools .pageHeaderCount').textContent.includes('1 selected')"),"select without playback "+mode);
      assert.equal(await win.webContents.executeJavaScript("document.querySelector('.playerMeta strong')?.textContent"),selectionBefore,"selection must not change playback");
      await win.webContents.executeJavaScript("[...document.querySelectorAll('.libraryAction')].find(b=>b.textContent==='Done').click()");
      await win.webContents.executeJavaScript("document.querySelector('.librarySort').click()");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.arcDropdownMenu.ltOverlaySurface')").catch(()=>false),"shared menu surface "+mode);
      const menuSkin=await win.webContents.executeJavaScript(`(()=>{
        const root=document.querySelector('.app'),menu=document.querySelector('.arcDropdownMenu');
        const probe=document.createElement('span');probe.style.backgroundColor='var(--lt-glass-background)';root.appendChild(probe);
        const expected=getComputedStyle(probe).backgroundColor;probe.remove();
        return {actual:getComputedStyle(menu).backgroundColor,expected,blur:getComputedStyle(menu).backdropFilter};
      })()`);
      assert.equal(menuSkin.actual,menuSkin.expected,"portal follows the active theme's glass token");
      assert.notEqual(menuSkin.blur,"none","glass surface has its shared blur");
      await win.webContents.executeJavaScript("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'t',bubbles:true}))");
      assert.match(await win.webContents.executeJavaScript("document.activeElement.textContent"),/title/i,"typeahead moves keyboard focus");
      await win.webContents.executeJavaScript("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
      await until(()=>win.webContents.executeJavaScript("!document.querySelector('.arcDropdownMenu') && document.activeElement.classList.contains('librarySort')").catch(()=>false),"dropdown restores focus "+mode);
      await win.webContents.executeJavaScript("document.querySelector('.librarySectionNav [data-library-section=liked]').click()");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.libraryPageLiked')").catch(()=>false),"liked songs "+mode);
      await screenshot(win,"liked-"+mode);
      const unlikeForEmpty = await win.webContents.executeJavaScript("(()=>{const button=document.querySelector('.libraryPageLiked .songRow .likeActionV443');if(!button)return false;button.click();return true})()");
      assert.ok(unlikeForEmpty,"Liked must allow removing the last saved song");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.libraryPageLiked .libraryLikedEmpty')"),"Liked empty state "+mode,5000);
      await screenshot(win,"liked-empty-"+mode);
      const browseFromEmpty = await win.webContents.executeJavaScript("(()=>{const button=document.querySelector('.libraryLikedBrowse');if(!button)return false;button.click();return true})()");
      assert.ok(browseFromEmpty,"Liked empty state must offer library navigation");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.libraryPage:not(.libraryPageLiked) .songRow[data-library-song-id=qa-0]')"),"back to songs from Liked "+mode,5000);
      await win.webContents.executeJavaScript("document.querySelector('.libraryPage .songRow[data-library-song-id=qa-0] .likeActionV443').click()");
      await until(()=>win.webContents.executeJavaScript("document.querySelector('.libraryPage .songRow[data-library-song-id=qa-0] .likeActionV443')?.getAttribute('aria-pressed')==='true'"),"restore liked song "+mode,5000);
      await win.webContents.executeJavaScript("document.querySelector('.librarySectionNav [data-library-section=liked]').click()");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.libraryPageLiked .songRow')"),"Liked restores track "+mode,5000);
      await win.webContents.executeJavaScript(`(()=>{const e=document.querySelector('.librarySearch');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(e,"no matching fixture");e.dispatchEvent(new Event("input",{bubbles:true}));})()`);
      await until(()=>win.webContents.executeJavaScript("document.querySelector('.libraryPageLiked')?.textContent.includes('No songs found')"),"liked search empty "+mode);
      await win.webContents.executeJavaScript("[...document.querySelectorAll('.libraryPageLiked button')].find(b=>b.textContent==='clear search').click()");
      await win.webContents.executeJavaScript("document.querySelector('.librarySectionNav [data-library-section=playlists]').click()");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('button[aria-label=\"open qa playlist\"]')").catch(()=>false),"fixture playlist "+mode);
      await win.webContents.executeJavaScript("document.querySelector('button[aria-label=\"open qa playlist\"]').click()");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.playlistDetailPage .collectionHero') && document.querySelector('.app').dataset.workspaceArtwork==='on'").catch(()=>false),"playlist contextual shell artwork "+mode);
      await screenshot(win,"playlist-atmosphere-"+mode);
      await win.webContents.executeJavaScript(`(()=>{const e=document.querySelector('input[aria-label="Search playlist tracks"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(e,"no matching fixture");e.dispatchEvent(new Event("input",{bubbles:true}));})()`);
      await until(()=>win.webContents.executeJavaScript("document.querySelector('.playlistTracksPanel [role=status]')?.textContent.includes('No matching tracks')"),"playlist search empty "+mode);
      await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=home]').click()");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.homeStartButton')").catch(()=>false),"Home "+mode);
      await assertShellChrome();
      await screenshot(win,"home-"+mode);
      const discoverStarted=performance.now();
      await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=discover]').click()");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.discoverPage') && !document.querySelector('.appCrashBoundary') && document.querySelector('.app').dataset.workspaceArtwork==='on'").catch(()=>false),"Discover "+mode);
      await until(()=>win.webContents.executeJavaScript("document.querySelectorAll('section[aria-labelledby=discover-recommended] img[data-ready=true]').length===6"),"six decoded fixture Discover covers "+mode,10000,50);
      assert.equal(artworkCalls.get("Paper Boats:false"),1,"primary lookup must be coalesced and cached");
      assert.equal(artworkCalls.get("Paper Boats:true"),1,"missing primary must resolve via independent fallback");
      assert.equal(artworkCalls.get("Night Bus:false"),undefined,"catalog artwork avoids per-track resolution");
      assert.equal(artworkCalls.get("Blue Hour:false"),undefined,"second catalog artwork avoids per-track resolution");
      assert.ok(directImageRequests>=1,"cold catalog artwork uses the browser image loader");
      console.log("[discover-rendered]",JSON.stringify({mode,elapsedMs:Math.round(performance.now()-discoverStarted),metadataRequests:[...artworkCalls.values()].reduce((a,b)=>a+b,0)}));
      await screenshot(win,"discover-"+mode);
       // Discover's configuration lives in Settings, never an inline provider form.
       assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('.discoverSetup, .discoverKey').length"),0,"Provider form must not clutter Discover");
       await win.webContents.executeJavaScript("document.querySelector('.discoverPage button[aria-label=\\\"Open Discover settings\\\"]').click()");
       await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.discoverProviderSettings')").catch(()=>false),"Discover Settings "+mode);
       assert.equal(await win.webContents.executeJavaScript("!!document.querySelector('.discoverProviderStatus')"),true,"Provider configuration status must render");
       await screenshot(win,"settings-discover-"+mode);
       // The broader visual suite expects Appearance to be selected when it
       // next opens Settings. Restore selection after exercising Discover.
       const appearanceRestored=await win.webContents.executeJavaScript("(()=>{const b=[...document.querySelectorAll('.settingsCategoryButton')].find(b=>b.textContent.includes('Appearance'));if(!b)return false;b.click();return true})()");
       assert.equal(appearanceRestored,true,"Appearance category must stay reachable");
       await until(()=>win.webContents.executeJavaScript("document.querySelectorAll('.settingsModeButton').length===2").catch(()=>false),"Appearance after Discover "+mode);
      // Keep full 860/1280 coverage; exercise original wide-desktop layout
      // only for the player and the two recently redesigned pages.
      for (const width of [1280,860,1920]) {
        win.setSize(width,width===1920?1080:800);
        await until(()=>win.webContents.executeJavaScript("window.innerWidth").then(actual=>actual===width),"viewport "+width,5000);
        const views=width===1920?["home","downloads","analytics"]:["home","library","artists","genres","playlists","discover","downloads","analytics","settings"];
        for (const view of views) {
          await win.webContents.executeJavaScript(`document.querySelector('${["artists","genres","playlists"].includes(view) ? ".librarySectionNav [data-library-section=" : ".sidebar [data-nav-id="}"${view}"]').click()`);
          await until(()=>win.webContents.executeJavaScript(`(()=>{const page=document.querySelector('.pageTransition[data-view="${view}"]');return !!page?.firstElementChild&&!page.querySelector('.collectionLoading')&&!document.querySelector('.appCrashBoundary')&&Number(getComputedStyle(page).opacity)>=0.99})()`).catch(()=>false),view+" "+mode+" "+width);
          if(view==="downloads") {
            const saved=await win.webContents.executeJavaScript("window.localitfy.getDownloadJobs()");
            assert.equal(saved.error, "", "download journal is available through the trusted preload");
            const recovered=saved.jobs.find(job=>job.id===recoveryJob.id);
            assert.equal(recovered?.status,"interrupted","restart restores interrupted downloads");
            assert.equal(recovered?.progress,37,"restart retains recorded progress");
            assert.equal(saved.jobs.find(job=>job.id===failedJob.id)?.status,"failed","failed jobs remain visible after restart");
            assert.equal(saved.jobs.find(job=>job.id===cancelledJob.id)?.status,"cancelled","cancelled jobs remain available after restart");
            await until(()=>win.webContents.executeJavaScript("document.querySelector('.downloadsActivityTitle p')?.textContent.includes('need attention')").catch(()=>false),"interrupted count visible");
            const attentionSelectable=await win.webContents.executeJavaScript("(()=>{const button=[...document.querySelectorAll('.downloadsFilters button')].find(button=>button.textContent.trim()==='Attention');if(!button)return false;button.click();return true})()");
            assert.equal(attentionSelectable,true,"Attention filter is reachable");
            await until(()=>win.webContents.executeJavaScript("document.querySelectorAll('.downloadsActivityRow').length >= 3"),"failed/cancelled/interrupted rows visible together");
            await until(()=>win.webContents.executeJavaScript("Array.from(document.querySelectorAll('.downloadsActivityActions button')).some(button=>button.textContent.trim()==='Resume')"),"resume action is visible");
            const resumeUsable=await win.webContents.executeJavaScript("(()=>{const button=Array.from(document.querySelectorAll('.downloadsActivityActions button')).find(button=>button.textContent.trim()==='Resume');button.scrollIntoView({block:'center',behavior:'instant'});const box=button.getBoundingClientRect();return document.elementFromPoint(box.x+box.width/2,box.y+box.height/2)===button})()");
            assert.equal(resumeUsable,true,"resume remains reachable above the player");
            const downloadAppearance=await win.webContents.executeJavaScript(`(()=>{
              const fields=[...document.querySelectorAll(".downloadsLinkInput")].filter(el=>el.getClientRects().length);
              const from=document.querySelector(".downloadsImporter")?.getBoundingClientRect();
              const to=document.querySelector(".downloadsActivity")?.getBoundingClientRect();
              const menu=document.querySelector('.downloadsRowMenu button[aria-label="More actions"]');
              const selected=document.querySelector('.downloadsFilters button[aria-pressed="true"] > span');
              return {fields:fields.map(field=>({embedded:field.hasAttribute("data-embedded-field"),background:getComputedStyle(field).backgroundColor})),
                workspaceWidth:document.querySelector('.pageTransition[data-view="downloads"]')?.getBoundingClientRect().width,
                downloadsWidth:document.querySelector('.downloadsExperience')?.getBoundingClientRect().width,
                verticalGap:Math.round(to.top-from.bottom),menuIcons:menu?.querySelectorAll("svg").length,
                selectedRadius:parseFloat(getComputedStyle(selected).borderTopLeftRadius)};
            })()`);
            assert.ok(downloadAppearance.fields.length>0,"Downloads has visible embedded URL fields");
            assert.ok(downloadAppearance.fields.every(field=>field.embedded && (field.background==="transparent" || field.background.replaceAll(" ","")==="rgba(0,0,0,0)")),"Downloads input has no double grey fill: "+JSON.stringify(downloadAppearance));
            assert.ok(downloadAppearance.verticalGap>=0 && downloadAppearance.verticalGap<=28,"Downloads importer-to-activity spacing is compact: "+JSON.stringify(downloadAppearance));
            if(width===1920) assert.ok(downloadAppearance.downloadsWidth>=downloadAppearance.workspaceWidth*.93,
              "Downloads should not leave a huge unused side strip on wide desktop: "+JSON.stringify(downloadAppearance));
            assert.equal(downloadAppearance.menuIcons,1,"icon-only row menus must not render an extra chevron");
            assert.ok(downloadAppearance.selectedRadius>=12,"Download activity filter uses rounded, theme-safe selection");
          }
          if(view==="analytics") {
            const history=await win.webContents.executeJavaScript("window.localitfy.getListeningSummary({days:7})");
            assert.ok(history && Number.isFinite(history.totalMs) && history.totalMs>=0,"recorded listening summary");
            assert.equal(history.byDay.length,7,"seven-day history");
            assert.equal(history.byDay.reduce((sum,day)=>sum+day.ms,0),history.totalMs,"daily totals equal recorded total");
            assert.ok(history.comparison.totalMs>0,"historical comparison uses fixture playback events");
            const calendar=await win.webContents.executeJavaScript("window.localitfy.getListeningCalendarSummary({range:'month',offset:0})");
            assert.ok(calendar && Number.isFinite(calendar.totalMs) && calendar.totalMs>=0,"real calendar listening summary");
            assert.equal(calendar.byBucket.reduce((sum,entry)=>sum+entry.ms,0),calendar.totalMs,"calendar sums match recorded events");
            await until(()=>win.webContents.executeJavaScript("!!document.querySelector('[aria-label=\"Listening analytics\"]')"),"Analytics 4.0 page");
            await until(()=>win.webContents.executeJavaScript("!!document.querySelector('section[data-slot=\"line-chart\"]')"),"genuine beUI recorded listening chart");
            assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('.analyticsV4Overview').length"),1,"single listening overview");
            assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('.analyticsV4Rankings .analyticsV4Ranking').length"),2,"artwork rankings");
            const analyticsAppearance=await win.webContents.executeJavaScript(`(()=>{
              const controls=document.querySelector(".analyticsV4Controls");
              const header=document.querySelector(".analyticsExperienceV4 .pageHeader");
              const selection=controls?.querySelector('[aria-pressed="true"] > span');
              const trigger=controls?.querySelector('button[aria-label="Analytics options"]');
              return {headerBottom:header?.getBoundingClientRect().bottom,
                controlTop:controls?.getBoundingClientRect().top,
                selectedRadius:selection?parseFloat(getComputedStyle(selection).borderTopLeftRadius):0,
                menuIcons:trigger?.querySelectorAll("svg").length,
                iconOnly:trigger?.dataset.iconOnly};
            })()`);
            assert.ok(analyticsAppearance.controlTop>=analyticsAppearance.headerBottom-1,"Analytics period controls follow their own header instead of colliding");
            assert.ok(analyticsAppearance.selectedRadius>=12,"Analytics selection is a rounded, themed pill");
            assert.equal(analyticsAppearance.iconOnly,"true","Analytics options are an icon-only control");
            assert.equal(analyticsAppearance.menuIcons,1,"Analytics options do not render a redundant chevron");
            assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('section[data-slot=\"line-chart\"] table tbody tr').length"),Math.max(calendar.byBucket.length,calendar.comparison.byBucket.length),"accessible chart preserves the full current and previous UTC months");
            const previous=await win.webContents.executeJavaScript("window.localitfy.getListeningCalendarSummary({range:'month',offset:1})");
            assert.ok(previous.startAt < calendar.startAt && previous.endAt === calendar.startAt,"previous summary covers the adjacent UTC month");
            const previousLabel=new Intl.DateTimeFormat("en",{month:"long",year:"numeric",timeZone:"UTC"}).format(new Date(previous.startAt));
            const previousRows=Math.max(previous.byBucket.length,previous.comparison.byBucket.length);
            await win.webContents.executeJavaScript("(()=>{const button=[...document.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==='Previous period');button?.click();})()");
            await until(()=>win.webContents.executeJavaScript(`document.querySelector('.analyticsV4PeriodNav span')?.textContent === ${JSON.stringify(previousLabel)} && document.querySelectorAll('section[data-slot="line-chart"] table tbody tr').length === ${previousRows}`),"historic calendar navigation");
            assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('section[data-slot=\"line-chart\"] table tbody tr').length"),previousRows,"historical comparison retains both UTC calendars");
          }
          const geometry=await win.webContents.executeJavaScript(`(()=>{
            const page=document.querySelector('.pageTransition[data-view="${view}"]');
            const geometry={width:page.clientWidth,scroll:page.scrollWidth};
            if(geometry.scroll > geometry.width + 3) {
              const bound=page.getBoundingClientRect();
              geometry.offenders=[...page.querySelectorAll("*")].map(node=>{
                const rect=node.getBoundingClientRect(),style=getComputedStyle(node);
                return {name:node.tagName.toLowerCase(),className:typeof node.className==="string"?node.className.slice(0,110):"",
                  right:Math.round(rect.right-bound.right),left:Math.round(rect.left-bound.left),
                  width:Math.round(rect.width),clientWidth:node.clientWidth,scrollWidth:node.scrollWidth,
                  overflowX:style.overflowX,position:style.position};
              }).filter(item=>item.width>0 && item.right>3 && item.position!=="absolute" && item.position!=="fixed")
                .sort((a,b)=>b.right-a.right).slice(0,16);
            }
            return geometry;
          })()`);
          assert.ok(geometry.width>0&&geometry.scroll<=geometry.width+3,"page overflow "+view+" "+mode+" "+JSON.stringify(geometry));
          const artworkSelector = {home:".homeFeatureArt .coverAura", artists:".artistCard .coverAura", library:".libraryPage .songArt.coverAura"}[view];
          if(artworkSelector) {
            await until(()=>win.webContents.executeJavaScript(`(()=>{
              const covers=document.querySelectorAll("${artworkSelector}");
              if(!covers.length)return false;
              return new Promise(resolve=>{
                // Count painted slots, not virtual overscan behind clipped ancestors.
                const observer=new IntersectionObserver(entries=>{
                  observer.disconnect();
                  const visible=entries.filter(({intersectionRect:r})=>r.width>0 && r.height>0);
                  resolve(visible.length>0 && visible.every(({target})=>{
                    const img=target.querySelector(':scope > .coverImage:not([aria-hidden="true"])');
                    return img?.complete && img.naturalWidth>0 && img.classList.contains("isLoaded") && Number(getComputedStyle(img).opacity)>=0.99;
                  }));
                });
                covers.forEach(cover=>observer.observe(cover));
              });
            })()`).catch(()=>false),"decoded visible "+view+" artwork "+mode+" "+width,10000);
          }
          if((width===1280 || width===1920) && view==="home"){
            const volumeGeometry=await win.webContents.executeJavaScript(`(()=>{
              const slider=document.querySelector('.playerRight .volumeWrap input[type="range"]');
              const player=document.querySelector('.playerBar');
              if(!slider||!player)return null;
              const rect=slider.getBoundingClientRect(),outer=player.getBoundingClientRect();
              return {width:rect.width,left:rect.left,right:rect.right,playerLeft:outer.left,playerRight:outer.right,viewport:window.innerWidth};
            })()`);
            assert.ok(volumeGeometry && volumeGeometry.width>=95 &&
              volumeGeometry.left>=volumeGeometry.playerLeft &&
              volumeGeometry.right<=Math.min(volumeGeometry.playerRight-5,volumeGeometry.viewport-5),
              "volume slider must remain visible and within the player: "+JSON.stringify(volumeGeometry));
            if(width===1280){
              const volumeBefore=await win.webContents.executeJavaScript("Number(document.querySelector('.playerRight input[aria-label=\"volume level\"]').value)");
              assert.ok(volumeBefore>0,"fixture should begin with audible volume");
              const muted=await win.webContents.executeJavaScript("(()=>{const button=document.querySelector('.playerRight button[aria-label=\"mute volume\"]');if(!button)return false;button.click();return true})()");
              assert.equal(muted,true,"mute control must be interactive");
              await until(()=>win.webContents.executeJavaScript("(()=>{const slider=document.querySelector('.playerRight input[aria-label=\"volume level\"]');return !!document.querySelector('.playerRight button[aria-label=\"restore volume\"]')&&Number(slider?.value)===0})()").catch(()=>false),"volume slider reflects mute");
              await win.webContents.executeJavaScript("document.querySelector('.playerRight button[aria-label=\"restore volume\"]').click()");
              await until(()=>win.webContents.executeJavaScript(`(()=>{const slider=document.querySelector('.playerRight input[aria-label="volume level"]');return !!document.querySelector('.playerRight button[aria-label="mute volume"]')&&Math.abs(Number(slider?.value)-${volumeBefore})<=1})()`).catch(()=>false),"volume slider restores audible state");
            }
          }
          await screenshot(win,view+"-"+mode+"-"+width);
        }
        await win.webContents.executeJavaScript("document.querySelector('.playerLyricsButton').click()");
        await until(()=>win.webContents.executeJavaScript(`(()=>{const panel=document.querySelector(".lyricsView");if(!panel?.querySelector(".lyricsLine")||document.querySelector(".appCrashBoundary"))return false;const rect=panel.getBoundingClientRect();return rect.width>0&&rect.height>0&&Number(getComputedStyle(panel).opacity)>=0.99})()`).catch(()=>false),"settled local lyrics "+mode+" "+width);
        await screenshot(win,"lyrics-"+mode+"-"+width);
        await win.webContents.executeJavaScript("document.querySelector('.lyricsView button[aria-label=\"close lyrics\"]').click()");
        await until(()=>win.webContents.executeJavaScript("!document.querySelector('.lyricsView')").catch(()=>false),"close lyrics");
      }
      win.setSize(1280,800);
      await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=settings]').click()");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.settingsCategoryRail')").catch(()=>false),"settings navigation");
      // The active Discover category is remembered when returning to Settings.
      const appearanceSelected=await win.webContents.executeJavaScript("(()=>{const button=[...document.querySelectorAll('.settingsCategoryButton')].find(button=>button.textContent.includes('Appearance'));if(!button)return false;button.click();return true;})()");
      assert.equal(appearanceSelected,true,"Appearance remains reachable from Settings");
      await until(()=>win.webContents.executeJavaScript("document.querySelectorAll('.settingsModeButton').length===2").catch(()=>false),"appearance navigation");
      const searched = await win.webContents.executeJavaScript("(()=>{const e=document.querySelector('#settings-section-search');if(!e)return false;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'crossfade');e.dispatchEvent(new Event('input',{bubbles:true}));return true})()");
      assert.ok(searched,"Settings control search must be accessible");
      await until(()=>win.webContents.executeJavaScript("Array.from(document.querySelectorAll('.settingsControlResult')).some(el=>el.textContent.includes('Crossfade'))").catch(()=>false),"crossfade control search");
      const openedControl=await win.webContents.executeJavaScript("(()=>{const b=[...document.querySelectorAll('.settingsControlResult')].find(el=>el.textContent.includes('Crossfade'));if(!b)return false;b.click();return true})()");
      assert.ok(openedControl,"Settings search result must be actionable");
      await until(()=>win.webContents.executeJavaScript("document.querySelector('[data-settings-category=playback] #settings-playback-transitions')!==null").catch(()=>false),"direct crossfade settings");
      await screenshot(win,"settings-search-crossfade");
      await win.webContents.executeJavaScript("document.querySelector('.settingsCategoryButton[title*=\"Lyrics\"]')?.click()");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('[data-settings-category=lyrics] #settings-lyrics-display')").catch(()=>false),"independent lyrics settings");
      assert.equal(await win.webContents.executeJavaScript("getComputedStyle(document.getElementById('settings-lyrics-display')).animationName"),"none","Settings panels do not fade in from invisible");
      await screenshot(win,"settings-lyrics");
      const playbackSelected = await win.webContents.executeJavaScript("(()=>{const button=[...document.querySelectorAll('.settingsCategoryButton')].find(button=>button.getAttribute('aria-label')==='Playback');if(!button)return false;button.click();return true;})()");
      assert.ok(playbackSelected,"Playback settings remain reachable");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('[data-settings-category=playback] #settings-playback-transitions')").catch(()=>false),"Playback Settings "+mode,5000);
      const playbackHeaderTop = await win.webContents.executeJavaScript("document.querySelector('.settingsPage .pageHeader')?.getBoundingClientRect().top ?? -999");
      assert.ok(playbackHeaderTop >= 0 && playbackHeaderTop < 160, "Settings playback scroll reset: "+playbackHeaderTop);
      const rangeValues = await win.webContents.executeJavaScript("Array.from(document.querySelectorAll('[data-settings-category=playback] .settingsRangeValue')).filter(e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.visibility!=='hidden'&&s.display!=='none'&&e.textContent.trim()}).length");
      assert.ok(rangeValues>=2,"Playback sliders show numerical values");
      await screenshot(win,"settings-playback-"+mode);
      const timerChoice = await win.webContents.executeJavaScript("(()=>{const b=[...document.querySelectorAll('#settings-playback-sleep button')].find(b=>b.textContent.trim()==='15 min');if(!b)return false;b.click();return true})()");
      assert.ok(timerChoice, "Sleep timer can be armed");
      await until(()=>win.webContents.executeJavaScript("document.querySelector('#settings-playback-sleep')?.textContent.includes('remaining')").catch(()=>false),"visible sleep countdown");
      await win.webContents.executeJavaScript("[...document.querySelectorAll('#settings-playback-sleep button')].find(b=>b.textContent.trim()==='Off').click()");
      await until(()=>win.webContents.executeJavaScript("!document.querySelector('#settings-playback-sleep')?.textContent.includes('remaining')"),"sleep timer cancels");
      const settingsSearchCases = [
        {
          label: "scrobbling",
          search: "(()=>{const e=document.querySelector('#settings-section-search');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'scrobbling');e.dispatchEvent(new Event('input',{bubbles:true}));})()",
          found: "[...document.querySelectorAll('.settingsControlResult')].some(b=>b.textContent.includes('Scrobbling accounts'))",
          click: "[...document.querySelectorAll('.settingsControlResult')].find(b=>b.textContent.includes('Scrobbling accounts')).click()",
          focused: "!!document.getElementById('settings-playback-scrobbling')?.contains(document.activeElement)"
        },
        {
          label: "phone sync",
          search: "(()=>{const e=document.querySelector('#settings-section-search');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'phone sync');e.dispatchEvent(new Event('input',{bubbles:true}));})()",
          found: "[...document.querySelectorAll('.settingsControlResult')].some(b=>b.textContent.includes('Phone sync'))",
          click: "[...document.querySelectorAll('.settingsControlResult')].find(b=>b.textContent.includes('Phone sync')).click()",
          focused: "!!document.getElementById('settings-library-sync')?.contains(document.activeElement)"
        }
      ];
      for(const check of settingsSearchCases){
        await win.webContents.executeJavaScript(check.search);
        await until(()=>win.webContents.executeJavaScript(check.found),"search "+check.label);
        await win.webContents.executeJavaScript(check.click);
        await until(()=>win.webContents.executeJavaScript(check.focused).catch(()=>false),"focused "+check.label);
      }
      const discordSelected = await win.webContents.executeJavaScript("(()=>{const button=[...document.querySelectorAll('.settingsCategoryButton')].find(button=>button.getAttribute('aria-label')==='Discord');if(!button)return false;button.click();return true;})()");
      assert.ok(discordSelected,"Discord settings remain reachable");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('[data-settings-category=discord] #settings-discord-privacy')").catch(()=>false),"Discord Settings "+mode,5000);
      const discordHeaderTop = await win.webContents.executeJavaScript("document.querySelector('.settingsPage .pageHeader')?.getBoundingClientRect().top ?? -999");
      assert.ok(discordHeaderTop >= 0 && discordHeaderTop < 160, "Settings discord scroll reset: "+discordHeaderTop);
      await screenshot(win,"settings-discord-"+mode);
      const librarySelected = await win.webContents.executeJavaScript("(()=>{const button=[...document.querySelectorAll('.settingsCategoryButton')].find(button=>button.getAttribute('aria-label')==='Library');if(!button)return false;button.click();return true;})()");
      assert.ok(librarySelected,"Library settings remain reachable");
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('[data-settings-category=library] #settings-library-folders')").catch(()=>false),"Library Settings "+mode,5000);
      const libraryHeaderTop = await win.webContents.executeJavaScript("document.querySelector('.settingsPage .pageHeader')?.getBoundingClientRect().top ?? -999");
      assert.ok(libraryHeaderTop >= 0 && libraryHeaderTop < 160, "Settings library scroll reset: "+libraryHeaderTop);
      await screenshot(win,"settings-library-"+mode);
       const appearanceForNextTheme = await win.webContents.executeJavaScript("(()=>{const button=[...document.querySelectorAll('.settingsCategoryButton')].find(item=>item.textContent.includes('Appearance'));if(!button)return false;button.click();return true;})()");
       assert.equal(appearanceForNextTheme,true,"Appearance must be accessible after Lyrics");
       await until(()=>win.webContents.executeJavaScript("document.querySelectorAll('.settingsModeButton').length===2").catch(()=>false),"restore Appearance for next theme");

    }
    // Render the actual title-bar update banner and remote What's New flow without installing a fake package.
    win.webContents.send("localitfy:auto-update-event",{
      type:"available",version:"9.9.9",manualOnly:true,silent:false,
      message:"QA update preview",releaseNotes:"## QA release details\n- Verified original release notes"
    });
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.localtifyUpdateBanner.available')"),"blue release banner");
    assert.equal(await win.webContents.executeJavaScript("getComputedStyle(document.querySelector('.localtifyUpdateBanner')).backgroundImage.includes('linear-gradient')"),true,"banner has the proper blue treatment");
    await screenshot(win,"updates-blue-banner");
    await win.webContents.executeJavaScript("Array.from(document.querySelectorAll('.localtifyUpdateBanner button')).find(b=>b.textContent.includes('What'))?.click()");
    await until(()=>win.webContents.executeJavaScript("document.querySelector('.releaseNotesDialog .releaseNotesMarkdown')?.textContent.includes('QA release details')"),"versioned release notes");
    const doneContrast=await win.webContents.executeJavaScript(`(()=>{
      const element=document.querySelector('.releaseNotesFooter button');
      const style=getComputedStyle(element);
      const channel=s=>s.match(/[0-9.]+/g).slice(0,3).map(Number).map(v=>{
        const n=v/255;return n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4;
      });
      const luminance=c=>{const v=channel(c);return v[0]*0.2126+v[1]*0.7152+v[2]*0.0722;};
      const text=luminance(style.color),fill=luminance(style.backgroundColor);
      return (Math.max(text,fill)+0.05)/(Math.min(text,fill)+0.05);
    })()`);
    assert.ok(doneContrast>=4.5,"Changelog Done button must meet WCAG AA text contrast: "+doneContrast);
    assert.equal(await win.webContents.executeJavaScript("getComputedStyle(document.querySelector('.releaseNotesDialog')).backgroundColor"),"rgb(0, 0, 0)","Dark release notes surface");
    const releaseWindowSize=win.getSize();
    win.setMinimumSize(320,320);
    for(const [width,height] of [[1280,800],[480,320],[390,844]]) {
      win.setSize(width,height);
      await until(()=>win.webContents.executeJavaScript(`innerWidth===${width} && innerHeight===${height}`),"release notes viewport "+width+"x"+height,5000);
      const geometry=await win.webContents.executeJavaScript(`(()=>{
        const modal=document.querySelector('.releaseNotesDialog'), content=modal.querySelector('.releaseNotesContent');
        const bounds=modal.getBoundingClientRect(), footer=modal.querySelector('.releaseNotesFooter button').getBoundingClientRect();
        const select=modal.querySelector('select').getBoundingClientRect(), close=modal.querySelector('.releaseNotesClose').getBoundingClientRect();
        return {inside:bounds.top>=-1&&bounds.bottom<=innerHeight+1&&bounds.left>=-1&&bounds.right<=innerWidth+1,
          footer:footer.bottom<=bounds.bottom&&footer.top>=bounds.top, controls:select.right<=close.left+1&&close.right<=bounds.right,
          readingHeight:content.clientHeight, horizontalOverflow:content.scrollWidth>content.clientWidth+1};
      })()`);
      assert.ok(geometry.inside&&geometry.footer&&geometry.controls&&geometry.readingHeight>=80&&!geometry.horizontalOverflow,"release notes geometry "+JSON.stringify(geometry));
      await screenshot(win,"whats-new-"+width+"x"+height);
    }
    await win.webContents.executeJavaScript(`(()=>{
      const select=document.querySelector('.releaseNotesVersionPicker select');
      const installed=[...select.options].find(option=>option.textContent.includes("Installed"));
      select.value=installed.value;select.dispatchEvent(new Event('change',{bubbles:true}));
    })()`);
    await until(()=>win.webContents.executeJavaScript("document.querySelector('.releaseNotesMeta')?.textContent.includes('Installed') && document.querySelector('.releaseNotesMarkdown')?.textContent.includes('Smart playlists') && document.querySelector('.releaseNotesMarkdown')?.textContent.includes('@aume1')"),"installed notes from bundled release");
    const releaseTypography=await win.webContents.executeJavaScript("({body:Number(getComputedStyle(document.querySelector('.releaseNotesMarkdown p')).fontWeight),strong:Number(getComputedStyle(document.querySelector('.releaseNotesMarkdown strong')).fontWeight)})");
    assert.ok(releaseTypography.body<=500&&releaseTypography.strong>releaseTypography.body,"release notes use distinct body and emphasis weights");
    win.setSize(480,320);
    await until(()=>win.webContents.executeJavaScript("innerWidth===480 && innerHeight===320"),"compact installed release");
    const longLayout=await win.webContents.executeJavaScript(`(()=>{
      const dialog=document.querySelector('.releaseNotesDialog'), content=dialog.querySelector('.releaseNotesContent');
      const bounds=dialog.getBoundingClientRect(), footer=dialog.querySelector('.releaseNotesFooter button').getBoundingClientRect();
      return {fits:bounds.top>=0 && bounds.bottom<=innerHeight && footer.bottom<=bounds.bottom, scrollable:content.scrollHeight>content.clientHeight && content.clientHeight>=80};
    })()`);
    assert.ok(longLayout.fits&&longLayout.scrollable,"long release notes remain readable "+JSON.stringify(longLayout));
    await screenshot(win,"whats-new-installed-compact");
    win.setSize(1280,800);
    await until(()=>win.webContents.executeJavaScript("innerWidth===1280 && innerHeight===800"),"desktop installed release");
    await screenshot(win,"whats-new-installed");
    await win.webContents.executeJavaScript("(()=>{const select=document.querySelector('.releaseNotesVersionPicker select');select.value='0.5.0';select.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await until(()=>win.webContents.executeJavaScript("document.querySelector('#releaseNotesTitle')?.textContent.includes('0.5.0')"),"archived release");
    await win.webContents.executeJavaScript("document.querySelector('.releaseNotesContent').scrollTop=1000");
    await win.webContents.executeJavaScript("(()=>{const select=document.querySelector('.releaseNotesVersionPicker select');select.value='9.9.9';select.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await until(()=>win.webContents.executeJavaScript("document.querySelector('.releaseNotesMarkdown')?.textContent.includes('QA release details') && document.querySelector('.releaseNotesContent').scrollTop===0"),"remote notes and scroll reset");
    win.setMinimumSize(...originalMinSize);
    win.setSize(...releaseWindowSize);
    await screenshot(win,"whats-new-release-history");
    await win.webContents.executeJavaScript("document.querySelector('.releaseNotesClose').focus();document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))");
    await until(()=>win.webContents.executeJavaScript("!document.querySelector('.releaseNotesDialog')"),"close release notes");
    await win.webContents.executeJavaScript("document.querySelector('.settingsModeButton:has([data-preview-mode=light])').click()");
    await until(()=>win.webContents.executeJavaScript("document.querySelector('.app').dataset.theme==='light'"),"release notes light theme");
    await win.webContents.executeJavaScript("Array.from(document.querySelectorAll('.localtifyUpdateBanner button')).find(b=>b.textContent.includes('What'))?.click()");
    await until(()=>win.webContents.executeJavaScript("document.querySelector('.releaseNotesMarkdown')?.textContent.includes('QA release details')"),"release notes reopened");
    assert.equal(await win.webContents.executeJavaScript("getComputedStyle(document.querySelector('.releaseNotesDialog')).backgroundColor"),"rgb(245, 245, 247)","light release notes use the active theme");
    await screenshot(win,"whats-new-light");
    await win.webContents.executeJavaScript("document.querySelector('.releaseNotesFooter button').click()");
    await until(()=>win.webContents.executeJavaScript("!document.querySelector('.releaseNotesDialog')"),"Done closes release notes");
    await win.webContents.executeJavaScript("document.querySelector('.settingsModeButton:has([data-preview-mode=dark])').click()");
    await until(()=>win.webContents.executeJavaScript("document.querySelector('.app').dataset.theme==='dark'"),"restore dark theme");
    await win.webContents.executeJavaScript("document.querySelector('.localtifyUpdateBanner [aria-label=\"Dismiss update notice\"]').click()");
    await until(()=>win.webContents.executeJavaScript("!document.querySelector('.localtifyUpdateBanner')"),"dismiss update banner");
    // Exercise shared menu navigation, queue editing and both listening layouts.
    await win.webContents.executeJavaScript("document.querySelector('.playerBar [aria-label=pause]')?.click()");
    await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=home]').click()");
    await until(()=>win.webContents.executeJavaScript("document.querySelectorAll('.homeListenRow').length>=4"),"Home queue fixtures");
    for(const index of [1,2,3]) {
      await win.webContents.executeJavaScript(`(()=>{const row=document.querySelectorAll('.homeListenRow')[${index}];const r=row.getBoundingClientRect();row.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:r.x+12,clientY:r.y+12}));})()`);
      await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.songContextMenu')"),"song context menu");
      const typed=await win.webContents.executeJavaScript(`(()=>{const menu=document.querySelector('.songContextMenu');menu.dispatchEvent(new KeyboardEvent('keydown',{key:'a',bubbles:true}));return document.activeElement.textContent.trim()})()`);
      assert.equal(typed,"add to queue","typeahead should focus the next matching menu action");
      await win.webContents.executeJavaScript("document.activeElement.click()");
      await until(()=>win.webContents.executeJavaScript("!document.querySelector('.songContextMenu')"),"close song menu");
    }
    await win.webContents.executeJavaScript("document.querySelector('.playerBar [data-queue-trigger]').click()");
    await until(()=>win.webContents.executeJavaScript("document.querySelectorAll('.queuePanelList [data-queue-index]').length>=3"),"editable queue");
    const oldOrder=await win.webContents.executeJavaScript("[...document.querySelectorAll('[data-queue-index] .queuePanelCopy strong')].map(e=>e.textContent)");
    await win.webContents.executeJavaScript("(()=>{const b=document.querySelector('[data-queue-index] .queuePanelRowMain');b.focus();b.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',altKey:true,bubbles:true}))})()");
    await until(()=>win.webContents.executeJavaScript("document.querySelector('.queuePanelAnnouncement').textContent.includes('position 2')"),"keyboard queue reorder");
    const reordered=await win.webContents.executeJavaScript("({titles:[...document.querySelectorAll('[data-queue-index] .queuePanelCopy strong')].map(e=>e.textContent),focus:document.activeElement.closest('[data-queue-index]')?.dataset.queueIndex})");
    assert.deepEqual(reordered.titles.slice(0,2),[oldOrder[1],oldOrder[0]],"keyboard reorder preserves queue entries");
    assert.equal(reordered.focus,"1","focus follows the moved song");
    await screenshot(win,"queue-keyboard");
    await win.webContents.executeJavaScript("document.querySelector('.queuePanel [aria-label=\"close queue\"]').click()");
    await until(()=>win.webContents.executeJavaScript("!document.querySelector('.queuePanel')"),"queue dismissed");
    await win.webContents.executeJavaScript("document.querySelector('.immersiveEntry').click()");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.immersivePlayer .artworkBackdropLayer[data-visible=true]')"),"independent immersive artwork");
    await win.webContents.executeJavaScript("document.querySelector('.immersiveActions [aria-label=Lyrics]').click()");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.immersiveLyrics .lyricsLine')"),"embedded local lyrics");
    assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('.immersiveLyrics [data-lyric-word]').length"),2,"real enhanced LRC timestamps rendered");
    const lyricTime=await win.webContents.executeJavaScript("document.querySelector('audio').currentTime");
    await win.webContents.executeJavaScript("document.querySelector('.immersiveLyrics .lyricsScroller').dispatchEvent(new WheelEvent('wheel',{deltaY:120,bubbles:true}))");
    await until(()=>win.webContents.executeJavaScript("[...document.querySelectorAll('.lyricsHeadActions button')].some(b=>b.textContent==='Follow lyrics')"),"manual lyric browsing");
    await win.webContents.executeJavaScript("[...document.querySelectorAll('.lyricsHeadActions button')].find(b=>b.textContent==='Follow lyrics').click()");
    await until(()=>win.webContents.executeJavaScript("![...document.querySelectorAll('.lyricsHeadActions button')].some(b=>b.textContent==='Follow lyrics')"),"resume lyric following");
    assert.ok(Math.abs(await win.webContents.executeJavaScript("document.querySelector('audio').currentTime")-lyricTime)<.1,"following lyrics must not seek paused playback");
    const split=await win.webContents.executeJavaScript("(()=>{const a=document.querySelector('.immersiveArtwork'),l=document.querySelector('.immersiveLyrics');return {shown:getComputedStyle(a).display!=='none',right:a.getBoundingClientRect().right,left:l.getBoundingClientRect().left}})()");
    assert.ok(split.shown&&split.left>=split.right,"wide listening keeps cover beside lyrics: "+JSON.stringify(split));
    await sleep(250);
    await screenshot(win,"immersive-wide-lyrics");
    await win.webContents.executeJavaScript("document.querySelector('[aria-label=\"Focus on lyrics\"]').click()");
    await until(()=>win.webContents.executeJavaScript("document.querySelector('.immersiveStage').dataset.lyricsOnly==='true' && getComputedStyle(document.querySelector('.immersiveArtwork')).display==='none'"),"lyrics-only layout");
    await win.webContents.executeJavaScript("document.querySelector('[aria-label=\"Show artwork beside lyrics\"]').click()");
    win.setMinimumSize(320,480);win.setSize(390,844);
    await until(()=>win.webContents.executeJavaScript("window.innerWidth===390"),"narrow listening viewport");
    const narrow=await win.webContents.executeJavaScript("(()=>{const a=document.querySelector('.immersiveArtwork'),s=document.querySelector('.immersivePlayer'),l=document.querySelector('.immersiveLyrics');return {hidden:getComputedStyle(a).display==='none',overflow:s.scrollWidth>s.clientWidth+2,lyrics:l.clientWidth}})()");
    assert.ok(narrow.hidden&&!narrow.overflow&&narrow.lyrics>200,"narrow listening keeps lyrics readable: "+JSON.stringify(narrow));
    await screenshot(win,"immersive-narrow-lyrics");
    await win.webContents.executeJavaScript("document.querySelector('[aria-label=\"Close immersive player\"]').click()");
    await until(()=>win.webContents.executeJavaScript("!document.querySelector('.immersivePlayer')&&document.querySelector('.playerBar').contains(document.activeElement)&&document.activeElement.getClientRects().length>0"),"immersive trigger focus restored");
    await win.webContents.executeJavaScript("document.querySelector('.sidebar [data-nav-id=library]').click()");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.librarySectionNav [data-library-section=artists]')"),"Library sections");
    await win.webContents.executeJavaScript("document.querySelector('.librarySectionNav [data-library-section=artists]').click()");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.artistCard .mediaCardOpen')"),"narrow artist cards");
    await win.webContents.executeJavaScript("document.querySelector('.artistCard .mediaCardOpen').click()");
    await until(()=>win.webContents.executeJavaScript("!!document.querySelector('.collectionHero')&&!!document.querySelector('.trackRow')"),"narrow collection details");
    const collection=await win.webContents.executeJavaScript("(()=>{const h=document.querySelector('.collectionHero'),p=document.querySelector('.trackRowIndex'),r=document.querySelector('.trackRow');return {hero:h.scrollWidth<=h.clientWidth+2,row:r.scrollWidth<=r.clientWidth+2,play:p.getClientRects().length>0}})()");
    assert.ok(collection.hero&&collection.row&&collection.play,"compact collections retain keyboard playback: "+JSON.stringify(collection));
    await screenshot(win,"collection-narrow");
    win.setSize(1280,800);
    const journalBlocking=await profileMainThreadJournalBlocking();
    const result={startupMs,reloadMs,libraryNavigationMs,playbackStartMs,journalBlocking,interactionDefinition:"click to observed DOM/audio readiness, polling interval 16ms plus IPC overhead",startupDefinition:"desktop entry to first rendered screen (onboarding or shell); excludes fixture creation and Electron process spawn",metrics:[idle,playing,hiddenPlayback],hiddenPlaybackObservation,gpuNote:"GPU process CPU and working set are reported by process type; these are not hardware GPU utilization",memoryDefinition:"sum of Electron process working sets; may double count shared pages",platform:process.platform,fixtureSongs:songs.length,layouts,artworkTransitionLayers:samples};
    fs.writeFileSync(path.join(output,"desktop-runtime.json"),JSON.stringify(result,null,2));console.log("[desktop-qa]",JSON.stringify(result));
    clearTimeout(watchdog);server.close();app.exit(0);
  }catch(error){
    console.error(error);
    const win=BrowserWindow.getAllWindows().find(w=>!w.isDestroyed());
    if(win) {
      try { await screenshot(win,"desktop-failure"); } catch {}
      try { console.log("[desktop-qa state]",await win.webContents.executeJavaScript("JSON.stringify({title:document.title,theme:document.querySelector('.app')?.dataset.theme,themeToken:document.querySelector('.app')?getComputedStyle(document.querySelector('.app')).getPropertyValue('--lt-bg'):null,themeButtons:[...document.querySelectorAll('.settingsModeButton')].map(b=>({label:b.textContent,pressed:b.getAttribute('aria-pressed')})),headings:[...document.querySelectorAll('h1,h2')].map(e=>e.textContent),audio:[...document.querySelectorAll('audio')].map(a=>({paused:a.paused,currentTime:a.currentTime,readyState:a.readyState,error:a.error?.message}))})")); } catch {}
    }
    clearTimeout(watchdog);server.close();app.exit(1);
  }
});
