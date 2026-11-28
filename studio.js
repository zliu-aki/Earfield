(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const clamp=earClamp, rad=earRad;
  const pose={az:-90,el:0,gap:20};
  // The page may ship with a bundled track (data-track on <html>) or with none, in which
  // case it waits for a file or the microphone.
  const config=document.documentElement.dataset, hasBundled=Boolean(config.track);
  const trackStart=Number(config.trackStart)||0;
  const state={mode:"C", match:true, vol:65, lastVol:65, loop:false, loopStart:trackStart,
    duration:Number(config.trackDuration)||0, position:trackStart, playing:false, ready:false, starting:false,
    ear:"canal", earParam:{canal:30,ku100:50},
    tone:true, input:hasBundled?"bundled":"none", live:false, micPending:false, opening:false, fault:false, inputGainDb:0, calib:null};
  const earParamName={canal:"堵塞程度",ku100:"接触音色"}, earAxis=15, outer=5;
  let model, track, ctx, source, node, processor, graphPromise, graphType, poseRequest=0;
  let analyser, micStream, micSource, userUrl=null, noticeTimer=0;
  const scope=new Float32Array(2048), analyseBytes=120e6, analyseSeconds=720;
  let chart, fieldRequest=0, waveRequest=0, activePointer=null, meterL=0, meterR=0;
  const audio=new Audio(), head=new Image(), compact=matchMedia("(max-width:480px)");
  const reduced=matchMedia("(prefers-reduced-motion: reduce)");
  const embedded=globalThis.EARFIELD_EMBED || null;
  const formatTime=s=>{s=Math.max(0,Math.floor(Number.isFinite(s)?s:0));return String(Math.floor(s/60)).padStart(2,"0")+":"+String(s%60).padStart(2,"0");};
  const signed=x=> x<0?"−"+Math.abs(Math.round(x)):x>0?"+"+Math.round(x):"0";
  const icon=(btn,name)=>$(btn).querySelector("use").setAttribute("href","#ico-"+name);
  function assetUrl(name,type) {
    if(!embedded)return "assets/"+name;
    if(!embedded[name])throw Error("内嵌音频资源缺失。");
    return "data:"+type+";base64,"+embedded[name];
  }
  function fromBase64(s) {
    const binary=atob(s), data=new Uint8Array(binary.length);
    for (let i=0;i<binary.length;i++)data[i]=binary.charCodeAt(i);
    return data.buffer;
  }
  async function loadAsset(name,isJson=false) {
    if(embedded) {
      const bytes=fromBase64(embedded[name]);
      return isJson?JSON.parse(new TextDecoder().decode(bytes)):bytes;
    }
    const ctl=new AbortController();
    const timer=setTimeout(()=>ctl.abort(),60000);
    try {
      const response=await fetch("assets/"+name,{signal:ctl.signal});
      if(!response.ok)throw Error("无法读取 "+name+"。");
      return await (isJson?response.json():response.arrayBuffer());
    } catch(e) {
      if(e.name==="AbortError")throw Error("读取 "+name+" 超时，请重新载入。");
      throw e;
    } finally {clearTimeout(timer);}
  }
  function status(text,kind="") {
    $("statusText").textContent=text; $("status").className="status "+kind;
  }
  function issue(text) {
    const p=$("problem");p.replaceChildren(document.createTextNode(text));
    const b=document.createElement("button");b.textContent="重新载入";b.onclick=()=>location.reload();
    clearTimeout(noticeTimer);state.fault=true;p.append(b);p.hidden=false;status("载入异常","warn");
  }
  function rangePaint(input) {
    input.style.setProperty("--pct",(100*(Number(input.value)-Number(input.min))/(Number(input.max)-Number(input.min)))+"%");
  }
  function syncStatus() {
    if(state.fault)return;
    if(!state.ready)status("载入声场");
    else if(state.opening)status("读取音频");
    else if(state.starting)status("启动监听");
    else if(state.mode==="A" && model && (model.surface(pose.az,pose.el)+pose.gap)>=220)status("超出 A 的听距","warn");
    else if(state.mode==="A" && pose.gap<outer)status("A 停在耳外 5 mm","warn");
    else if(state.live)status("麦克风监听","run");
    else if(state.playing)status("实时监听","run");
    else if(state.input==="none")status("等待音频");
    else status("准备就绪");
  }
  function message(m){if(node?.port)node.port.postMessage(m);else if(processor)processor.message(m);}
  function sendPose(){if(model && ctx)message({kind:"pose",params:model.make(pose.az,pose.el,pose.gap,state.match,ctx.sampleRate,
    {model:state.ear,param:state.earParam[state.ear]/100})});}
  function settle() {if(node || processor){sendPose();message({kind:"settle"});}}
  function requestPose() {
    if(!poseRequest)poseRequest=requestAnimationFrame(()=>{poseRequest=0;sendPose();});
  }
  function setPose(az,el,gap) {
    az=clamp(az,-180,180);el=clamp(el,-30,30);gap=clamp(gap,model?model.earLimitMm:outer,120);
    // Inside 5 mm the source travels along the ear axis; elsewhere the skin stops it there.
    if(gap<outer) {
      if(Math.abs(Math.abs(az)-90)<=earAxis){az=az<0?-90:90;el=0;}
      else gap=outer;
    }
    pose.az=az;pose.el=el;pose.gap=gap;
    $("az").value=Math.round(pose.az);$("el").value=Math.round(pose.el);$("gap").value=Math.round(pose.gap);
    $("azVal").textContent=signed(pose.az)+"°";$("elVal").textContent=signed(pose.el)+"°";
    const inner=gap<outer, depth=Math.round(-gap), side=az<0?"左":"右";
    $("gapLabel").textContent=!inner?"距表面":gap<0?"入耳深度":"距耳道口";
    $("gapVal").innerHTML=Math.abs(Math.round(pose.gap))+" <small>mm</small>";
    $("gapVal").classList.toggle("inear",inner);$("earBlock").classList.toggle("live",inner);
    $("earHint").textContent=!inner?"在耳朵正侧把距离调到 5 mm 以内，声源进入耳道。":
      gap<0?"声源在"+side+"耳道内 "+depth+" mm，鼓膜在 25 mm 处。":"声源在"+side+"耳道口外 "+Math.round(gap)+" mm。";
    [$("az"),$("el"),$("gap")].forEach(rangePaint);
    document.querySelectorAll("[data-az]").forEach(b=>b.setAttribute("aria-pressed",
      String(Math.abs(earWrap(pose.az-Number(b.dataset.az)))<.6 && Math.abs(pose.el)<.6)));
    requestPose();requestField();syncStatus();
  }
  function setMode(mode) {
    state.mode=mode;
    document.querySelectorAll("[data-mode]").forEach(b=>{
      const on=b.dataset.mode===mode;b.setAttribute("aria-pressed",String(on));b.classList.toggle("active",on);
    });
    message({kind:"mode",mode});syncStatus();
  }
  function setEar(name,value) {
    state.ear=name;
    if(value!==undefined)state.earParam[name]=clamp(Math.round(value),0,100);
    document.querySelectorAll("[data-ear]").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.ear===name)));
    $("earParamLabel").textContent=earParamName[name];
    $("earParam").value=state.earParam[name];rangePaint($("earParam"));
    $("earParamVal").textContent=state.earParam[name]+"%";
    requestPose();
  }
  function volume(value) {
    state.vol=clamp(Math.round(value),0,100);if(state.vol)state.lastVol=state.vol;
    $("vol").value=state.vol;rangePaint($("vol"));$("volVal").textContent=state.vol+"%";
    icon("mute",state.vol?"volume":"mute");$("mute").setAttribute("aria-label",state.vol?"静音":"恢复音量");
    // About unity at the default 65%: the programme plays at its own level and the limiter
    // is a guard for rare peaks. A large make-up gain here turns it into a compressor.
    message({kind:"volume",value:2.5*(state.vol/100)**2*10**(state.inputGainDb/20)});
  }
  function setMatch() {
    state.match=!state.match;$("match").setAttribute("aria-checked",String(state.match));
    $("matchHint").textContent=state.match?"当前位置匹配":"保留距离增益";requestPose();
  }
  function setTone() {
    state.tone=!state.tone;$("tone").setAttribute("aria-checked",String(state.tone));
    $("toneHint").textContent=state.tone?"近耳平均":"未均衡";
    if(model){model.setTone(state.tone);requestPose();}
  }
  function paintPlay() {
    icon("play",state.playing?"pause":"play");
    const empty=state.input==="none" && !state.live;
    $("play").setAttribute("aria-label",empty?"打开音频":state.playing?"暂停":"播放");
    $("play").title=!state.ready?"正在载入双耳响应":empty?"打开音频文件":(state.playing?"暂停":"播放")+"（空格）";
    syncStatus();requestField();requestWave();
  }
  function setLoop() {
    if(state.input==="none")return;
    state.loop=!state.loop;
    if(state.loop)state.loopStart=clamp(state.position,0,Math.max(0,state.duration-8));
    $("loop").setAttribute("aria-pressed",String(state.loop));
    $("loop").title=state.loop?"关闭 8 秒片段循环":"从当前位置循环 8 秒";
    requestWave();
  }
  function seek(t,moveLoop=true) {
    state.position=clamp(t,0,Math.max(0,state.duration-.01));
    if(state.loop && moveLoop)state.loopStart=clamp(state.position,0,Math.max(0,state.duration-8));
    if(audio.readyState>=1)audio.currentTime=state.position;
    message({kind:"clear"});showTime();requestWave();
  }
  function showTime() {
    $("timeNow").textContent=formatTime(state.position);$("timeEnd").textContent="/ "+formatTime(state.duration);
    $("seek").max=state.duration;$("seek").value=state.position;
    $("seek").setAttribute("aria-valuetext",formatTime(state.position)+" / "+formatTime(state.duration));
  }
  function meter(m) {if(m?.kind==="meter"){meterL=m.l;meterR=m.r;}}

  // Other inputs are given the same peak headroom as the bundled track.
  const bundled={name:config.track||"",info:"单声道音源 · 48 kHz",url:null,track:null,start:trackStart};
  const idle={name:"未载入音频",info:"打开音频文件，或使用麦克风",gainDb:0,settled:true};
  // Without a bundled track, inputs are aligned to the peak level that track had.
  const referencePeak=()=>bundled.track?peakDb(bundled.track.peaks):-4.3;
  let fallbackCorrelation=null;
  const micInput={name:"麦克风输入",info:"实时输入 · 下混单声道",gainDb:0,settled:false};
  let current=hasBundled?{name:bundled.name,info:bundled.info,gainDb:0,settled:true}:idle;
  const peakDb=peaks=>20*Math.log10(Math.max(1.e-6,peaks.reduce((top,v)=>Math.max(top,v),0)));
  const decibel=x=>(x<0?"−":"+")+Math.abs(x).toFixed(0)+" dB";
  function notice(text) {
    if(state.fault)return;
    $("problem").textContent=text;$("problem").hidden=false;
    clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>{if(!state.fault)$("problem").hidden=true;},7000);
  }
  function showInput() {
    const src=state.live?micInput:current;
    $("trackName").textContent=src.name;$("trackName").title=src.name;
    $("trackInfo").textContent=src.info+(!src.settled?" · 电平校准中":Math.abs(src.gainDb)>=.5?" · 电平 "+decibel(src.gainDb):"");
    $("useBundled").hidden=!hasBundled || state.input==="bundled";
    $("mic").setAttribute("aria-pressed",String(state.live));
    state.inputGainDb=src.gainDb;volume(state.vol);
  }
  // One measurement over the first few seconds of signal, then the gain stays put. Later
  // peaks may exceed what was seen, so 6 dB are kept in hand.
  function calibrate(src,ceiling) {src.settled=false;state.calib={src,peak:0,n:0,ceiling,frames:new Float32Array(60*scope.length)};}
  function sampleLevel() {
    const c=state.calib;
    if(!c || !analyser || !(state.live?c.src===micInput:state.playing && c.src===current))return;
    analyser.getFloatTimeDomainData(scope);
    let ms=0,top=0;
    for(let i=0;i<scope.length;i++){ms+=scope[i]*scope[i];top=Math.max(top,Math.abs(scope[i]));}
    ms/=scope.length;
    if(ms<1.e-5)return;
    c.frames.set(scope,c.n*scope.length);c.peak=Math.max(c.peak,top);
    if(++c.n<60)return;
    c.src.gainDb=clamp(referencePeak()-peakDb([c.peak])-6,-40,c.ceiling);
    c.src.settled=true;state.calib=null;showInput();
    // The same frames give this input's own spectrum for loudness matching.
    try {
      const correlation=earTrackMetadata(c.frames,48000,scope.length).correlation;
      if(c.src===current)track.correlation=correlation;
      model.setTrack(correlation);requestPose();
    } catch(_) {}
  }
  function mixdown(buffer) {
    const out=new Float32Array(buffer.length), n=buffer.numberOfChannels;
    for(let c=0;c<n;c++){const data=buffer.getChannelData(c);for(let i=0;i<out.length;i++)out[i]+=data[i]/n;}
    return out;
  }
  function swapSource(url,position) {
    return new Promise((done,fail)=>{
      const clear=()=>{audio.removeEventListener("loadedmetadata",ok);audio.removeEventListener("error",bad);};
      const ok=()=>{clear();Number.isFinite(audio.duration) && audio.duration>0?done():fail(Error("读不到这个文件的时长。"));};
      const bad=()=>{clear();fail(Error("浏览器无法解码这个文件。"));};
      audio.addEventListener("loadedmetadata",ok);audio.addEventListener("error",bad);
      state.position=position;audio.src=url;audio.load();
    });
  }
  function adopt(meta,entry) {
    track=meta;model.setTrack(meta.correlation);current=entry;
    if(state.loop)setLoop();
    state.duration=audio.duration;state.position=audio.currentTime;
    if(state.calib?.src!==micInput)state.calib=null;
    showInput();if(!entry.settled)calibrate(entry,20);
    requestPose();showTime();requestWave();
  }
  async function openFile(file) {
    if(!file || !state.ready || state.opening || state.starting)return;
    state.opening=true;stopMic();audio.pause();syncStatus();
    const back={url:audio.src,position:state.position}, url=URL.createObjectURL(file);
    try {
      await swapSource(url,0);
      let meta=null;
      if(file.size<=analyseBytes && audio.duration<=analyseSeconds) {
        try {
          const decoded=await new OfflineAudioContext(1,1,48000).decodeAudioData(await file.arrayBuffer());
          meta=earTrackMetadata(mixdown(decoded));
        } catch(_) {}
      }
      if(userUrl)URL.revokeObjectURL(userUrl);
      userUrl=url;state.input="file";
      const info="本地文件 · 下混单声道";
      if(meta)adopt(meta,{name:file.name,info,gainDb:clamp(referencePeak()-peakDb(meta.peaks),-40,20),settled:true});
      else adopt({duration:audio.duration,peaks:null,correlation:fallbackCorrelation},{name:file.name,info,gainDb:-4,settled:false});
      if(!state.fault)$("problem").hidden=true;
    } catch(err) {
      URL.revokeObjectURL(url);
      if(state.input==="none"){audio.removeAttribute("src");audio.load();state.position=0;}
      else await swapSource(back.url,back.position).catch(()=>{});
      notice(err.message);
    } finally {state.opening=false;syncStatus();}
  }
  async function useBundled() {
    if(!hasBundled || state.input==="bundled" || state.opening || state.starting)return;
    state.opening=true;stopMic();audio.pause();syncStatus();
    try {
      await swapSource(bundled.url,bundled.start);
      if(userUrl)URL.revokeObjectURL(userUrl);
      userUrl=null;state.input="bundled";
      adopt(bundled.track,{name:bundled.name,info:bundled.info,gainDb:0,settled:true});
    } catch(_) {issue("内置音轨读取失败。");}
    finally {state.opening=false;syncStatus();}
  }
  function stopMic() {
    if(!state.live)return;
    micStream.getTracks().forEach(t=>{t.onended=null;t.stop();});micSource.disconnect();micStream=micSource=null;
    state.live=false;state.calib=null;
    message({kind:"clear"});
    if(ctx.state==="running" && audio.paused)ctx.suspend().catch(()=>{});
    model.setTrack(track.correlation);requestPose();
    showInput();if(!current.settled)calibrate(current,20);
    syncStatus();requestField();
  }
  async function toggleMic() {
    if(state.live){stopMic();return;}
    if(!state.ready || state.starting || state.opening)return;
    if(!navigator.mediaDevices?.getUserMedia){notice("这个页面环境不允许使用麦克风。");return;}
    state.starting=state.micPending=true;syncStatus();
    let stream;
    try {
      audio.pause();
      stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false}});
      ensureGraph();
      await Promise.all([ctx.resume(),graphPromise]);
      micStream=stream;micSource=ctx.createMediaStreamSource(stream);
      stream.getAudioTracks().forEach(t=>{t.onended=stopMic;});
      state.live=true;micInput.gainDb=0;calibrate(micInput,12);
      if(!state.fault)$("problem").hidden=true;
      showInput();settle();
      micSource.connect(node);micSource.connect(analyser);
    } catch(err) {
      stream?.getTracks().forEach(t=>t.stop());
      notice("麦克风未能开启。"+(err.name==="NotAllowedError"?"请在浏览器里允许本页使用麦克风。":err.message||""));
    } finally {state.starting=state.micPending=false;syncStatus();requestField();}
  }
  function ensureGraph() {
    if(ctx)return;
    const AC=window.AudioContext || window.webkitAudioContext;
    if(!AC)throw Error("当前浏览器不支持 Web Audio。");
    try {ctx=new AC({sampleRate:48000,latencyHint:"interactive"});}
    catch(_){ctx=new AC({latencyHint:"interactive"});}
    source=ctx.createMediaElementSource(audio);
    graphPromise=buildRenderer();
  }
  function compatibility() {
    const core=new EarfieldCore(ctx.sampleRate);
    const legacy=ctx.createScriptProcessor(512,1,2);
    legacy.onaudioprocess=e=>{
      core.process(e.inputBuffer.getChannelData(0),e.outputBuffer.getChannelData(0),e.outputBuffer.getChannelData(1));
      meter(core.meter());
    };
    node=legacy;processor=core;graphType="兼容音频线程";
  }
  async function buildRenderer() {
    if(ctx.audioWorklet) {
      let url;
      try {
        url=embedded?"data:text/javascript;charset=utf-8,"+encodeURIComponent($("worklet-inline").textContent):
                     new URL("dsp.js",location.href).href;
        await ctx.audioWorklet.addModule(url);
        node=new AudioWorkletNode(ctx,"earfield-binaural",{numberOfInputs:1,numberOfOutputs:1,
          channelCount:1,channelCountMode:"explicit",outputChannelCount:[2]});
        node.port.onmessage=e=>meter(e.data);
        node.onprocessorerror=()=>{audio.pause();issue("实时音频处理已中断。");};
        graphType="AudioWorklet";
      } catch (_) {compatibility();}
      finally {if(url?.startsWith("blob:"))URL.revokeObjectURL(url);}
    } else compatibility();
    sendPose();message({kind:"mode",mode:state.mode});volume(state.vol);
    analyser=ctx.createAnalyser();analyser.fftSize=scope.length;
    source.connect(node);source.connect(analyser);node.connect(ctx.destination);
    $("engineSummary").textContent=(ctx.sampleRate/1000)+" kHz";
    $("engineSummary").title=graphType+" · 实时 FIR";
  }
  async function togglePlay() {
    if(!state.ready || state.starting)return;
    if(state.input==="none"){if(state.live)stopMic();else $("filePick").click();return;}
    if(!audio.paused){audio.pause();return;}
    if(state.opening)return;
    stopMic();
    state.starting=true;syncStatus();
    try {
      ensureGraph();settle();
      if(audio.ended)seek(state.loop?state.loopStart:0,false);
      await Promise.all([ctx.resume(),graphPromise,audio.play()]);
      clearTimeout(noticeTimer);state.fault=false;$("problem").hidden=true;
    } catch(err) {
      audio.pause();
      issue("播放未能启动。"+(err.message||"请重试。"));
    } finally {state.starting=false;syncStatus();}
  }

  // The chart has physical dimensions. Project the source onto the horizontal plane.
  function canvasContext(canvas) {
    const rect=canvas.getBoundingClientRect(),dpr=Math.min(2,window.devicePixelRatio||1);
    const w=rect.width,h=rect.height;
    if(!w||!h)return null;
    if(canvas.width!==Math.round(w*dpr) || canvas.height!==Math.round(h*dpr)) {
      canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);
    }
    const g=canvas.getContext("2d");g.setTransform(dpr,0,0,dpr,0,0);g.clearRect(0,0,w,h);
    return {g,w,h};
  }
  function line(g,x,y,xx,yy,color,width=1,dash=[]) {
    g.beginPath();g.strokeStyle=color;g.lineWidth=width;g.setLineDash(dash);g.moveTo(x,y);g.lineTo(xx,yy);g.stroke();g.setLineDash([]);
  }
  function circle(g,x,y,r,stroke,fill,width=1,dash=[]) {
    g.beginPath();g.arc(x,y,Math.max(.1,r),0,2*Math.PI);
    if(fill){g.fillStyle=fill;g.fill();}
    if(stroke){g.strokeStyle=stroke;g.lineWidth=width;g.setLineDash(dash);g.stroke();g.setLineDash([]);}
  }
  function label(g,text,x,y,color,size=10,align="center",mono=false) {
    g.font=(mono?"500 ":"400 ")+size+"px "+(mono?"Consolas,monospace":'"Microsoft YaHei UI","PingFang SC",sans-serif');
    g.fillStyle=color;g.textAlign=align;g.textBaseline="middle";g.fillText(text,x,y);
  }
  function drawField(now=0) {
    const draw=canvasContext($("field"));if(!draw)return;
    const {g,w,h}=draw;
    // Keep the near-ear workspace large, and fit a far, elevated pointer in view.
    const surface=model?model.surface(pose.az,pose.el):76;
    const radius=(surface+pose.gap)/1000*Math.cos(pose.el*rad);
    const wx=Math.sin(pose.az*rad)*radius, wz=Math.cos(pose.az*rad)*radius;
    const scale=Math.min((w-52)/.385,(h-40)/.405,(w*.5-17)/Math.max(.001,Math.abs(wx)),(h*.5-21)/Math.max(.001,Math.abs(wz-.015)));
    const cx=w*.5,cy=h*.5+.015*scale;
    chart={cx,cy,scale,w,h};
    // Fine grid, followed by meter-calibrated polar rings.
    const grid=.025*scale;
    for(let x=cx%grid;x<w;x+=grid)line(g,x,0,x,h,"rgba(151,188,186,.051)");
    for(let y=cy%grid;y<h;y+=grid)line(g,0,y,w,y,"rgba(151,188,186,.051)");
    for(const r of [.05,.1,.15,.20])circle(g,cx,cy,r*scale,r===.20?"#365052":"#293e43",null,1,r===.15?[3,4]:[]);
    for(let deg=0;deg<360;deg+=5){
      const t=deg*rad, major=(deg%30===0),rr=.2*scale;
      line(g,cx+Math.sin(t)*(rr-2),cy-Math.cos(t)*(rr-2),
        cx+Math.sin(t)*(rr+(major?4:1)),cy-Math.cos(t)*(rr+(major?4:1)),major?"#51716c":"#344d4c",1);
    }
    line(g,cx,13,cx,h-14,"#38524f",1,[3,5]);line(g,18,cy,w-18,cy,"#38524f",1,[3,5]);
    if(w>490) {
      for(const rr of [.15,.2])label(g,Math.round(rr*100)+" cm",cx+rr*scale*.76+5,cy-rr*scale*.65-4,"#718b87",9,"left",true);
    }
    label(g,"前",cx,13,"#a3b9b5",11);label(g,"后",cx,h-13,"#8da59f",11);
    label(g,"L",19,cy-12,"#8ba8a2",11,"center",true);label(g,"R",w-19,cy-12,"#8ba8a2",11,"center",true);
    const imgSize=.244*scale;
    if(head.complete && head.naturalWidth)g.drawImage(head,cx-imgSize*.5,cy-.14*scale,imgSize,imgSize);
    else {
      g.beginPath();g.ellipse(cx,cy-.009*scale,.082*scale,.112*scale,0,0,2*Math.PI);
      g.fillStyle="#254641";g.fill();g.strokeStyle="#59977d";g.stroke();
    }
    for(const side of [-1,1]) {
      const x=cx+side*.066045*scale, drum=x-side*.025*scale;
      // The canal of the in-ear models: 25 mm from the mouth to the eardrum.
      line(g,x,cy,drum,cy,"#9bc5b1aa",1.2);line(g,drum,cy-3,drum,cy+3,"#9bc5b1aa",1.2);
      circle(g,x,cy,4,"#7ba89b","#203e38");circle(g,x,cy,1.4,null,"#9bc5b1");
    }
    const sx=cx+wx*scale, sy=cy-wz*scale;
    const x=clamp(sx,13,w-13),y=clamp(sy,13,h-13);
    line(g,cx,cy,x,y,"#c38e58",1,[3,5]);circle(g,cx,cy,2,null,"#e2c098");
    const pulse=(state.playing||state.live)&&!reduced.matches?(Math.sin(now/380)+1)*1.7:1;
    circle(g,x,y,18+pulse,"rgba(255,190,118,.25)","rgba(255,188,110,.045)");
    circle(g,x,y,12,"#966c45","rgba(255,188,110,.12)");circle(g,x,y,6.5,"#ffd6a3","#ffb55f",1.4);
    const left=x<cx,sgn=left?-1:1;
    const tx=clamp(x+sgn*36,28,w-28),ty=clamp(y-28,30,h-33);
    line(g,x+sgn*6,y-6,tx,ty,"#ba8958");
    const bw=43,bx=clamp(left?tx-bw:tx,3,w-bw-3);
    g.beginPath();g.roundRect(bx,ty-10,bw,20,4);g.fillStyle="#30291f";g.fill();g.strokeStyle="#805e39";g.lineWidth=1;g.stroke();
    label(g,"声源",bx+bw/2,ty,"#ffd29d",10);
    const ruler=.05*scale,rx=w-20-ruler,ry=h-19;
    line(g,rx,ry,rx+ruler,ry,"#64817c");line(g,rx,ry-3,rx,ry+3,"#64817c");line(g,rx+ruler,ry-3,rx+ruler,ry+3,"#64817c");
    label(g,"50 mm",rx+ruler/2,ry-9,"#819b96",9,"center",true);
  }
  function requestField(){if(!fieldRequest)fieldRequest=requestAnimationFrame(t=>{fieldRequest=0;drawField(t);});}
  function movePoint(ev) {
    if(!chart || !model)return;
    const b=$("field").getBoundingClientRect(),dx=(ev.clientX-b.left-chart.cx)/chart.scale,
          dz=(chart.cy-(ev.clientY-b.top))/chart.scale;
    const radius=Math.hypot(dx,dz);
    const az=radius<.004?pose.az:Math.atan2(dx,dz)/rad;
    const gap=radius*1000/Math.cos(pose.el*rad)-model.surface(az,pose.el);
    // Near the ear the pointer follows the ear axis, measured in the horizontal plane.
    const side=dx<0?-1:1, along=(side*dx-.0660454)*1000;
    if(along<outer && Math.abs(dz)<.012)setPose(side*90,0,along);
    else setPose(az,pose.el,Math.max(gap,outer));
  }
  function drawWave() {
    const draw=canvasContext($("wave"));if(!draw)return;
    const {g,w,h}=draw, pos=state.duration?state.position/state.duration:0,mid=h*.53;
    if(!track){line(g,0,mid,w,mid,"#436961");return;}
    if(state.loop) {
      const x=w*state.loopStart/state.duration,end=w*Math.min(state.duration,state.loopStart+8)/state.duration;
      g.fillStyle="#dfaf7330";g.fillRect(x,0,Math.max(2,end-x),h);
      line(g,x,2,end,2,"#dda96d",2);
    }
    const n=track.peaks?Math.floor(w/3.5):0;
    if(!n)line(g,0,mid,w,mid,"#436961");
    for(let i=0;i<n;i++) {
      const lo=Math.floor(i*track.peaks.length/n),hi=Math.max(lo+1,Math.floor((i+1)*track.peaks.length/n));
      let amp=0;for(let j=lo;j<hi && j<track.peaks.length;j++)amp=Math.max(amp,track.peaks[j]);
      const height=1.4+Math.pow(clamp((20*Math.log10(Math.max(amp,.0001))+65)/65,0,1),1.6)*(h*.44-1.4);
      const x=(i+.5)*w/n;line(g,x,mid-height,x,mid+height,(i/n<pos)?"#64cbb1":"#405859",2);
    }
    const x=clamp(pos*w,1,w-1);line(g,x,1,x,h-1,"#c1f9e8",1.2);
    g.beginPath();g.moveTo(x-3.5,0);g.lineTo(x+3.5,0);g.lineTo(x,5);g.closePath();g.fillStyle="#c1f9e8";g.fill();
  }
  function requestWave(){if(!waveRequest)waveRequest=requestAnimationFrame(()=>{waveRequest=0;drawWave();});}
  function updateMeter(k,value) {
    const db=value>1.e-5?20*Math.log10(value):-Infinity;
    $("m"+k).style.width=clamp((db+60)/60*100,0,100)+"%";
    $("d"+k).textContent=db<=-80?"−∞":db.toFixed(1).replace("-","−");
  }
  let lastTick=0;
  function tick(now) {
    if(now-lastTick>=45) {
      lastTick=now;
      if(state.playing) {
        if(state.loop && audio.currentTime>=Math.min(state.duration,state.loopStart+8)-.02)seek(state.loopStart,false);
        else state.position=audio.currentTime;
        showTime();requestWave();if(!reduced.matches)requestField();
      } else if(state.live){if(!reduced.matches)requestField();}
      else {meterL=0;meterR=0;}
      sampleLevel();
      updateMeter("l",meterL);updateMeter("r",meterR);
    }
    requestAnimationFrame(tick);
  }
  const field=$("field");
  field.addEventListener("pointerdown",e=>{
    if(!model || e.button!==0)return;activePointer=e.pointerId;field.setPointerCapture(e.pointerId);
    field.focus({preventScroll:true});movePoint(e);
  });
  field.addEventListener("pointermove",e=>{if(e.pointerId===activePointer)movePoint(e);});
  const endDrag=e=>{if(e.pointerId===activePointer)activePointer=null;};
  field.addEventListener("lostpointercapture",endDrag);field.addEventListener("pointerup",endDrag);
  field.addEventListener("pointercancel",endDrag);
  field.addEventListener("wheel",e=>{e.preventDefault();setPose(pose.az,pose.el,pose.gap+Math.sign(e.deltaY)*(pose.gap>60?4:pose.gap>8?2:1));},{passive:false});
  field.addEventListener("keydown",e=>{
    const n=e.shiftKey?5:1;
    if(e.key==="ArrowLeft" || e.key==="ArrowRight")setPose(earWrap(pose.az+(e.key==="ArrowLeft"?-n:n)),pose.el,Math.max(pose.gap,outer));
    else if(e.key==="ArrowUp" || e.key==="ArrowDown")setPose(pose.az,pose.el,pose.gap+(e.key==="ArrowUp"?n:-n));
    else return;
    e.preventDefault();
  });
  $("gap").oninput=e=>setPose(pose.az,pose.el,+e.target.value);
  // Turning away from the ear axis first withdraws the source to the canal mouth layer.
  $("az").oninput=e=>setPose(+e.target.value,pose.el,Math.max(pose.gap,outer));
  $("el").oninput=e=>setPose(pose.az,+e.target.value,Math.max(pose.gap,outer));
  $("earParam").oninput=e=>setEar(state.ear,e.target.value);
  document.querySelectorAll("[data-ear]").forEach(b=>b.onclick=()=>setEar(b.dataset.ear));
  $("reset").onclick=()=>setPose(-90,0,20);
  document.querySelectorAll("[data-az]").forEach(b=>b.onclick=()=>{
    const az=Number(b.dataset.az);setPose(az,0,Math.abs(az)===90?pose.gap:Math.max(pose.gap,outer));});
  document.querySelectorAll("[data-mode]").forEach(b=>b.onclick=()=>setMode(b.dataset.mode));
  $("match").onclick=setMatch;$("tone").onclick=setTone;$("play").onclick=togglePlay;$("loop").onclick=setLoop;
  $("vol").oninput=e=>volume(e.target.value);$("mute").onclick=()=>volume(state.vol?0:state.lastVol||65);
  $("seek").oninput=e=>seek(Number(e.target.value));
  $("openFile").onclick=()=>$("filePick").click();
  $("filePick").onchange=e=>{const file=e.target.files[0];e.target.value="";openFile(file);};
  $("mic").onclick=toggleMic;$("useBundled").onclick=useBundled;
  document.addEventListener("dragover",e=>{if(e.dataTransfer?.types.includes("Files"))e.preventDefault();});
  document.addEventListener("drop",e=>{const file=e.dataTransfer?.files?.[0];if(file){e.preventDefault();openFile(file);}});
  $("openHelp").onclick=()=>$("help").showModal();$("closeHelp").onclick=()=>$("help").close();
  $("help").addEventListener("click",e=>{if(e.target===$("help")){
    const b=$("help").getBoundingClientRect();if(e.clientX<b.left||e.clientX>b.right||e.clientY<b.top||e.clientY>b.bottom)$("help").close();
  }});
  document.addEventListener("keydown",e=>{
    if(e.altKey||e.ctrlKey||e.metaKey||e.repeat||$("help").open)return;
    const key=e.key.toLowerCase();
    if(key==="a"||key==="c"){e.preventDefault();setMode(key.toUpperCase());}
    else if(e.code==="Space" && (e.target.matches("[data-mode],[data-az],#play,#field,body,html") ||
      !["BUTTON","INPUT","A"].includes(e.target.tagName))) {e.preventDefault();togglePlay();}
  });
  audio.addEventListener("loadedmetadata",()=>{
    if(Number.isFinite(audio.duration) && audio.duration>0)state.duration=audio.duration;
    audio.currentTime=clamp(state.position,0,state.duration-.01);showTime();requestWave();
  });
  audio.addEventListener("playing",()=>{state.playing=true;paintPlay();});
  audio.addEventListener("pause",()=>{state.playing=false;state.position=audio.currentTime;message({kind:"clear"});
    if(ctx?.state==="running" && audio.paused && !state.live && !state.micPending)ctx.suspend().catch(()=>{});
    showTime();paintPlay();});
  audio.addEventListener("ended",()=>{if(state.loop){seek(state.loopStart,false);togglePlay();}else{state.playing=false;paintPlay();}});
  audio.addEventListener("error",()=>{if(!state.opening && state.input!=="none")issue("音轨读取失败。");});
  const resize=new ResizeObserver(()=>{requestField();requestWave();});resize.observe($("stage"));resize.observe($("timeline"));
  head.onload=requestField;head.src=assetUrl("fabian-top.png","image/png");
  setPose(-90,0,20);setEar(state.ear);volume(65);showInput();showTime();paintPlay();requestAnimationFrame(tick);
  async function load() {
    try {
      let parts=0;
      const total=hasBundled?7:5;
      async function retrieve(name,json=false) {
        const value=await loadAsset(name,json);
        if($("problem").hidden)status("载入声场 "+(++parts)+"/"+total);
        return value;
      }
      const trackLoad=!hasBundled?null:retrieve(bundled.name).then(data=>{
        bundled.url=URL.createObjectURL(new Blob([data],{type:"audio/mpeg"}));
        audio.preload="auto";audio.src=bundled.url;audio.load();
      });
      const [meta,bank,hand,trackData,earMeta,earBank]=await Promise.all([
        retrieve("hrir.json",true),retrieve("hrir.bin"),retrieve("unity-hand.json",true),hasBundled?retrieve("track.json",true):null,
        retrieve("inear.json",true),retrieve("inear.bin"),trackLoad
      ]);
      bundled.track=trackData;fallbackCorrelation=trackData?trackData.correlation:earPinkCorrelation();
      track=trackData || {duration:0,peaks:null,correlation:fallbackCorrelation};
      model=new EarfieldModel(meta,bank,hand,track,{meta:earMeta,bytes:earBank});model.setTone(state.tone);
      state.ready=true;$("play").disabled=false;paintPlay();requestField();requestWave();
    } catch(e){issue(e.message || "无法载入双耳响应，请重试。");}
  }
  load();
})();
