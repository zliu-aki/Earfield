/* Angles are expressed in the listener's coordinates. Positive azimuth is right. */
(() => {
  "use strict";
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const wrap = x => ((x + 180) % 360 + 360) % 360 - 180;
  const radians = Math.PI / 180;
  // Share (in dB) of the physical rise inside the canal that natural gain keeps. Any rise
  // lifts the quiet parts of a recording by the same amount, noise and all, so it is small.
  const EAR_NATURAL = .1;

  function interval(axis, v, log = false) {
    v = clamp(v, axis[0], axis[axis.length - 1]);
    let i = 0;
    while (i < axis.length - 2 && v > axis[i + 1]) i++;
    const t = log ? Math.log(v / axis[i]) / Math.log(axis[i + 1] / axis[i])
                  : (v - axis[i]) / (axis[i + 1] - axis[i]);
    return [[i, 1 - t], [i + 1, t]];
  }
  function angular(azAxis, elAxis, az, el) {
    const azStep = azAxis[1] - azAxis[0];
    const f = (wrap(az) - azAxis[0]) / azStep;
    const a0 = Math.floor(f) % azAxis.length;
    const t = f - Math.floor(f);
    const list = [];
    for (const [e, we] of interval(elAxis, el)) {
      if (we * (1-t) > 0) list.push([e, a0, we * (1-t)]);
      if (we * t > 0) list.push([e, (a0+1) % azAxis.length, we*t]);
    }
    return list;
  }
  function resampleKernel(samples, ratio) {
    if (ratio === 1) return samples;
    const out = new Float32Array(Math.ceil(samples.length * ratio));
    const cutoff = Math.min(1,ratio);
    for (let i=0; i<out.length;i++) {
      const x=i/ratio;
      for (let j=Math.max(0,Math.ceil(x-12)); j<=Math.min(samples.length-1,Math.floor(x+12));j++) {
        const dt=x-j, u=dt*cutoff;
        const sinc=Math.abs(u)<1.e-7?1:Math.sin(Math.PI*u)/(Math.PI*u);
        const window=.5+.5*Math.cos(Math.PI*dt/12);
        out[i] += samples[j]*sinc*cutoff*window/ratio;
      }
    }
    return out;
  }
  function fft(re,im) {
    const n=re.length;
    for(let i=1,j=0;i<n;i++) {
      let bit=n>>1;
      for(;j&bit;bit>>=1)j^=bit;
      j^=bit;
      if(i<j){let t=re[i];re[i]=re[j];re[j]=t;t=im[i];im[i]=im[j];im[j]=t;}
    }
    for(let len=2;len<=n;len<<=1) {
      const half=len>>1, wr=Math.cos(2*Math.PI/len), wi=-Math.sin(2*Math.PI/len);
      for(let i=0;i<n;i+=len) {
        let cr=1,ci=0;
        for(let k=0;k<half;k++) {
          const a=i+k,b=a+half, xr=re[b]*cr-im[b]*ci, xi=re[b]*ci+im[b]*cr;
          re[b]=re[a]-xr;im[b]=im[a]-xi;re[a]+=xr;im[a]+=xi;
          const t=cr*wr-ci*wi;ci=cr*wi+ci*wr;cr=t;
        }
      }
    }
  }
  // Waveform and K-weighted autocorrelation of a mono 48 kHz signal. This is the
  // browser counterpart of make_track_metadata.py and returns the fields of track.json.
  const K_WEIGHT=[[[1.53512485958697,-2.69169618940638,1.19839281085285],[1,-1.69065929318241,.73248077421585]],
                  [[1,-2,1],[1,-1.99004745483398,.99007225036621]]];
  function trackMetadata(samples,rate=48000,hop=Math.floor(rate/4)) {
    const n=4096, half=n/2, lags=512, len=samples.length;
    if(len<n) throw new Error("音频太短，无法分析。");
    const peaks=new Array(1000);
    for(let i=0;i<1000;i++) {
      let top=0;
      for(let j=Math.floor(i*len/1000),end=Math.floor((i+1)*len/1000);j<end;j++) {
        const v=Math.abs(samples[j]);if(v>top)top=v;
      }
      peaks[i]=top;
    }
    const window=new Float64Array(n),power=new Float64Array(half+1),re=new Float64Array(n),im=new Float64Array(n);
    for(let i=0;i<n;i++)window[i]=.5-.5*Math.cos(2*Math.PI*i/(n-1));
    for(let start=0;start<Math.max(1,len-n);start+=hop) {
      for(let i=0;i<n;i++){re[i]=samples[start+i]*window[i];im[i]=0;}
      fft(re,im);
      for(let k=0;k<=half;k++)power[k]+=re[k]*re[k]+im[k]*im[k];
    }
    return {duration:len/rate,peaks,correlation:weightedCorrelation(power,n,lags)};
  }
  // K-weights a power spectrum (bins 0..n/2 of an n-point transform at 48 kHz) and returns
  // its autocorrelation, normalised at lag zero.
  function weightedCorrelation(power,n,lags) {
    const half=n/2;
    for(let k=0;k<=half;k++) {
      const w=Math.PI*k/half,c1=Math.cos(w),s1=Math.sin(w),c2=Math.cos(2*w),s2=Math.sin(2*w);
      for(const [b,a] of K_WEIGHT)
        power[k]*=((b[0]+b[1]*c1+b[2]*c2)**2+(b[1]*s1+b[2]*s2)**2)/((a[0]+a[1]*c1+a[2]*c2)**2+(a[1]*s1+a[2]*s2)**2);
    }
    const cosine=new Float64Array(n),correlation=new Array(lags);
    for(let i=0;i<n;i++)cosine[i]=Math.cos(2*Math.PI*i/n);
    for(let m=0;m<lags;m++) {
      let sum=power[0]+(m&1?-1:1)*power[half];
      for(let k=1;k<half;k++)sum+=2*power[k]*cosine[(k*m)&(n-1)];
      correlation[m]=sum/n;
    }
    const zero=correlation[0];
    if(!(zero>0)) throw new Error("音频没有可用于响度匹配的信号。");
    return correlation.map(v=>v/zero);
  }
  // Stand-in programme spectrum before any audio has been analysed: pink noise, 20 Hz-20 kHz.
  function pinkCorrelation() {
    const n=4096, power=new Float64Array(n/2+1);
    for(let k=1;k<=n/2;k++){const f=k*48000/n;if(f>=20 && f<=20000)power[k]=1/k;}
    return weightedCorrelation(power,n,512);
  }
  class EarfieldModel {
    constructor(meta, bytes, hand, track, ear=null) {
      this.meta=meta; this.bank=new Float32Array(bytes); this.hand=hand;
      this.corr=track.correlation;
      if(this.bank.length !== meta.count*2*(meta.taps+1) || this.corr.length < meta.taps)
        throw new Error("声场数据长度不完整，请重新载入。");
      // Optional continuation of the ear axis through the canal mouth (see inear.json).
      this.ear=null;this.eq=null;this.tone=true;
      if(ear) {
        const e=ear.meta, bank=new Float32Array(ear.bytes);
        if(e.taps!==meta.taps || e.rate!==meta.rate ||
           bank.length!==e.models.length*e.sides.length*e.sMm.length*e.param.length*2*(e.taps+1))
          throw new Error("耳内数据长度不完整，请重新载入。");
        this.ear={meta:e,bank};
        if(e.headphoneEq)this.eq=Float32Array.from(e.headphoneEq.taps);
      }
      this.setTrack(track.correlation);
    }
    setTrack(correlation) {
      // Loudness matching and the natural-gain reference both follow the programme spectrum.
      if(correlation.length<this.meta.taps) throw new Error("音轨特征长度不足。");
      this.corr=correlation;
      const ref=this.shape(this.raw(-90,0,20));
      this.aRef=Math.hypot(ref.aL,ref.aR)/Math.SQRT2;
      this.cRef=this.rms(ref.l,ref.r);
      // Natural gain is scaled so that the loudest exterior point, at the ear, plays at
      // the matched level. Everything farther away is quieter; nothing is lifted above it.
      const near=this.shape(this.raw(-90,0,this.meta.gapMm[0]));
      this.pad=Math.min(1,this.cRef/this.rms(near.l,near.r));
    }
    setTone(on) {this.tone=on;this.setTrack(this.corr);}
    shape(p) {
      // Headphones already carry the ear's own resonance. The equaliser removes the mean
      // near-ear response of the lateral region; the result keeps the length of the bank.
      if(!this.tone || !this.eq) return p;
      const q=this.eq;
      for (const ear of ["l","r"]) {
        const h=p[ear], out=new Float32Array(h.length);
        for(let i=0;i<h.length;i++) {
          const v=h[i];
          if(v!==0) for(let k=0,end=Math.min(q.length,h.length-i);k<end;k++) out[i+k]+=v*q[k];
        }
        p[ear]=out;
      }
      return p;
    }
    surface(az,el) {
      const m=this.meta;
      let r=0;
      for (const [e,a,w] of angular(m.azimuthDeg,m.elevationDeg,az,el))
        r+=m.surfaceMm[e*m.azimuthDeg.length+a]*w;
      return r;
    }
    raw(az,el,gap) {
      const m=this.meta, n=m.taps, ng=m.gapMm.length, na=m.azimuthDeg.length;
      const l=new Float32Array(n),r=new Float32Array(n);
      let dl=0,dr=0;
      const gaps=interval(m.gapMm,gap,true);
      const dir=angular(m.azimuthDeg,m.elevationDeg,az,el);
      let surface=0;
      for (const [e,a,w0] of dir) {
        surface+=w0*m.surfaceMm[e*na+a];
        for (const [g,w1] of gaps) {
          const w=w0*w1;
          if(w===0) continue;
          const left=((e*na+a)*ng+g)*2*(n+1), right=left+n+1;
          dl+=this.bank[left]*w; dr+=this.bank[right]*w;
          for(let j=0;j<n;j++) {
            l[j]+=w*this.bank[left+1+j];
            r[j]+=w*this.bank[right+1+j];
          }
        }
      }
      const radiusM=(surface+gap)/1000;
      const u=this.hand;
      const att=clamp((u.maxDistanceM-radiusM)/(u.maxDistanceM-u.minDistanceM),0,1);
      let aL=0,aR=0;
      for (const [e,a,w] of angular(u.azimuthDeg,u.elevationDeg,az,el)) {
        aL+=u.gains[e][a][0]*w*att; aR+=u.gains[e][a][1]*w*att;
      }
      return {l,r,dl,dr,aL,aR,att,radiusM};
    }
    get earLimitMm() {return this.ear?this.ear.meta.sMm[this.ear.meta.sMm.length-1]:this.meta.gapMm[0];}
    inside(side,s,name,param) {
      // s runs from the outermost bank layer down to the deepest tabulated position.
      const {meta:m,bank}=this.ear, n=m.taps, ns=m.sMm.length, np=m.param.length;
      const model=Math.max(0,m.models.indexOf(name));
      const fs=clamp((m.sMm[0]-s)/(m.sMm[0]-m.sMm[ns-1]),0,1)*(ns-1);
      const s0=Math.min(ns-2,Math.floor(fs)), ts=fs-s0;
      const fp=clamp(param,0,1)*(np-1), p0=Math.min(np-2,Math.floor(fp)), tp=fp-p0;
      const l=new Float32Array(n),r=new Float32Array(n);
      let dl=0,dr=0;
      for (const [si,ws] of [[s0,1-ts],[s0+1,ts]]) for (const [pi,wp] of [[p0,1-tp],[p0+1,tp]]) {
        const w=ws*wp;
        if(w===0) continue;
        const left=(((model*m.sides.length+side)*ns+si)*np+pi)*2*(n+1), right=left+n+1;
        dl+=bank[left]*w; dr+=bank[right]*w;
        for(let j=0;j<n;j++) {l[j]+=w*bank[left+1+j]; r[j]+=w*bank[right+1+j];}
      }
      return {l,r,dl,dr};
    }
    rms(l,r) {
      // Expected stereo power of this pair for the actual mono track, K-weighted.
      // A delay on one ear preserves its energy; cross-ear terms are not included.
      let energy=0;
      for(let k=0;k<l.length;k++) {
        let cross=0;
        for(let j=k;j<l.length;j++) cross+=l[j]*l[j-k]+r[j]*r[j-k];
        energy+=cross*this.corr[k]*(k===0?1:2);
      }
      return Math.sqrt(Math.max(energy*.5,1.e-10));
    }
    make(az,el,gap,matched,rate=48000,ear=null) {
      // A has no in-ear rendering and stays at the innermost exterior layer.
      const outer=this.meta.gapMm[0];
      const p=this.shape(this.raw(az,el,Math.max(gap,outer)));
      let cPower=this.cRef;
      if(ear && this.ear && gap<outer) {
        // Inside the ear the true gain runs tens of dB past the mouth. With natural gain
        // only EAR_NATURAL of that rise (in dB) is kept.
        const outside=matched?0:this.rms(p.l,p.r);
        Object.assign(p,this.shape(this.inside(az<0?0:1,gap,ear.model,ear.param)));
        if(!matched) cPower*=Math.pow(this.rms(p.l,p.r)/outside,1-EAR_NATURAL);
      }
      const aPower=matched?Math.max(Math.hypot(p.aL,p.aR)/Math.SQRT2,1.e-8):this.aRef;
      if(matched) cPower=this.rms(p.l,p.r);
      // Keep a continuous fade into A's true 22 cm cutoff even in matched mode.
      const aTrim=(matched?Math.min(1,p.att/.075):1)/aPower;
      const ratio=rate/this.meta.rate;
      p.l=resampleKernel(p.l,ratio);p.r=resampleKernel(p.r,ratio);
      // The level is written into the kernel. Gliding a gain down while the kernel it
      // belongs to glides up passes through a product larger than either end.
      const pad=matched?1:this.pad, level=pad/cPower;
      for(let i=0;i<p.l.length;i++){p.l[i]*=level;p.r[i]*=level;}
      return {l:p.l,r:p.r,delayL:p.dl*ratio,delayR:p.dr*ratio,
              gainC:1,gainAL:p.aL*aTrim*pad,gainAR:p.aR*aTrim*pad};
    }
  }
  Object.assign(globalThis,{EarfieldModel,earTrackMetadata:trackMetadata,earPinkCorrelation:pinkCorrelation,earClamp:clamp,earWrap:wrap,earRad:radians});
})();
