// Only a temporary key, locally supplied fetch and disposable update cache.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {createUpdates}=require('../desktop/updates.cjs');
const {generateKeyPairSync,sign,createHash}=require('node:crypto');
(async()=>{
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const root=fs.mkdtempSync(path.resolve('sign-local-'));
  const keyPath=path.join(root,'test.pem');
  fs.writeFileSync(keyPath,publicKey.export({format:'pem',type:'spki'}));
  fs.mkdirSync(path.join(root,'.runtime/python'),{recursive:true});
  fs.mkdirSync(path.join(root,'app'));
  fs.writeFileSync(path.join(root,'portable.json'),JSON.stringify({offline:true,version:'1.1.1'}));
  for(const file of ['字幕工作室.exe','.runtime/python/pythonw.exe','app/apply_update.py'])fs.writeFileSync(path.join(root,file),'test');
  const data=Buffer.from('mock code only');
  const payload=Buffer.from(JSON.stringify({schema:1,version:'1.1.2',from:['1.1.1'],bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')}));
  const envelope=JSON.stringify({payload:payload.toString('base64'),signature:sign(null,payload,privateKey).toString('base64')});
  let bad=true;
  const api=createUpdates({root,userData:root,keyPath,version:'1.1.1',fetch:async(url)=>{
    if(url.endsWith('/studio-update.json'))return new Response(envelope);
    assert(url.endsWith('v1.1.2-update.zip'));
    return new Response(bad?Buffer.alloc(data.length):data);
  }});
  assert.equal((await api.check()).state,'available');
  await assert.rejects(api.download(),/校验失败/);
  bad=false;
  assert.equal((await api.download()).state,'ready');
  console.log('PASS local signed manifest, hash rejection and retry, no network or install');
})().catch(e=>{console.error(e);process.exitCode=1;});
