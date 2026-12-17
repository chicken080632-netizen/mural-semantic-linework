'use strict';
// Re-run a local real mural configuration without changing the baseline or authorizations.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {randomUUID}=require('node:crypto');
const read=f=>JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''));
const [cfgFile,expected]=process.argv.slice(2);
if(cfgFile==='--help'){
  console.log('node tests/replay_strokes.cjs config.json inspected-plan.json');
  process.exit(0);
}
const cfg=read(cfgFile),base=path.dirname(path.resolve(cfgFile));
const plan=path.resolve(base,cfg.plan),ref=read(expected);
const root=path.dirname(plan),tmp=path.join(root,'.strokes-'+randomUUID());
const run=(cfgFile,out)=>execFileSync(process.execPath,
  [path.resolve(__dirname,'../scripts/strokes.cjs'),cfgFile,out],{stdio:'pipe'});
const original=read(plan);
const clean=[];
function output(tag){
  const f=tmp+tag+'.json';
  clean.push(f,...cfg.targets.map(t=>f+'.'+t.id+'.png'));
  return f;
}
try{
  const f=output('-replay');
  run(cfgFile,f);
  const replay=read(f);
  assert.deepEqual(replay,ref);
  assert.equal(replay.mode,original.mode);
  for(const target of cfg.targets){
    const suffix='.'+target.id+'.png';
    assert.deepEqual(fs.readFileSync(f+suffix),fs.readFileSync(expected+suffix));
  }
  assert.throws(()=>run(cfgFile,f),/new plan path/);
  for(const key of ['plan_sha256','source_sha256']){
    const wrong=path.join(base,'.'+randomUUID()+'.json');
    fs.writeFileSync(wrong,JSON.stringify({...cfg,[key]:'invalid'}),{flag:'wx'});
    clean.push(wrong);
    const dest=output('-'+key);
    assert.throws(()=>run(wrong,dest),/Input changed/);
    assert(!fs.existsSync(dest));
  }
  assert.deepEqual(read(plan),original);
  console.log('Matched paths, reports and overlays. Rejected stale hashes and overwrite.');
}finally{
  for(const f of clean)if(fs.existsSync(f))fs.unlinkSync(f);
}
