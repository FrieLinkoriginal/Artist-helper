/*
 * Shared canvas-to-video exporter for Art Helper apps.
 * Preferred path: WebCodecs -> VP9/VP8 frames -> WebM container (no desktop capture).
 * Fallback: MediaRecorder on a canvas-only stream for browsers without WebCodecs,
 * and for exports that need browser-managed audio or alpha-channel preservation.
 */
(function(){
  'use strict';

  const encoderSupport=()=>typeof VideoEncoder!=='undefined'&&typeof VideoFrame!=='undefined';
  const bytes=(...parts)=>{
    const size=parts.reduce((n,p)=>n+p.length,0),out=new Uint8Array(size);let at=0;
    for(const p of parts){out.set(p,at);at+=p.length}return out;
  };
  const id=n=>{let a=[];while(n){a.unshift(n&255);n=Math.floor(n/256)}return new Uint8Array(a.length?a:[0])};
  function vint(n){
    for(let width=1;width<=8;width++){
      const max=Math.pow(2,7*width)-1;
      if(n<max){const out=new Uint8Array(width);let value=n;
        for(let i=width-1;i>=0;i--){out[i]=value&255;value=Math.floor(value/256)}
        out[0]|=1<<(8-width);return out;
      }
    }
    throw new RangeError('WebM element too large');
  }
  const element=(tag,payload)=>bytes(id(tag),vint(payload.length),payload);
  const uint=(tag,value)=>element(tag,id(value));
  const text=(tag,value)=>element(tag,new TextEncoder().encode(value));
  const float64=(tag,value)=>{const b=new ArrayBuffer(8);new DataView(b).setFloat64(0,value,false);return element(tag,new Uint8Array(b))};
  function webm(frames,{width,height,fps,codec,duration}){
    const vp9=codec.startsWith('vp09'),codecId=vp9?'V_VP9':'V_VP8';
    const header=element(0x1A45DFA3,bytes(
      uint(0x4286,1),uint(0x42F7,1),uint(0x42F2,4),uint(0x42F3,8),text(0x4282,'webm'),uint(0x4287,4),uint(0x4285,2)
    ));
    const info=element(0x1549A966,bytes(uint(0x2AD7B1,1000000),text(0x4D80,'Art Helper'),text(0x5741,'Art Helper canvas renderer'),float64(0x4489,duration*1000)));
    const video=element(0xE0,bytes(uint(0xB0,width),uint(0xBA,height),float64(0x2383E3,fps)));
    const entry=element(0xAE,bytes(uint(0xD7,1),uint(0x73C5,1),uint(0x83,1),text(0x86,codecId),video));
    const tracks=element(0x1654AE6B,entry);
    const clusters=[];let currentBase=-1,currentBlocks=[];
    const flush=()=>{
      if(currentBase<0)return;
      clusters.push(element(0x1F43B675,bytes(uint(0xE7,currentBase),...currentBlocks)));
      currentBlocks=[];
    };
    for(const frame of frames){
      const timeMs=Math.max(0,Math.round(frame.timestamp/1000));
      const base=Math.floor(timeMs/1000)*1000;
      if(base!==currentBase){flush();currentBase=base}
      const relative=timeMs-base,head=new Uint8Array([0x81,(relative>>8)&255,relative&255,frame.key?0x80:0]);
      currentBlocks.push(element(0xA3,bytes(head,frame.data)));
    }
    flush();
    const segmentBody=bytes(info,tracks,...clusters);
    const unknownSize=new Uint8Array(8);unknownSize[0]=1;unknownSize.fill(0xFF,1);
    const segment=bytes(id(0x18538067),unknownSize,segmentBody);
    return new Blob([header,segment],{type:'video/webm'});
  }

  function canvasStream(canvas,fps=30){
    return {__artCanvas:canvas,__artFps:fps,__artAudioTracks:[],getTracks(){return [...this.__artAudioTracks]},getVideoTracks(){return []},addTrack(track){if(track?.kind==='audio')this.__artAudioTracks.push(track)}};
  }
  function isTypeSupported(type){
    if(/^video\/webm/i.test(type)&&encoderSupport())return true;
    return !!window.MediaRecorder?.isTypeSupported?.(type);
  }
  function createRecorder(source,options={}){
    const canvas=source?.__artCanvas||source;
    const fps=Math.max(1,Math.min(120,Number(options.frameRate||options.fps||source?.__artFps)||30));
    const bitrate=Math.max(500000,Number(options.videoBitsPerSecond)||16000000);
    const requested=String(options.mimeType||'video/webm;codecs=vp9').toLowerCase();
    const preferred=requested.includes('vp8')?'vp8':'vp09.00.10.08';
    const rec={state:'inactive',mimeType:'video/webm;codecs='+ (preferred.startsWith('vp09')?'vp9':'vp8'),ondataavailable:null,onstop:null,onerror:null,
      _stop:false,_native:null,_encoder:null,_frames:[],_promise:null,_started:0,_fps:fps,_options:options};

    function emitData(blob){if(blob&&blob.size)rec.ondataavailable?.({data:blob})}
    function stopNative(){
      try{if(rec._native?.recorder?.state!=='inactive')rec._native.recorder.stop()}catch(e){}
    }
    rec.start=()=>{
      if(rec.state!=='inactive')throw new Error('Video export is already running');
      rec.state='recording';rec._stop=false;rec._started=performance.now();
      rec._promise=run();
    };
    rec.stop=()=>{
      if(rec.state==='inactive')return;
      rec._stop=true;
      if(rec._native){stopNative();return}
    };
    rec.requestData=()=>{};

    async function nativeFallback(){
      if(!window.MediaRecorder||!canvas?.captureStream)throw new Error('WebCodecs et MediaRecorder ne sont pas disponibles');
      const stream=canvas.captureStream(fps);
      (source?.__artAudioTracks||[]).forEach(track=>{try{stream.addTrack(track)}catch(e){}});
      const types=[requested,'video/webm;codecs=vp9','video/webm;codecs=vp8','video/webm'];
      const mime=types.find(type=>MediaRecorder.isTypeSupported?.(type))||'';
      const recorder=new MediaRecorder(stream,mime?{mimeType:mime,videoBitsPerSecond:bitrate}:{videoBitsPerSecond:bitrate});
      rec.mimeType=recorder.mimeType||mime||'video/webm';rec._native={stream,recorder};
      recorder.ondataavailable=e=>{if(e.data?.size)emitData(e.data)};
      recorder.onerror=e=>rec.onerror?.(e.error||new Error('Canvas video fallback failed'));
      const finished=new Promise(resolve=>recorder.addEventListener('stop',resolve,{once:true}));
      recorder.start(250);
      if(rec._stop)stopNative();
      await finished;
      stream.getTracks().forEach(t=>t.stop());rec._native=null;
    }

    async function run(){
      try{
        const mustNative=options.preserveAlpha||options.includeAudio||!!source?.__artAudioTracks?.length||!encoderSupport();
        if(mustNative){await nativeFallback();return}
        const outCanvas=document.createElement('canvas');
        outCanvas.width=canvas.width+(canvas.width%2);outCanvas.height=canvas.height+(canvas.height%2);
        const ctx=outCanvas.getContext('2d',{alpha:false,desynchronized:true});
        // Snapshot the exact first render before asynchronous codec capability checks.
        ctx.drawImage(canvas,0,0,outCanvas.width,outCanvas.height);
        const configs=[preferred,preferred.startsWith('vp09')?'vp8':'vp09.00.10.08'];
        let config=null;
        for(const codec of configs){
          const test={codec,width:outCanvas.width,height:outCanvas.height,bitrate,framerate:fps,latencyMode:'realtime'};
          try{const supported=await VideoEncoder.isConfigSupported(test);if(supported.supported){config=supported.config;break}}catch(e){}
        }
        if(!config){await nativeFallback();return}
        const codecName=config.codec.startsWith('vp09')?'vp9':'vp8';rec.mimeType='video/webm;codecs='+codecName;
        let encoderError=null;
        const encoder=new VideoEncoder({
          output(chunk){const data=new Uint8Array(chunk.byteLength);chunk.copyTo(data);rec._frames.push({timestamp:chunk.timestamp,key:chunk.type==='key',data})},
          error(error){encoderError=error}
        });
        rec._encoder=encoder;encoder.configure(config);
        const interval=1000000/fps,started=performance.now();let frameNumber=0;
        while(frameNumber===0||!rec._stop){
          if(encoderError)throw encoderError;
          while(encoder.encodeQueueSize>6&&!rec._stop&&frameNumber>0)await new Promise(r=>setTimeout(r,5));
          if(rec._stop&&frameNumber>0)break;
          if(frameNumber>0){ctx.clearRect(0,0,outCanvas.width,outCanvas.height);ctx.drawImage(canvas,0,0,outCanvas.width,outCanvas.height)}
          const frame=new VideoFrame(outCanvas,{timestamp:Math.round(frameNumber*interval),duration:Math.round(interval)});
          encoder.encode(frame,{keyFrame:frameNumber===0||frameNumber%(fps*2)===0});frame.close();frameNumber++;
          options.onProgress?.(Math.min(1,(performance.now()-started)/Math.max(1,(options.duration||Infinity)*1000)));
          if(options.duration>0&&(performance.now()-started)>=options.duration*1000)break;
          const next=started+frameNumber*1000/fps,wait=Math.max(0,next-performance.now());
          if(wait)await new Promise(r=>setTimeout(r,wait));else await new Promise(r=>setTimeout(r,0));
        }
        await encoder.flush();
        if(encoderError)throw encoderError;
        encoder.close();rec._encoder=null;
        const duration=frameNumber/fps;
        const blob=webm(rec._frames,{width:outCanvas.width,height:outCanvas.height,fps,codec:config.codec,duration});
        rec._frames=[];emitData(blob);
      }catch(error){
        try{rec._encoder?.close()}catch(e){}rec._encoder=null;rec._frames=[];
        rec.onerror?.(error);
      }finally{
        rec.state='inactive';rec.onstop?.();
      }
    }
    return rec;
  }

  window.ArtVideoExport={canvasStream,createRecorder,isTypeSupported,webm};
})();
