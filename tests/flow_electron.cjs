const {_electron,expect}=require('playwright/test');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const external=process.env.TEST_EXTERNAL==='1';
const root=process.cwd();
assert.equal(path.basename(root),'studio-flow-dev');
const base=process.argv[2]||fs.mkdtempSync(path.resolve('..','flow-ui-'));
const project=path.join(base,'Synthetic');
const py=path.join(root,'.runtime/python/python.exe');
const db=()=>JSON.parse(fs.readFileSync(path.join(project,'project.json'),'utf8'));
const offline={...process.env,HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',SUBTITLE_PYTHON:py,SUBTITLE_APP_ROOT:root};
if(!process.argv[2])require('node:child_process').execFileSync(py,['-X','utf8','tests/flow_fixture.py',project],{env:offline});
console.log(base);
(async()=>{
 const app=await _electron.launch({executablePath:path.join(root,'node_modules/electron/dist/electron.exe'),args:[path.join(root,'desktop')],env:offline,timeout:60000});
 try{
 const page=await app.firstWindow();
 const btn=name=>page.getByRole('button',{name,exact:true});
 const picker=file=>app.evaluate(({BrowserWindow,dialog},file)=>{
    BrowserWindow.getAllWindows()[0].webContents.setAudioMuted(true);
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
 },file);
 const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 const calls=[];
 await page.route('**/api/generation-ai-extract',async route=>{
    const id=route.request().postDataJSON().episode;calls.push(id);
    await route.fulfill(id==='07'?{status:400,json:{error:'模拟单集提取失败'}}:{json:{result:{lines:2}}});
 });
 await picker(project);
 await btn('打开项目').first().click();await btn('选择文件夹').click();await btn('打开').click();
 if(!process.argv[2]){
 await btn('一键全流程生成').click();
 const modal=page.getByRole('dialog');
 await expect(modal).toContainText('已选 3 集');
 await expect(modal.getByRole('checkbox',{name:/第 08 集/})).toBeDisabled();
 if(external){
   await modal.getByRole('checkbox',{name:/第 07 集/}).uncheck();
   await app.evaluate(({clipboard})=>{clipboard.writeText=t=>{globalThis.testPrompt=t;};});
   await btn('批量复制剧本和提示词').click();
   await expect(modal).toContainText('已复制 1 集');
   const prompt=await app.evaluate(()=>globalThis.testPrompt);
   assert(prompt.includes('station lights') && !prompt.includes('morning train'));
   await modal.getByRole('textbox').fill('【第 03 集】\nThe station lights went out again.\nDid anyone check the service door?\n【全部结束】');
   await btn('回填并继续生成').click();
   await btn('暂停批量任务').click();
   await btn('继续 / 重试未完成集').click();
   await btn('使用现有文稿生成').click();
   assert.deepEqual(calls,[]);
   console.log('Offline paste, pause, resume');
 }else{
 await modal.getByRole('checkbox',{name:/使用已配置/}).check();
 await btn('提取并生成').click();
 await expect(page.getByText(/07 文稿失败/)).toBeVisible({timeout:15000});
 assert.deepEqual(calls,['03','07']);
 console.log('Mock API calls',calls,'manual 04 & generated 08 protected');
 }
 await expect(page.getByRole('status',{name:'批量生成总进度'})).toContainText('已完成 2 / 2',{timeout:360000});
 assert.equal(db().jobs['04'].status,'done');
 if(!external){
 await btn('继续 / 重试未完成集').click();
 await expect(modal).toContainText('已选 1 集');
 await expect(modal.getByRole('checkbox',{name:/第 07 集/})).toBeChecked();
 await btn('关闭').click();
 }
 }
 await btn('听改').click();
 const status=page.getByLabel('字幕状态');
 await status.selectOption('review');await status.selectOption('low');
 const rows=page.locator('.review-row');
 await expect(rows.first()).toBeVisible();
 const count=await rows.count();
 await rows.first().click();
 await btn('通过此条').click();
 await expect(rows).toHaveCount(count-1);
 await btn('撤销').click();
 await expect(rows).toHaveCount(count);
 console.log('PASS low-risk approve / undo');
 await status.selectOption('all');
 await expect(page.locator('.review-row').first()).toBeVisible();
 await btn('导出').click();
 await expect(btn('导出交付 SRT')).toBeDisabled();
 await page.getByLabel('导出范围').selectOption('03');
 await page.getByText('本地质量评测',{exact:true}).click();
 await picker(path.join(root,'tests/quality_sample/synthetic03.srt'));
 await btn('选择精修 SRT 并评测').click();
 await expect(page.getByText(/入点绝对误差中位数/)).toBeVisible();
 await picker(base);await btn('更换目录').click();
 const delivery=page.waitForResponse(r=>r.url().endsWith('/api/export'));
 await btn('导出交付 SRT').click();
 const delivered=await (await delivery).json();
 assert(fs.readFileSync(delivered.result.files[0],'utf8').includes('station lights'));
 console.log('Delivered',delivered.result.files);
 const response=page.waitForResponse(r=>r.url().endsWith('/api/export'));
 await btn('导出当前 SRT').click();
 const saved=await (await response).json();
 assert(fs.readFileSync(saved.result.files[0],'utf8').includes('station lights'));
 console.log('PASS QC, review, export',saved.result.files,db().jobs);
 assert.deepEqual(errors,[]);
 }finally{await app.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
