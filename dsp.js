/* The AudioWorklet and the compatibility backend execute this same streaming FIR. */
(() => {
  "use strict";
  class EarfieldCore {
    constructor(sampleRate) {
      this.rate=sampleRate;
      this.size=2048; this.mask=this.size-1; this.write=0;
      this.history=new Float32Array(this.size*2);
      this.leftDelayLine=new Float32Array(this.size);
      this.rightDelayLine=new Float32Array(this.size);
      this.mix=1; this.toMix=1; this.volume=.45; this.toVolume=.45;
      this.peakL=0;this.peakR=0;
      this.limit=1;this.release=1-Math.exp(-1/(sampleRate*.095));
      // Look-ahead limiter. The applied gain is the running mean of a held minimum, so it
      // glides down over `look` samples ahead of a peak instead of stepping at the peak.
      this.look=Math.max(8,Math.round(sampleRate*.0015));this.span=this.look+1;this.at=0;
      this.heldL=new Float32Array(this.span);this.heldR=new Float32Array(this.span);
      this.need=new Float64Array(this.span).fill(1);this.gains=new Float64Array(this.span).fill(1);
      this.gainSum=this.span;this.floor=1;this.floorAge=0;
      this.ramp=1-Math.exp(-1/(sampleRate*.006));
      // A new pose is approached on every sample for a fixed time and then held. Updating
      // the filter in blocks instead steps it at the block rate, which is heard as a tone.
      this.glide=1-Math.exp(-1/(sampleRate*.012));this.glideSamples=Math.round(sampleRate*.012*12);this.moving=0;
      this.common=Math.round(40*sampleRate/48000);
      this.l=null;this.target=null;
    }
    message(m) {
      if(m.kind==="pose") {
        const t=m.params;
        if(t.l.length+256>=this.size) throw Error("FIR length exceeds delay memory.");
        if(!this.l) {
          this.l=new Float32Array(t.l);this.r=new Float32Array(t.r);
          for (const k of ["gainAL","gainAR","gainC","delayL","delayR"]) this[k]=t[k];
        }
        this.target=t;this.moving=this.glideSamples;
      } else if(m.kind==="mode") this.toMix=m.mode==="C"?1:0;
      else if(m.kind==="volume") this.toVolume=m.value;
      else if(m.kind==="settle") {
        // Sent before sound starts again: begin at the targets instead of gliding from the
        // values left when rendering stopped (a previous input's gain, an old position).
        const t=this.target;
        this.mix=this.toMix;this.volume=this.toVolume;this.moving=0;
        if(t) {
          this.l.set(t.l);this.r.set(t.r);
          for (const k of ["gainAL","gainAR","gainC","delayL","delayR"]) this[k]=t[k];
        }
      } else if(m.kind==="clear") {
        this.history.fill(0);this.leftDelayLine.fill(0);this.rightDelayLine.fill(0);
        this.peakL=this.peakR=0;this.limit=1;
        this.heldL.fill(0);this.heldR.fill(0);this.need.fill(1);this.gains.fill(1);
        this.gainSum=this.span;this.floor=1;this.floorAge=0;
      }
    }
    read(line,pos,delay) {
      const i=Math.floor(delay), f=delay-i, b=pos-i, m=this.mask;
      // Four-point Lagrange fractional delay. Measured delays are >=5 samples at 48 kHz.
      return (-f*(f-1)*(f-2)*line[(b+1)&m]+3*(f+1)*(f-1)*(f-2)*line[b&m]
              -3*(f+1)*f*(f-2)*line[(b-1)&m]+(f+1)*f*(f-1)*line[(b-2)&m])/6;
    }
    process(input,left,right) {
      const target=this.target;
      if(!target) {left.fill(0);right.fill(0);return;}
      const history=this.history, l=this.l,r=this.r, m=this.mask, k=this.ramp, g=this.glide;
      let p=this.write, peakL=0,peakR=0;
      for(let i=0;i<left.length;i++) {
        if(this.moving>0) {
          const tl=target.l, tr=target.r;
          if(--this.moving===0) {
            l.set(tl);r.set(tr);
            for (const key of ["gainAL","gainAR","gainC","delayL","delayR"]) this[key]=target[key];
          } else {
            for(let j=0;j<l.length;j++){l[j]+=(tl[j]-l[j])*g;r[j]+=(tr[j]-r[j])*g;}
            this.gainAL+=(target.gainAL-this.gainAL)*g;
            this.gainAR+=(target.gainAR-this.gainAR)*g; this.gainC+=(target.gainC-this.gainC)*g;
            this.delayL+=(target.delayL-this.delayL)*g; this.delayR+=(target.delayR-this.delayR)*g;
          }
        }
        this.mix+=(this.toMix-this.mix)*k; this.volume+=(this.toVolume-this.volume)*k;
        const idx=p+this.size;
        history[p]=history[idx]=input?input[i]:0;
        let yL=0,yR=0;
        for(let j=0;j<l.length;j++){const x=history[idx-j];yL+=l[j]*x;yR+=r[j]*x;}
        this.leftDelayLine[p]=yL;this.rightDelayLine[p]=yR;
        const a=history[idx-this.common]*(1-this.mix);
        const c=this.gainC*this.mix;
        const rawL=(a*this.gainAL+c*this.read(this.leftDelayLine,p,this.delayL))*this.volume;
        const rawR=(a*this.gainAR+c*this.read(this.rightDelayLine,p,this.delayR))*this.volume;
        const required=.87/Math.max(.87,Math.abs(rawL),Math.abs(rawR));
        const q=this.at, span=this.span, need=this.need;
        need[q]=required;this.heldL[q]=rawL;this.heldR[q]=rawR;
        if(required<=this.floor){this.floor=required;this.floorAge=0;}
        else if(++this.floorAge>this.look) {
          let low=1,age=0;
          for(let j=0;j<span;j++){const v=need[q>=j?q-j:q-j+span];if(v<low){low=v;age=j;}}
          this.floor=low;this.floorAge=age;
        }
        this.limit = this.floor<this.limit?this.floor:this.limit+(this.floor-this.limit)*this.release;
        this.gainSum+=this.limit-this.gains[q];this.gains[q]=this.limit;
        const gain=Math.min(1,this.gainSum/span), out=q+1===span?0:q+1;
        left[i]=this.heldL[out]*gain; right[i]=this.heldR[out]*gain;
        this.at=out;
        peakL=Math.max(peakL,Math.abs(left[i]));peakR=Math.max(peakR,Math.abs(right[i]));
        p=(p+1)&m;
      }
      this.write=p;this.peakL=Math.max(this.peakL,peakL);this.peakR=Math.max(this.peakR,peakR);
    }
    meter() {
      const v={kind:"meter",l:this.peakL,r:this.peakR};
      this.peakL=this.peakR=0;return v;
    }
  }
  globalThis.EarfieldCore=EarfieldCore;
  if(typeof registerProcessor==="function") {
    class EarfieldProcessor extends AudioWorkletProcessor {
      constructor(){super();this.core=new EarfieldCore(sampleRate);this.frames=0;
        this.port.onmessage=e=>this.core.message(e.data);}
      process(inputs,outputs) {
        const stereo=outputs[0];
        if(stereo.length===2) this.core.process(inputs[0][0],stereo[0],stereo[1]);
        this.frames+=stereo[0]?.length||0;
        if(this.frames>=sampleRate/22) {this.port.postMessage(this.core.meter());this.frames=0;}
        return true;
      }
    }
    registerProcessor("earfield-binaural",EarfieldProcessor);
  }
})();
