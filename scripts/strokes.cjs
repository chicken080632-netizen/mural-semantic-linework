'use strict';
const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict');
const sharp=require('sharp'),{createCanvas,loadImage}=require('@napi-rs/canvas');
const {commands,samples,fit}=require('./stroke_fit.cjs'),{render}=require('./contours.cjs');
const hash=f=>require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const read=f=>JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''));
function topology(a,w,h){
  const visited=new Uint8Array(a.length),q=new Uint32Array(a.length);
  let fg=0,holes=0;
  for(let i=0;i<a.length;i++){
    if(visited[i])continue;
    let edge=false,n=1;
    const on=a[i]>=128;
    q[0]=i;visited[i]=1;
    for(let j=0;j<n;j++){
      const x=q[j]%w,y=Math.floor(q[j]/w);
      if(!x||!y||x===w-1||y===h-1)edge=true;
      for(let v=Math.max(y-1,0);v<=Math.min(h-1,y+1);v++)
        for(let u=Math.max(x-1,0);u<=Math.min(w-1,x+1);u++){
          const p=v*w+u;
          if(!on&&x!==u&&y!==v)continue;
          if(!visited[p]&&(a[p]>=128)===on){visited[p]=1;q[n++]=p}
        }
    }
    if(on)fg++;else if(!edge)holes++;
  }
  return [fg,holes];
}
async function main(){
  const [file,dest]=process.argv.slice(2);
  if(file==='--help')return console.log('node scripts/strokes.cjs strokes.json NEW_PLAN.json');
  if(file==='--list'){
    for(const r of read(dest).regions)for(const [i,[id,name,width,d]] of r.layers.entries()){
      if(!id||width)continue;
      console.log(id,i,name);
      commands(d).forEach((c,k)=>console.log(k,c.text.trim()));
    }
    return;
  }
  assert(file&&dest&&!fs.existsSync(dest),'Choose a new plan path');
  const digest=hash(file),cfg=read(file),srcPlan=path.resolve(path.dirname(file),cfg.plan);
  const base=path.dirname(srcPlan),plan=read(srcPlan);
  const source=path.resolve(base,plan.source||cfg.source);
  assert(path.dirname(path.resolve(dest))===base,'Keep plan siblings together');
  assert(['test-only','cutout'].includes(plan.mode)&&!plan.strokeOrigin&&!plan.guideOrigin,'Start from a clean plan');
  const verify=()=>assert(hash(file)===digest&&hash(srcPlan)===cfg.plan_sha256&&
    hash(source)===cfg.source_sha256&&(!plan.source_sha256||plan.source_sha256===cfg.source_sha256),'Input changed');
  verify();
  const meta=await sharp(source).metadata(),size=[meta.width,meta.height];
  assert(meta.format==='png'&&meta.channels===3&&meta.depth==='uchar'&&!meta.hasProfile&&(!meta.orientation||meta.orientation===1),'Use unscaled RGB8 PNG');
  assert(Array.isArray(cfg.targets)&&cfg.targets.length,'Missing targets');
  const previews=[],reports=[];
  for(const {id,spans} of cfg.targets){
    const matches=plan.regions.filter(r=>r.ids.includes(id)),r=matches[0];
    assert(matches.length===1&&r.ids.length===1&&!r.strokeReport&&!r.alphaGuide,'Only isolated IDs, once per region');
    assert(spans.length,'Specify trace spans');
    const [left,top,w,h]=r.box;
    const raster=()=>render(r,plan.samples,size).masks[0];
    const old=raster(),before=topology(old,w,h);
    const check=a=>{
      assert.equal(before[0],r.components[id],'Wrong baseline components');
      for(const [,x,y,i,name] of r.probes){
        const alpha=a[(y-top)*w+x-left];
        assert(i?alpha>=192:alpha<=63,'Probe failed: '+name);
      }
    };
    check(old);
    const raw=await sharp(source).extract({left,top,width:w,height:h}).png().toBuffer();
    const data=await sharp(raw).blur(1.25).raw().toBuffer();
    const index=(x,y)=>x>=left&&x<left+w&&y>=top&&y<top+h?(Math.floor(y)-top)*w+Math.floor(x)-left:-1;
    const pixel=(x,y)=>{const j=3*index(x,y);return j<0?null:[data[j],data[j+1],data[j+2]]};
    const inside=(x,y)=>index(x,y)<0?null:old[index(x,y)]>=128;
    const canvas=createCanvas(w,h),ctx=canvas.getContext('2d');
    ctx.drawImage(await loadImage(raw),0,0);ctx.translate(-left,-top);
    const items=[],layers=new Map();
    for(const span of spans){
      const {layer,first,last,name}=span,src=r.layers[layer];
      assert(Number.isInteger(layer)&&src?.[0]===id&&src[2]===0&&name?.trim(),'Named fill layers only');
      if(!layers.has(layer)){
        const cmd=commands(src[3]);
        layers.set(layer,{cmd,out:cmd.map(c=>c.text),claimed:new Set()});
      }
      const {cmd,out,claimed}=layers.get(layer);
      const pts=samples(cmd,first,last);
      assert(pts.every(p=>index(...p)>=0),'Split clipped strokes and leave them locked');
      for(let i=first;i<=last;i++){
        assert(!claimed.has(i),'Overlapping command ranges');claimed.add(i);
      }
      const result=fit(pts,span,pixel,inside);
      assert(result.points.every(p=>index(...p)>=0),'Fit left its region');
      const line=(points,color,width)=>{
        ctx.beginPath();
        for(const p of points)ctx.lineTo(...p);
        ctx.strokeStyle=color;ctx.lineWidth=width;ctx.stroke();
      };
      if(result.max){
        // Preserve exact end coordinates. Locked or uncertain spans keep original SVG bytes.
        out[first]=result.points.slice(1).map(([x,y])=>'L'+x+' '+y).join(' ')+' ';
        for(let i=first+1;i<=last;i++)out[i]='';
        line(pts,'#e34d84',2.2);
      }
      line(result.points,result.max?'#31ffdd':'#ffd254',1.1);
      items.push({...span,status:result.reason,evidence:result.used,samples:pts.length,maxShift:result.max});
    }
    for(const [layer,{out}] of layers)r.layers[layer][3]=out.join('');
    const after=raster();
    check(after);assert.deepEqual(topology(after,w,h),before,'Components or holes changed, inspect and split span');
    let added=0,removed=0;
    for(let i=0;i<old.length;i++){
      if(old[i]<128&&after[i]>=128)added++;
      if(old[i]>=128&&after[i]<128)removed++;
      if(i<w||i>=w*(h-1)||i%w===0||i%w===w-1)assert.equal(old[i],after[i],'Crop boundary changed');
    }
    r.strokeReport={items,added,removed,topology:before};
    reports.push({id,...r.strokeReport});
    previews.push([dest+'.'+id+'.png',canvas.toBuffer('image/png')]);
  }
  plan.source_sha256=cfg.source_sha256;
  plan.strokeOrigin={plan_sha256:cfg.plan_sha256,source_sha256:cfg.source_sha256,config_sha256:digest,
    compiler_sha256:hash(__filename),fit_sha256:hash(require.resolve('./stroke_fit.cjs'))};
  verify();
  assert(previews.every(([f])=>!fs.existsSync(f)),'Choose unused preview names');
  for(const [f,b] of previews)fs.writeFileSync(f,b,{flag:'wx'});
  fs.writeFileSync(dest,JSON.stringify(plan,null,2),{flag:'wx'});
  for(const {id,items,added,removed} of reports)console.log(id,items.filter(i=>i.maxShift).length+'/'+items.length,'moved, +'+added,'-'+removed);
  console.log('Draft for visual review. Rebind ownership and authorization before export.');
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
