// The opening animation: the logo does its party trick, then the name appears.
(()=>{
let seen=false;try{seen=!!sessionStorage.getItem('opened');sessionStorage.setItem('opened','1')}catch{}
let off=false;try{off=localStorage.getItem('tinto.opening')==='false'}catch{}
if(seen||off||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
const NAMES={"Tinto":{"w":2451,"up":1000,"l":[[0,579,"M208 0V526H16V660H564V526H370V0Z"],[564,286,"M62 0V528H223V0ZM143 602Q97 602 72 622Q48 641 48 677Q48 715 72 734Q97 754 143 754Q190 754 214 734Q239 715 239 678Q239 641 214 622Q190 602 143 602Z"],[835,643,"M62 0V528H192L194 373H214Q227 429 251 467Q275 505 312 524Q349 542 399 542Q492 542 540 477Q589 412 589 270V0H427V252Q427 334 404 372Q380 409 334 409Q296 409 272 386Q247 363 235 325Q223 287 223 240V0Z"],[1463,406,"M268 -13Q175 -13 131 36Q87 86 87 195V402H12L15 527H69Q101 528 118 537Q134 546 138 571L151 645H242V528H369V397H242V202Q242 168 258 152Q275 136 309 136Q328 136 345 140Q362 144 373 151V2Q341 -8 314 -10Q288 -13 268 -13Z"],[1854,612,"M305 -14Q225 -14 164 17Q102 48 67 110Q32 172 32 265Q32 358 67 420Q102 481 164 512Q226 542 306 542Q386 542 448 511Q510 480 545 418Q580 357 580 264Q580 169 544 107Q508 45 446 16Q383 -14 305 -14ZM310 103Q346 103 370 120Q394 136 406 170Q418 204 418 254Q418 307 405 344Q392 380 366 400Q341 419 301 419Q267 419 242 402Q218 386 206 352Q194 318 194 267Q194 185 224 144Q255 103 310 103Z"]]}};
const cl=(v,a=0,b=1)=>v<a?a:v>b?b:v, seg=(t,a,b)=>cl((t-a)/(b-a)), mix=(a,b,k)=>a+(b-a)*k;
const E={
  out:k=>1-Math.pow(1-k,3), in:k=>k*k*k, io:k=>k<.5?4*k*k*k:1-Math.pow(-2*k+2,3)/2,
  back:(k,s=1.9)=>k<=0?0:1+(s+1)*Math.pow(k-1,3)+s*Math.pow(k-1,2),
  spring:k=>k<=0?0:k>=1?1:1-Math.exp(-6*k)*Math.cos(11*k)*(1-k),
  bounce:k=>{const n=7.5625,d=2.75;return k<1/d?n*k*k:k<2/d?n*(k-=1.5/d)*k+.75:k<2.5/d?n*(k-=2.25/d)*k+.9375:n*(k-=2.625/d)*k+.984375}
};
const f=v=>Math.round(v*1000)/1000;
function g(o,c,px=0,py=0){
  if(o.o!==undefined&&o.o<=0)return'';
  const sx=o.sx??o.s??1, sy=o.sy??o.s??1; if(!sx||!sy)return'';
  return `<g transform="translate(${f((o.x||0)+px)} ${f((o.y||0)+py)}) rotate(${f(o.r||0)}) scale(${f(sx)} ${f(sy)}) translate(${-px} ${-py})"${o.o!==undefined&&o.o<1?` opacity="${f(o.o)}"`:''}>${c}</g>`;
}
const dash=(L,k)=>` stroke-dasharray="${L} ${L+50}" stroke-dashoffset="${f(L*(1-k))}"`;
const dot=(x,y,r,c,x2='')=>`<circle cx="${f(x)}" cy="${f(y)}" r="${f(r)}" fill="${c}" ${x2}/>`;

// The name, letter by letter
function name(n,t,t0,color,how='pop',size=15,y=128,step=.045){
  const N=NAMES[n],k=size/N.up,x0=54-N.w*k/2;let o='';
  N.l.forEach(([x,w,d],i)=>{
    const p=seg(t,t0+i*step,t0+i*step+.38); if(p<=0)return;
    let m={};
    if(how=='pop')m={s:E.back(p,2.4),o:cl(p*4)};
    if(how=='drop')m={y:-22*(1-E.bounce(p)),o:cl(p*5)};
    if(how=='rise')m={y:12*(1-E.back(p)),o:cl(p*3)};
    if(how=='slide')m={x:26*(1-E.out(p)),o:cl(p*2.5)};
    if(how=='wave')m={y:-5*Math.sin(p*Math.PI)*(1-p*.3),o:cl(p*4)};
    if(how=='type')m={o:p>.04?1:0};
    if(how=='tip')m={r:70*(1-E.spring(p)),o:cl(p*4)};
    const gx=x0+x*k,cx=gx+w*k/2;
    o+=g(m,`<g transform="translate(${f(gx)} ${y}) scale(${f(k*1e0)} ${f(-k)})"><path d="${d}" fill="${color}"/></g>`.replace(/scale\([^)]*\)/,`scale(${k.toFixed(5)} ${(-k).toFixed(5)})`),cx,how=='tip'?y:y-size*.33);
  });
  return o;
}

const scene={label:'Tinto',bg:'#EFB34A',draw(t){
  const pop=E.back(seg(t,.08,.5),1.8),s=seg(t,.55,1.75),m=Math.sin(s*Math.PI),k=E.io(m),T=`<path d="M42 16 V66 Q42 80 56 80 H62" fill="none" stroke="#121316" stroke-width="13" stroke-linecap="round"/>`;
  const bl=(t>.62&&t<.7)||(t>1.62&&t<1.7)?.1:1,x=-44*k;
  return g({s:pop,r:-14*(1-cl(pop))},g({s:.78,x:15,y:15},`<rect x="16" y="37" width="68" height="9" rx="4.5" fill="#121316" opacity=".28"/>${T}<rect x="16" y="37" width="${f(52+x)}" height="9" rx="4.5" fill="#121316"/>`
   +g({sy:bl},dot(42,25,4.6,'#fff')+dot(43.2-2.4*k,25,2.1,'#121316'),42,25)+`<circle cx="${f(68+x)}" cy="41.5" r="11.5" fill="#fff" stroke="#121316" stroke-width="5.5"/>`),54,54);
},after:t=>name('Tinto',t,1.25,'#121316','slide',18,134)};
const LENGTH=2.05,box=document.createElement('div'),svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
box.setAttribute('aria-hidden','true');
Object.assign(box.style,{position:'fixed',inset:'0',zIndex:'2147483647',background:'#EFB34A',transition:'opacity .22s'});
Object.assign(svg.style,{width:'100%',height:'100%',display:'block'});svg.setAttribute('viewBox','0 0 108 192');
box.append(svg);document.body.append(box);
let t=0,last=0,over=false;
const end=()=>{if(over)return;over=true;box.style.opacity='0';box.style.pointerEvents='none';setTimeout(()=>box.remove(),260)};
box.addEventListener('click',end);
const tick=now=>{if(over)return;
  if(last)t+=Math.min(now-last,40)/1000;last=now; // if the phone is busy, slow down rather than skip
  svg.innerHTML=`<g transform="translate(0 28)">${scene.draw(t)}</g>`+scene.after(t);
  if(t>=LENGTH)end();else requestAnimationFrame(tick)};
requestAnimationFrame(tick);
// The page keeps loading underneath. If drawing stalls, never leave it covered.
setTimeout(end,8000);
})();
