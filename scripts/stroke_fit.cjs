'use strict';
// Input paths already express ownership. Only sample across one oriented, visible edge.
const assert = require('node:assert/strict');
const distance = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1]);
const mix = (a,b,t) => a.map((v,i)=>v*(1-t)+b[i]*t);

function commands(d) {
  const rx = /([MLQCZ])([^A-Za-z]*)/g, out=[];
  let pos=0, match;
  while ((match=rx.exec(d))) {
    const [,op,body]=match;
    assert.equal(pos, match.index, 'Use absolute M L Q C Z only');
    const args=body.trim()?body.trim().split(/[,\s]+/).map(Number):[];
    assert(args.every(Number.isFinite) && args.length===({M:2,L:2,Q:4,C:6,Z:0})[op],
      'Use an explicit command for every segment');
    const p=[];
    for(let i=0;i<args.length;i+=2)p.push(args.slice(i,i+2));
    out.push({op,p,text:match[0]});
    pos=rx.lastIndex;
  }
  assert(pos===d.length && out[0]?.op==='M' && out.at(-1)?.op==='Z','Need closed path');
  return out;
}

// Sample the original Beziers without modifying any command outside the named span.
function samples(cmd,first,last) {
  assert(Number.isInteger(first)&&Number.isInteger(last)&&first>=1&&last>=first&&last<cmd.length);
  let a=cmd[first-1].p.at(-1);
  assert(a,'Invalid start after Z');
  const pts=[a];
  for(const {op,p} of cmd.slice(first,last+1)){
    assert(['L','Q','C'].includes(op),'Cannot move across subpaths');
    const curve=[a,...p], length=p.reduce((sum,v,i)=>sum+distance(curve[i],v),0);
    assert(length<=100000,'Invalid path length');
    const count=Math.max(1,Math.ceil(length/1.5));
    for(let k=1;k<=count;k++){
      let row=curve;
      while(row.length>1)row=row.slice(1).map((v,i)=>mix(row[i],v,k/count));
      const step=distance(pts.at(-1),row[0]);
      if(step>2.1 || (k===count && step>.00001))pts.push(row[0]);
    }
    a=p.at(-1);
  }
  return pts;
}

function fit(pts,span,read,inside) {
  const {radius:r,side,ink,outside}=span;
  const hold=reason=>({reason,points:pts,used:0,max:0});
  if(r===0)return hold('locked');
  assert(Number.isInteger(r)&&r>=1&&r<=8,'Search radius 1..8 or 0 to lock');
  assert(['right','left'].includes(side),'Set interior side relative to travel');
  const sign=side==='right'?1:-1;
  const rgb=(point)=>{
    assert(Array.isArray(point)&&point.length===2&&point.every(Number.isInteger),'Pick source pixels');
    return read(point[0]+.5,point[1]+.5);
  };
  const base=rgb(ink),bg=rgb(outside);
  assert(base && bg,'Sample outside source region');
  const delta=bg.map((v,i)=>v-base[i]), contrast=Math.hypot(...delta);
  if(contrast<12)return hold('weak swatches');
  // Downweight illumination when the two samples mainly differ in hue.
  const mean=delta.reduce((x,y)=>x+y,0)/3;
  const chroma=Math.hypot(...delta.map(v=>v-mean));
  const project=v=>{
    const gray=v.reduce((x,y)=>x+y,0)/3;
    return v.map(x=>x-(chroma>10 ? .78 : 0)*gray);
  };
  const signal=project(delta), strength=Math.hypot(...signal);
  const dir=signal.map(v=>v/strength);
  const n=pts.length;
  if(n<6)return hold('short span');
  const normal=pts.map((p,i)=>{
    const a=pts[Math.max(0,i-1)],b=pts[Math.min(n-1,i+1)],len=distance(a,b);
    assert(len>.0001,'Split backtracking lines at the tip');
    return [(b[1]-a[1])*sign/len,(a[0]-b[0])*sign/len];
  });
  const at=(i,d)=>pts[i].map((v,k)=>v+d*normal[i][k]);
  const range=Array.from({length:2*r+1},(_,i)=>i-r);
  const scores=[], back=[];
  let best=range.map(d=>d?Infinity:0),visible=0;
  for(let i=0;i<n;i++){
    const a=pts[i-1],b=pts[i],c=pts[i+1];
    const turn=a&&c&&((b[0]-a[0])*(c[0]-b[0])+(b[1]-a[1])*(c[1]-b[1]))<
      .72*distance(a,b)*distance(b,c);
    const ok=!turn&&inside(...at(i,-2))===true && inside(...at(i,2))===false;
    if(ok)visible++;
    const strip=Array.from({length:2*r+9},(_,k)=>read(...at(i,k-r-4)));
    const evidence=range.map((d,j)=>{
      if(!ok || i===0 || i===n-1)return 0;
      const [a,b,c,e]=[strip[j],strip[j+2],strip[j+6],strip[j+8]];
      if(!a||!b||!c||!e)return 0;
      const inner=mix(a,b,.5),outer=mix(c,e,.5);
      const jump=project(outer.map((v,k)=>v-inner[k]));
      const proj=dir.reduce((v,u,k)=>v+u*jump[k],0);
      if(proj<Math.max(5,.12*strength)||proj<.55*Math.hypot(...jump))return 0;
      // Reject an unrelated bright crack even if its gradient points the same way.
      const mismatch=(inner.map((v,k)=>Math.abs(v-base[k])+Math.abs(outer[k]-bg[k])))
        .reduce((x,y)=>x+y,0)/6;
      return Math.min(1,proj/Math.max(15,.65*strength))*Math.exp(-mismatch/50);
    });
    scores.push(evidence);
    back[i]=[];
    best=range.map((d,j)=>{
      if(d && (!evidence[j] || i===0 || i===n-1))return Infinity;
      let least=Infinity;
      for(let z=Math.max(0,j-2);z<=Math.min(2*r,j+2);z++){
        const value=best[z]+.14*(j-z)**2;
        if(value<least){least=value;back[i][j]=z}
      }
      return least+.009*d*d-evidence[j];
    });
  }
  if(visible<.65*n)return hold('wrong side or obscured');
  let k=r,shift=[],used=0;
  for(let i=n-1;i>=0;i--){
    shift[i]=k-r;
    if(scores[i][k]>.12)used++;
    k=back[i][k];
  }
  if(used<.35*n)return hold('weak evidence');
  const smooth=shift.map((d,i)=>!d?0:
    Math.sign(d)*Math.min(Math.abs(d),Math.max(0,Math.sign(d)*(2*d+(shift[i-1]||0)+(shift[i+1]||0))/4)));
  const max=Math.max(...smooth.map(Math.abs));
  if(!max)return hold('aligned');
  return {points:pts.map((_,i)=>at(i,smooth[i])),max,used,reason:'candidate'};
}
module.exports={commands,samples,fit};
