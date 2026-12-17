// Use the same app launch, fixture and project picker as session_ui.
const vm=require('node:vm');
const harness=require('node:fs').readFileSync('tests/session_ui.cjs','utf8').split('async function screen()')[0];
async function verify(){
 const old=!!process.env.FLOW_BASELINE;
 const probe=path.join(root,'app/screening.py');
 const source=fs.readFileSync(probe,'utf8');
 assert(source.includes('import av'));
 fs.writeFileSync(probe,source.replace('import av',"import time; time.sleep(6) if not getattr(time,'_tested',False) else None; time._tested=True; import av"));
 let start;
 async function visible(id){
   await expect(video()).toBeVisible({timeout:5000});
   await expect.poll(()=>page.evaluate(()=>{const e=document.querySelector('.review-video video');return e?.currentSrc ? new URL(e.currentSrc).searchParams.get('episode')+'/'+e.videoWidth+'/'+e.paused : ''})).toBe(id+'/320/true');
   assert.equal(await video().count(),1);
   assert.equal(await page.locator('.review-wave audio').count(),0);
 }
 async function state(){
   return await page.evaluate(()=>['.review-video-host','.review-video video','.review-wave','.review-wave audio'].map(s=>[s,document.querySelector(s)?.clientHeight??null]));
 }
 try{
   for(let run=0;run<2;run++){
     await launch();await open('Alpha');
     await page.evaluate(()=>{
       window.badFrames=0;
       function watch(){
         if(document.querySelector('.is-screening .review-wave') && document.querySelector('.screening-screen .review-video-host') && !document.querySelector('.screening-screen video'))window.badFrames++;
         requestAnimationFrame(watch);
       }
       watch();
     });
     start=Date.now();
     await btn('审片').click();
     if(old){
       await expect(page.locator('.review-video-host')).toBeAttached();
       await expect(video()).toHaveCount(0);
       await page.waitForTimeout(5000);console.log('baseline at',Date.now()-start,await state());
       await expect(video()).toHaveCount(0);
       await visible('01');console.log('delayed probe baseline first frame',Date.now()-start);return;
     }
     await visible(run?'02':'01');if(run)await expect.poll(()=>pos()).toBeCloseTo(2.3,2);console.log('delayed probe frame',run,Date.now()-start,await state());
     if(!run){
       await btn('听改').click();await btn('连续听改').waitFor();
       await btn('审片').click();await visible('01');
     }
     for(const id of [...Array(6).fill(['02','01']).flat(),'02']){
       await episode(id).click();await visible(id);
       await expect(episode(id)).toHaveAttribute('aria-pressed','true');
     }
     await page.waitForTimeout(6100);await visible('02');
     await expect(page.locator('.screening-screen header')).toContainText('30 fps');
     await video().evaluate(e=>e.currentTime=2.3);await page.waitForTimeout(200);
     assert.equal(await page.evaluate(()=>window.badFrames),0);
     await close();
   }
   assert.equal(errors.length,0);console.log('PASS fast navigation, delayed frame-rate probe, re-open, switching');
 }catch(err){console.error(err,errors,await state(),await page.locator('.screening-screen').innerText(),await page.locator('.review-episodes [aria-pressed=true]').innerText());throw err;}
 finally{if(app){await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().forEach(w=>w.destroy())).catch(()=>{});await app.close().catch(()=>{});}}
}
vm.runInNewContext(harness+';('+verify.toString()+')().catch(e=>{console.error(e);process.exitCode=1})',{require,process,console,URL});
