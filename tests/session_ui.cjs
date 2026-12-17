const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {_electron,expect}=require('playwright/test');
const cwd=process.cwd(), baseline=!!process.env.FLOW_BASELINE;
const base=fs.mkdtempSync(path.resolve('session-ui-')),root=path.join(base,'app-temp');
console.log(base);
for(const dir of ['app','workbench/dist'])fs.cpSync(path.join(baseline?process.env.FLOW_BASELINE:cwd,dir),path.join(root,dir),{recursive:true,filter:p=>!p.includes('__pycache__')});
const env={...process.env,SUBTITLE_PYTHON:'python',SUBTITLE_APP_ROOT:root,PYTHONPATH:[root,path.join(cwd,'.runtime/deps')].join(';'),PYTHONUTF8:'1',HF_HUB_OFFLINE:'1',CUDA_VISIBLE_DEVICES:'-1'};
require('node:child_process').execFileSync('python',['-B','tests/session_fixture.py',base],{env});
let app,page;
const btn=name=>page.getByRole('button',{name,exact:true});
const video=()=>page.locator('.review-video video');
const media=()=>page.locator('.review-wave audio');
const pos=()=>video().evaluate(e=>e.currentTime);
const episode=id=>page.locator('.review-episodes button').filter({hasText:'第 '+id+' 集'});
const errors=[];
async function launch(){
 app=await _electron.launch({executablePath:path.join(cwd,'node_modules/electron/dist/electron.exe'),args:[path.join(cwd,'desktop')],env,timeout:60000});
 page=await app.firstWindow();page.setDefaultTimeout(8000);
 page.on('pageerror',e=>errors.push(e.message));
 await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.setAudioMuted(true));
}
async function open(name){
 await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},path.join(base,name));
 await btn('打开项目').first().click();await btn('选择文件夹').click();await btn('打开').click();
 await expect(page.locator('.project-name')).toHaveText(name);
}
async function close(){
 const closed=app.waitForEvent('close',{timeout:15000});
 await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());
 await closed;app=null;
}
async function screen(){
 await btn('审片').click();await expect(video()).toBeVisible({timeout:5000});
 await expect.poll(()=>video().evaluate(e=>e.readyState)).toBeGreaterThan(0);
}
async function step(){
 await page.keyboard.press('ArrowRight');await page.keyboard.press('ArrowRight');await page.keyboard.press('ArrowRight');
 await page.waitForTimeout(200);console.log('30fps 3 steps',await pos());
}
(async()=>{
 try{
 await launch();await open('Alpha');
 if(baseline){await screen();await step();return;}
 const db=name=>JSON.parse(fs.readFileSync(path.join(base,name,'project.json'),'utf8'));
 const history=()=>{const dir=path.join(root,'.runtime/screening');return fs.readdirSync(dir).map(n=>path.join(dir,n));};
 const near=async ms=>{
   await expect.poll(async()=>Math.abs(1000*await pos()-ms)).toBeLessThan(4);
   assert(await video().evaluate(e=>e.paused));
 };
 const jump=async(ms)=>{await video().evaluate((e,n)=>{e.currentTime=n/1000;},ms);await page.waitForTimeout(250);await near(ms);};
 const initial=fs.readFileSync(path.join(base,'Alpha','project.json'));
 await screen();await near(0);await step();await near(100);
 const ticks=()=>page.locator('.wave-ruler span').allTextContents();
 const wheel=opts=>page.locator('.wave-timeline').evaluate((el,o)=>el.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,clientX:el.getBoundingClientRect().left,...o})),opts);
 const full=await ticks();
 await wheel({ctrlKey:true,deltaY:-300});await expect.poll(ticks).not.toEqual(full);
 const small=await ticks();await wheel({altKey:true,deltaY:300});await expect.poll(async()=>(await ticks())[0]).not.toEqual(small[0]);
 await wheel({ctrlKey:true,deltaY:900});await expect.poll(ticks).toEqual(full);
 console.log('PASS Ctrl zoom / Alt pan');
 await page.keyboard.press('Space');await expect.poll(()=>video().evaluate(e=>e.paused)).toBe(false);
 await page.keyboard.press('ArrowLeft');await expect.poll(()=>video().evaluate(e=>e.paused)).toBe(true);
 await jump(1120);await episode('02').click();await near(0);await jump(2620);
 await episode('01').click();await near(1120);await episode('02').click();await near(2620);
 await close();await launch();await open('Alpha');await screen();
 await expect(episode('02')).toHaveAttribute('aria-pressed','true');await near(2620);
 const bookmark=history()[0];
 await open('Beta');await screen();await near(0);await jump(3910);
 await open('Alpha');await screen();await near(2620);
 await close();
 assert.equal(history().length,2);
 const state=JSON.parse(fs.readFileSync(bookmark));state.positions['02'].ms=99999;
 fs.writeFileSync(bookmark,JSON.stringify(state));
 await launch();await open('Alpha');await screen();await near(0);await jump(2950);await close();
 fs.appendFileSync(path.join(base,'02.webm'),' ');
 await launch();await open('Alpha');await screen();await near(0);
 const unchanged=JSON.parse(initial), current=db('Alpha');
 delete unchanged.saved_at;delete current.saved_at;
 assert.deepEqual(unchanged,current);
 assert.deepEqual(fs.readFileSync(path.join(base,'source.srt')),fs.readFileSync(path.join(base,'Alpha','originals','01.srt')));
 console.log('PASS 30fps step / pause, resume, episode + project isolation, out-of-range, replacement, project unchanged except existing saved_at');
 await btn('听改').click();await btn('连续听改').waitFor();await episode('01').click();await expect(episode('01')).toHaveAttribute('aria-pressed','true');
 const rows=page.locator('.review-row');
 const start=btn('连续听改'),stop=btn('停止连续听改');
 const hear=async()=>{await expect.poll(()=>media().evaluate(e=>e.paused)).toBe(false);};
 await expect(rows).toHaveCount(3);
 await start.click();await hear();await page.keyboard.press('Space');
 await expect(start).toBeVisible();await page.waitForTimeout(350);assert(await media().evaluate(e=>e.paused));
 await start.click();await hear();await stop.click();assert(await media().evaluate(e=>e.paused));
 await start.click();await hear();
 await page.getByRole('textbox',{name:'修订草稿'}).focus();
 await page.keyboard.press('Enter');await expect(rows).toHaveCount(3);
 await page.keyboard.press('Control+z');
 await page.locator('.review-list-scroll').focus();
 await page.keyboard.press('Enter');await expect(rows).toHaveCount(2);await hear();
 await expect.poll(()=>media().evaluate(e=>e.currentTime)).toBeGreaterThanOrEqual(1.99);
 await page.waitForTimeout(1900);assert(await media().evaluate(e=>e.paused));await expect(rows).toHaveCount(2);
 await page.keyboard.press('Enter');await expect(rows).toHaveCount(1);await hear();
 await page.keyboard.press('Enter');await expect(rows).toHaveCount(0);
 await expect(page.getByText(/已听至末条/)).toBeVisible();
 await page.waitForTimeout(750);await expect(btn('去审片')).toHaveCount(0);
 await btn('撤销').click();await expect(rows).toHaveCount(1);
 await expect(start).toBeVisible();await start.click();await hear();await btn('导出').click();
 await expect(page.locator('.review-wave')).toHaveCount(0);await btn('听改').click();
 await expect(start).toBeVisible();await expect.poll(()=>media().evaluate(e=>e.paused)).toBe(true);
 await episode('02').click();await expect(rows).toHaveCount(4);
 await rows.last().click();await expect(start).toBeDisabled();
 await page.keyboard.press('Enter');assert(!db('Alpha').issues[0].resolved);
 await rows.first().click();await start.click();await hear();
 for(const n of [3,2,1]){await page.keyboard.press('Enter');await expect(rows).toHaveCount(n);}
 await expect(start).toBeDisabled();await expect(btn('去审片')).toHaveCount(0);
 await btn('确认不出字幕').click();await page.getByRole('dialog').getByRole('button',{name:'确认不出字幕'}).click();
 await expect(rows).toHaveCount(0);await page.waitForTimeout(800);await expect(btn('去审片')).toHaveCount(0);
 await episode('01').click();await expect(rows).toHaveCount(1);await start.click();await page.keyboard.press('Enter');
 await expect(btn('去审片')).toBeVisible();await btn('留在听改').click();await btn('撤销').click();await expect(rows).toHaveCount(1);
 await page.waitForTimeout(700);await expect(btn('去审片')).toHaveCount(0);
 await btn('通过此条').click();await expect(rows).toHaveCount(0);await page.waitForTimeout(900);await expect(btn('去审片')).toHaveCount(0);
 console.log('PASS two episode completion, unresolved protection, once, undo');
 await btn('导出').click();
 await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},base);
 await btn('更换目录').click();await expect(page.getByLabel('交付 SRT 正文换行')).toHaveValue('auto');
 const resp=page.waitForResponse(r=>r.url().endsWith('/api/export'),{timeout:10000});
 await btn('导出交付 SRT').click();
 const saved=(await (await resp).json()).result;
 const out=fs.readFileSync(path.join(saved.directory,'srt','01.srt'),'utf8').replaceAll('\r','').trim();
 assert.equal(out,'1\n00:00:00,200 --> 00:00:01,600\nYou are in no position to comment on my wife.\n\n2\n00:00:02,000 --> 00:00:03,600\nKeep\nthis break.\n\n3\n00:00:04,000 --> 00:00:05,500\n明天再见');
 console.log('PASS delivered SRT',saved.directory);
 console.log('PASS Enter, no automatic approval, pause, stop, undo, navigation, unresolved protection');
 await btn('设置').click();await btn('环境自检').click();
 await expect(page.getByLabel('本机环境')).toContainText('FFmpeg · 正常',{timeout:15000});
 await expect(page.getByLabel('本机环境')).toContainText('项目读写 · 正常');
 await app.evaluate(({clipboard})=>{clipboard.writeText=t=>{globalThis.testSummary=t;};});
 await btn('复制脱敏摘要').click();await expect(page.getByText('已复制脱敏摘要。')).toBeVisible();
 const summary=await app.evaluate(()=>globalThis.testSummary);
 assert(summary.includes('显卡')&&!/Alpha|sk-|:[\\/]/.test(summary));console.log(summary);
 await page.getByText('自定义快捷键',{exact:true}).click();
 await page.getByLabel('横移',{exact:true}).selectOption('Ctrl');
 await expect(page.getByText(/快捷键冲突/)).toBeVisible();
 await btn('恢复默认快捷键').click();
 await page.getByLabel('下一帧',{exact:true}).selectOption('L');
 await page.keyboard.press('Escape');await screen();await jump(0);
 await page.locator('.review-list-scroll').focus();await page.keyboard.press('l');await near(33);
 console.log('PASS diagnostics, clipboard, conflicts, restore, custom step');
 await open('Beta');await btn('听改').click();await start.waitFor();
 await btn('全部集数').click();await page.getByRole('checkbox',{name:'跨集'}).check();
 await start.click();await hear();
 for(let i=1;i<=12;i++){
   await page.keyboard.press('Enter');
   await expect.poll(()=>db('Beta').cues.filter(c=>c.status==='approved').length).toBe(i);
   if(i<12){
     await expect(btn('去审片')).toHaveCount(0);
     if(i%3===0){
       await hear();
       await expect(page.locator('.review-row[aria-selected=true]')).toContainText('0'+(1+i/3)+' / 1');
       await page.waitForTimeout(600);
       await expect(btn('去审片')).toHaveCount(0);
     }
   }
 }
 await expect(btn('去审片')).toHaveCount(1);
 await btn('去审片').click();await expect(video()).toBeVisible();await expect.poll(()=>video().evaluate(e=>e.paused)).toBe(true);
 console.log('PASS opt-in cross-episode + 4 episodes, single explicit screening transition');
 assert.deepEqual(errors,[]);
 }catch(e){console.error('screen:',await page?.locator('body').innerText().catch(()=>''));throw e;}
 finally{if(app)await app.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
