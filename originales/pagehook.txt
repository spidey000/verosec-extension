(() => {
  'use strict';
  const XHRopen=XMLHttpRequest.prototype.open,XHRheaders=XMLHttpRequest.prototype.setRequestHeader,XHRsend=XMLHttpRequest.prototype.send,originalFetch=window.fetch;
  let port=null,currentStream='';const pending=[];
  function absoluteUrl(v){try{return new URL(String(v),location.href).href;}catch{return'';}}
  function streamId(url){const m=String(url).match(/\/streamer\/([^/]+)/i);return m?m[1]:'';}
  function isManifest(u){return/\/manifest\.mpd(?:$|\?)/i.test(u);}function isMetadata(u){return/\/p-impl\/packages\/playback\/GetMedia(?:$|\?)/i.test(u);}function isStream(u){return/\/streamer\//i.test(u);}function tracked(u){return isManifest(u)||isMetadata(u)||isStream(u);}
  function send(payload){if(port)port.postMessage(payload);else pending.push(payload);}
  function capture(url,authorization,status,readBody){if(!tracked(url))return;if(authorization&&isStream(url))send({type:'verint-auth',url,authorization});if(status<200||status>=300||(!isManifest(url)&&!isMetadata(url)))return;Promise.resolve().then(readBody).then(text=>{if(!text)return;if(isManifest(url)){currentStream=streamId(url);send({type:'verint-manifest',url,authorization,text,streamId:currentStream});}else if(text.length<3000000)send({type:'verint-metadata',url,text,streamId:currentStream});}).catch(()=>{});}
  function xhrText(xhr){try{if(!xhr.responseType||xhr.responseType==='text')return xhr.responseText;if(xhr.responseType==='json')return JSON.stringify(xhr.response);if(xhr.responseXML)return new XMLSerializer().serializeToString(xhr.responseXML);}catch{}return'';}
  XMLHttpRequest.prototype.open=function(method,url){this.__verintUrl=absoluteUrl(url);this.__verintHeaders={};return XHRopen.apply(this,arguments);};
  XMLHttpRequest.prototype.setRequestHeader=function(name,value){try{this.__verintHeaders[String(name).toLowerCase()]=String(value);}catch{}return XHRheaders.apply(this,arguments);};
  XMLHttpRequest.prototype.send=function(){const url=this.__verintUrl||'';if(tracked(url))this.addEventListener('loadend',()=>{const h=this.__verintHeaders||{};capture(url,h.authorization||'',this.status,()=>xhrText(this));});return XHRsend.apply(this,arguments);};
  window.fetch=async function(input,init){let url='';const headers=new Headers();try{if(input instanceof Request){url=input.url;input.headers.forEach((v,k)=>headers.set(k,v));}else{url=absoluteUrl(input);}if(init&&init.headers)new Headers(init.headers).forEach((v,k)=>headers.set(k,v));}catch{}const authorization=headers.get('Authorization')||'',response=await originalFetch.apply(this,arguments);if(tracked(url))capture(url,authorization,response.status,async()=>{if(isManifest(url)||isMetadata(url))return await response.clone().text();return'';});return response;};
  window.addEventListener('message',event=>{if(event.source!==window||event.data?.source!=='verint-audio-bridge'||event.data?.type!=='port')return;port=event.ports[0];for(const item of pending.splice(0))port.postMessage(item);});
  window.postMessage({source:'verint-audio-exporter',type:'ready'},'*');
})();