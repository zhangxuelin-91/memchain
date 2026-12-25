import{_ as g}from"./index-CIPKxG8l.js";import{D as h,T as f,l as w,c as u,h as k,r as b}from"./chunk-NGT3EGKN-CeVrhNAR.js";import{E as x,e as y,f as c,F as S}from"./index-Cd17yIJ9.js";import{l as _}from"./chunk-RDOJUDDG-BPfsWEId.js";import{a as T,c as A}from"./chunk-P2HIEYP7-CU8SqTFJ.js";import{c as C}from"./chunk-H5EACUCR-C8c8G_Zz.js";import"./chunk-KUFC2VD5-CqY5G8ZE.js";var L=async({container:d,bytes:l,options:n,warn:i})=>{var a,r;const t=x(l),o=document.createElement("article");o.className="odv-markdown",y(o,{scrollX:!0}),D();try{const{marked:e}=await g(async()=>{const{marked:v}=await import("./marked.esm-DfjICyF4.js");return{marked:v}},[],import.meta.url),s=await _(),p=await e.parse(t,{gfm:!0,breaks:!1});o.innerHTML=s.sanitize(p,{FORBID_TAGS:["style","link","meta","base"],FORBID_ATTR:["popover","popovertarget","popovertargetaction","interestfor","command","commandfor"]}),((a=n.code)==null?void 0:a.highlight)!==!1&&await E(o,((r=n.code)==null?void 0:r.maxHighlightLength)??h,i)}catch{const e=document.createElement("pre");e.style.whiteSpace="pre-wrap",e.textContent=t,o.replaceChildren(e)}d.appendChild(o);const m=T(Array.from(o.querySelectorAll("h1,h2,h3,h4,h5,h6")).map(e=>({title:A(e.textContent),level:Number(e.tagName.slice(1)),page:1,element:e})));return{type:"markdown",meta:{type:"markdown"},search:C({root:o}),outline:m,destroy(){d.replaceChildren()}}};async function E(d,l,n){var t;let i=l;for(const o of d.querySelectorAll('pre > code[class*="language-"]')){const m=(t=/(?:^|\s)language-(\S+)/.exec(o.className))==null?void 0:t[1],a=o.textContent??"";if(!(!w(m)||!u(a,i))){i-=a.length;try{const r=await k(a,m);r!==void 0&&b(o,r,a)}catch(r){n({code:"code/highlight-failed",message:`Syntax highlighting could not be loaded; showing plain code. ${r instanceof Error?r.message:""}`.trim()});return}}}}var H=`
.odv-markdown{max-width:820px;margin:0 auto;padding:24px 28px;
  font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
  color:var(--odv-fg,#1f2328);word-wrap:break-word}
.odv-markdown h1,.odv-markdown h2,.odv-markdown h3,.odv-markdown h4{
  margin:1.4em 0 .6em;font-weight:650;line-height:1.25}
.odv-markdown h1{font-size:1.9em;padding-bottom:.3em;border-bottom:1px solid var(--odv-border,#e2e5ea)}
.odv-markdown h2{font-size:1.5em;padding-bottom:.3em;border-bottom:1px solid var(--odv-border,#e2e5ea)}
.odv-markdown h3{font-size:1.25em}
.odv-markdown p,.odv-markdown ul,.odv-markdown ol,.odv-markdown blockquote{margin:0 0 1em}
.odv-markdown a{color:${S};text-decoration:none}
.odv-markdown a:hover{text-decoration:underline}
.odv-markdown code{background:var(--odv-surface-alt,#f1f3f6);border-radius:5px;padding:.15em .4em;font-size:.88em;
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.odv-markdown pre{background:var(--odv-surface-alt,#f6f8fa);border:1px solid var(--odv-border,#e2e5ea);border-radius:8px;padding:14px 16px;
  overflow:auto}
.odv-markdown pre code{background:none;padding:0}
.odv-markdown blockquote{padding:0 1em;color:var(--odv-fg-muted,#57606a);border-left:.25em solid var(--odv-border,#d0d7de)}
.odv-markdown img{max-width:100%}
.odv-markdown table{border-collapse:collapse;margin:0 0 1em;display:block;overflow:auto}
.odv-markdown th,.odv-markdown td{border:1px solid var(--odv-border,#d0d7de);padding:6px 13px}
.odv-markdown th{background:var(--odv-surface-alt,#f6f8fa);font-weight:600}
.odv-markdown hr{height:1px;background:var(--odv-border,#e2e5ea);border:0;margin:1.5em 0}
`;function D(){c("odv-markdown-styles",H),c("odv-code-tokens",f)}export{L as render};
