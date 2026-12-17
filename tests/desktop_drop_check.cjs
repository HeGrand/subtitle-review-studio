const { _electron, expect } = require('playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');

const source = path.resolve('.');
const base = fs.mkdtempSync(path.join(process.env.REVIEW_TEST_ROOT || os.tmpdir(), 'desktop-drop-'));
const runtime = path.join(base, '桌面 程序');
fs.mkdirSync(runtime);
for (const name of ['app', 'workbench/dist']) {
  fs.cpSync(path.join(source, name), path.join(runtime, name), {recursive:true, filter:p=>!p.includes('__pycache__')});
}
const legacy = path.join(base, '旧项目');
const generation = path.join(base, '生成项目');
const versioned = path.join(base, '版本后缀批量导入');
const video = path.join(base, '第 01 集 视频.mp4');
const splitVideos = ['38A.mp4','38b.mp4'].map(name=>path.join(base,name));
const versionedVideos = ['04V2.mp4','05v2.mp4','06_V2.mp4','38A-V3.mp4','EP39V10.mp4'].map(name=>path.join(base,name));
const duplicateVersions = ['09V2.mp4','09V3.mp4'].map(name=>path.join(base,name));
const script = path.join(base, '剧本 新版.txt');
const invalidScript = path.join(base, '无台词.txt');
// A recognizable MP4 file type box with no movie header.
fs.writeFileSync(video, Buffer.from('00000018667479706d703432000000006d70343269736f6d','hex'));
for(const item of splitVideos) fs.writeFileSync(item,'split episode path fixture');
for (const item of [...versionedVideos,...duplicateVersions]) fs.writeFileSync(item,'versioned video fixture');
fs.writeFileSync(script, 'EPISODE 1\n\nMARA\nHello.\n\nELI\nWelcome.\n\nEPISODE 41\n\nMARA\nNo video for this line.\n');
fs.writeFileSync(invalidScript, 'One unrelated line.\n');
const fixture = `import sys, wave
from pathlib import Path
from app.core import Project
from app.generation import add_video
r=Path(sys.argv[1]); srt=r/'01.srt'
srt.write_text('1\\n00:00:00,100 --> 00:00:01,200\\nHello.\\n\\n2\\n00:00:02,000 --> 00:00:03,000\\nWelcome.\\n',encoding='utf-8')
audio=r/'01.wav'
with wave.open(str(audio), 'wb') as wav:
    wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
    wav.writeframes(bytes(16000*2*5))
for name,mode in [('旧项目','review'),('生成项目','generation'),('版本后缀批量导入','generation')]:
    root=r/name; root.mkdir(); p=Project.create(root,name)
    p.data['mode']=mode
    if mode=='review':
        p.import_pairs([{'episode':'01','srt':str(srt),'media':str(audio)}])
        p.edit([p.data['cues'][0]['id']],'approve')
        p.data['review_scope']='generated_subtitles'
        for n,start in enumerate((3200, 3800, 4400), 1):
            p.data['issues'].append(dict(id='piece-'+str(n),episode='01',start_ms=start,end_ms=start+300,
                kind='文稿待定位', script_text='Candidate '+str(n), script_only_extra=True,
                timing_estimated=(n==3), resolved=False))
    elif name=='生成项目':
        add_video(p, '40', r/'第 01 集 视频.mp4', 'en')
        p.data['episodes']['40']['original_srt']='originals/40.srt'
    p.close()
`;
const prepared = spawnSync(process.env.REVIEW_PYTHON || 'python', ['-B','-c',fixture,base], {
  encoding:'utf8',env:{...process.env,PYTHONUTF8:'1',PYTHONPATH:[source,process.env.PYTHONPATH || ''].join(path.delimiter)},
});
if (prepared.status!==0) throw Error(prepared.stderr);

async function main() {
  const app = await _electron.launch({
    executablePath:path.join(source,'node_modules/electron/dist/electron.exe'),
    args:[path.join(source,'desktop')], timeout:60000,
    env:{...process.env,SUBTITLE_APP_ROOT:runtime,SUBTITLE_PYTHON:process.env.REVIEW_PYTHON || 'python',PYTHONUTF8:'1'},
  });
  let exited = false;
  try {
    const page = await app.firstWindow();
    const errors = [];
    page.on('pageerror',error=>errors.push(error.message));
    const button = name=>page.getByRole('button',{name,exact:true});
    await expect(page).toHaveTitle(/字幕工作室/);
    assert.equal(new URL(page.url()).pathname,'/workbench/');
    await page.keyboard.press('Alt');
    assert(await app.evaluate(({BrowserWindow,Menu})=>!Menu.getApplicationMenu() && !BrowserWindow.getAllWindows()[0].isMenuBarVisible()));
    assert.equal(await page.evaluate(()=>typeof require),'undefined');
    assert.equal(await page.evaluate(()=>typeof window.subtitleDesktop.filePath),'function');
    async function openProject(folder) {
      await app.evaluate(({BrowserWindow,dialog},folder)=>{
        BrowserWindow.getAllWindows()[0].webContents.setAudioMuted(true);
        dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});
      },folder);
      await button('打开项目').first().click();
      await button('选择文件夹').click();
      await button('打开').click();
      await expect(page.locator('.project-name')).toHaveText(path.basename(folder));
    }
    await openProject(generation);
    await page.getByText('生成设置与队列管理',{exact:true}).click();
    await button('匹配与断句设置').click();
    const onsetSetting=page.getByRole('checkbox',{name:'轻声起音入点提前优化'});
    await expect(onsetSetting).toBeChecked();
    await onsetSetting.uncheck();
    await button('保存匹配与断句设置').click();
    await button('匹配与断句设置').click();
    await expect(onsetSetting).not.toBeChecked();
    await button('关闭').click();
    const cdp = await page.context().newCDPSession(page);
    async function drop(selector,...files) {
      const box=await page.locator(selector).boundingBox();
      const x=box.x+Math.min(25,box.width/2),y=box.y+Math.min(15,box.height/2);
      const data={items:[],files,dragOperationsMask:1};
      for(const type of ['dragEnter','dragOver','drop']) await cdp.send('Input.dispatchDragEvent',{type,x,y,data});
    }
    await drop('.queue',video);
    await expect(page.locator('.queue')).toContainText('2 集已加入');
    const importedVideo=JSON.parse(fs.readFileSync(path.join(generation,'project.json'),'utf8')).episodes['01'].media;
    assert.equal(path.normalize(importedVideo),path.normalize(video));
    await drop('.queue',...splitVideos);
    await expect(page.locator('.queue')).toContainText('4 集已加入');
    const split = JSON.parse(fs.readFileSync(path.join(generation,'project.json'),'utf8')).episodes;
    assert.equal(path.normalize(split['38A'].media),path.normalize(splitVideos[0]));
    assert.equal(path.normalize(split['38B'].media),path.normalize(splitVideos[1]));
    await page.locator('.queue-rows').getByRole('button',{name:/第 01 集/}).click();
    await button('开始音频识别').click();
    const failedJob=page.getByRole('region',{name:'生成进度'});
    await expect(failedJob).toContainText('视频文件损坏或无法解码',{timeout:15000});
    await expect(failedJob).not.toContainText('共享盘暂时断开');
    await failedJob.getByText('错误详情',{exact:true}).click();
    await expect(failedJob.locator('pre')).toContainText('moov atom not found');
    await expect(failedJob.getByRole('button',{name:'复制错误详情'})).toBeVisible();
    await drop('.script-source',script);
    await expect(page.locator('.script-source')).toContainText(path.basename(script));
    await button('导入并按集提取').click();
    await expect(page.getByRole('textbox',{name:'本集文稿'})).toHaveValue(/Welcome\./);
    const projectFile=path.join(generation,'project.json');
    await button('批量 AI 文稿').click();
    const scripts=page.getByRole('dialog',{name:'批量 AI 文稿'});
    await expect(scripts).toContainText('已选 1 集');
    await button('全选未手改').click();
    await expect(scripts).toContainText('已选 2 集');
    await app.evaluate(({clipboard})=>{globalThis.oldWrite=clipboard.writeText;clipboard.writeText=t=>{globalThis.batchCopy=t;};});
    await button('批量复制剧本和提示词').click();
    await expect(scripts).toContainText('已复制 2 集');
    const prompt=await app.evaluate(({clipboard})=>{clipboard.writeText=globalThis.oldWrite;return globalThis.batchCopy;});
    for (const segment of ['【第 01 集】','【第 41 集】','Welcome.','No video for this line.','【全部结束】']) assert(prompt.includes(segment));
    const calls=[];
    let resume;
    const pending=new Promise(resolve=>{resume=resolve;});
    await page.route('**/api/generation-ai-extract',async route=>{
      calls.push(route.request().postDataJSON().episode);
      await pending;
      await route.fulfill({json:{result:{lines:2}}});
    });
    await button('批量 AI 提取并断句').click();
    await button('本集完成后停止').click();
    resume();
    await expect(scripts).toContainText('已保存 1 集 · 失败 0 集 · 未执行 1 集');
    assert.deepEqual(calls,['01']);
    calls.length=0;
    await page.unroute('**/api/generation-ai-extract');
    await button('全选未手改').click();
    await page.route('**/api/generation-ai-extract',async route=>{
      calls.push(route.request().postDataJSON().episode);
      await route.fulfill({json:{result:{lines:2}}});
    });
    await button('批量 AI 提取并断句').click();
    await expect(scripts).toContainText('已保存 2 集');
    assert.deepEqual(calls,['01','41']);
    await page.unroute('**/api/generation-ai-extract');
    await button('全选未手改').click();
    const reply=scripts.getByRole('textbox');
    const stored=fs.readFileSync(projectFile);
    for(const bad of ['【第 01 集】\nOne.', '【第 01 集】\nOne.\n【全部结束】','【第 01 集】\nOne.\n【第 01 集】\nTwo.\n【全部结束】']){
      await reply.fill(bad);
      await expect(button('按集号批量回填')).toBeDisabled();
    }
    assert.deepEqual(fs.readFileSync(projectFile),stored);
    await reply.fill('【第 41 集】\nLast line.\n【第 01 集】\nHello.\nWelcome.\n【全部结束】');
    await button('按集号批量回填').click();
    await expect(scripts).toContainText('已按集号保存 2 集');
    const data=JSON.parse(fs.readFileSync(projectFile,'utf8'));
    assert.equal(data.generation.lines.find(row=>row.episode==='41'&&row.language==='en').text,'Last line.');
    await button('全选未手改').click();
    await expect(scripts).toContainText('已选 0 集');
    await scripts.getByRole('checkbox',{name:/第 01 集/}).check();
    await expect(button('批量 AI 提取并断句')).toBeDisabled();
    await button('关闭').click();
    const previous=fs.readFileSync(projectFile);
    await drop('.script-source',invalidScript);
    const failedImport=page.waitForResponse(response=>response.url().endsWith('/api/generation-script'));
    await button('导入并按集提取').click();
    assert.equal((await failedImport).status(),400);
    await expect(page.getByRole('alert')).toContainText('原剧本与已提取或手改的文稿已完整保留');
    await expect(page.locator('.script-source')).toContainText(path.basename(script));
    await expect(page.getByRole('textbox',{name:'本集文稿'})).toHaveValue(/Welcome\./);
    await expect(page.getByText('已提取 0 集',{exact:false})).toHaveCount(0);
    assert.deepEqual(fs.readFileSync(projectFile),previous);
    const management = await button('本集管理').boundingBox();
    const language = await page.locator('.generation-heading').getByLabel('原声语言').boundingBox();
    assert(management.x > language.x + language.width);
    assert.equal(management.y + management.height, language.y + language.height);
    assert.equal(management.height, language.height);
    await button('本集管理').click();
    await expect(page.getByRole('dialog',{name:'第 01 集管理'})).toBeVisible();
    await button('关闭').click();
    await page.locator('.queue-rows').getByRole('button',{name:/第 38A 集/}).click();
    await page.getByRole('textbox',{name:'本集文稿'}).fill('First part.');
    const batches=[];
    await page.route('**/api/process',async route=>{
      const {episodes,skip_missing}=route.request().postDataJSON();
      assert.equal(skip_missing,true);
      batches.push(episodes);
      const missing = episodes.includes('38B') ? ['38B'] : [];
      await route.fulfill({json:{ok:true,result:{episodes:episodes.filter(id=>!missing.includes(id)),missing}}});
    });
    const batch=page.getByRole('dialog',{name:'批量文稿匹配'});
    await button('批量文稿匹配').click();
    await expect(batch).toContainText('01、38A');
    await expect(batch).toContainText('38B');
    await expect(batch).toContainText('缺少视频，将跳过 41');
    await button('开始批量生成 · 2 集').click();
    await expect(batch).toHaveCount(0);
    await button('批量文稿匹配').click();
    await batch.getByRole('checkbox').check();
    await button('开始批量生成 · 3 集').click();
    await expect(batch).toHaveCount(0);
    assert.deepEqual(batches,[['01','38A'],['01','38A','38B']]);
    await expect(page.getByRole('status',{name:'批量生成总进度'})).toContainText('已跳过缺失视频的集数 · 38B');

    await openProject(versioned);
    await drop('.queue',...versionedVideos);
    const queue=page.locator('.queue-rows');
    for(const id of ['04','05','06','38A','39']) await expect(queue.getByRole('button',{name:new RegExp('第 '+id+' 集')})).toBeVisible();
    const bindingDialog=page.getByRole('dialog',{name:'确认视频集数'});
    await expect(bindingDialog).toHaveCount(0);
    const versionedData=JSON.parse(fs.readFileSync(path.join(versioned,'project.json'),'utf8'));
    assert.equal(path.normalize(versionedData.episodes['04'].media),path.normalize(versionedVideos[0]));
    await drop('.queue',...duplicateVersions);
    await expect(bindingDialog).toContainText('09V2.mp4');
    await expect(bindingDialog).toContainText('09V3.mp4');
    await expect(queue.getByRole('button',{name:/第 09 集/})).toHaveCount(0);
    await button('关闭').click();

    await openProject(legacy);
    async function assertScrubPauses(fraction, target) {
      const slider=page.getByRole('slider',{name:'波形播放位置'});
      const start=Number(await slider.getAttribute('aria-valuemin'));
      const end=Number(await slider.getAttribute('aria-valuemax'));
      const box=await slider.boundingBox();
      const outside=target==='ruler' ? await page.getByLabel('时间刻度').boundingBox() : box;
      const x=box.x+box.width*fraction;
      await button('播放试听').click();
      await page.waitForFunction(()=>!document.querySelector('.review-wave audio')?.paused);
      if (target==='handle') {
        const handle=await page.locator('.wave-scrub-handle').boundingBox();
        await page.mouse.move(handle.x+handle.width/2,handle.y+handle.height/2);
        await page.mouse.down();
        await page.mouse.move(x,handle.y+handle.height/2,{steps:8});
        await page.mouse.up();
      } else {
        await page.mouse.click(x,outside.y+outside.height/2);
      }
      const expected=start+(end-start)*fraction;
      await page.waitForFunction(ms=>{
        const media=document.querySelector('.review-wave audio');
        return media.paused && Math.abs(media.currentTime*1000-ms)<25;
      },expected);
      await page.waitForTimeout(200);
      const current=await page.locator('.review-wave audio').evaluate(media=>({paused:media.paused,ms:media.currentTime*1000}));
      const [h,m,s,ms]=(await page.locator('.wave-clock').innerText()).split(/[:,]/).map(Number);
      assert(current.paused && Math.abs(current.ms-expected)<25);
      assert(Math.abs(h*3600000+m*60000+s*1000+ms-expected)<25);
    }
    await button('审片').click();
    const ruler=page.getByLabel('时间刻度');
    const rulerBox=await ruler.boundingBox();
    await page.waitForFunction(()=>document.querySelector('.review-wave audio')?.readyState>=2);
    assert.equal(await page.locator('.subtitle-track').evaluate(e=>getComputedStyle(e).userSelect),'none');
    await page.mouse.move(rulerBox.x+2,rulerBox.y+10);
    await page.mouse.down();
    await expect(page.locator('.wave-playhead[data-edge="left"] .wave-scrub-time')).toBeVisible();
    assert.equal(await page.locator('.wave-scrub-time').evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(23, 28, 37)');
    await page.mouse.move(rulerBox.x+rulerBox.width*.15,rulerBox.y+10,{steps:10});
    await page.mouse.up();
    assert.equal(await page.evaluate(()=>getSelection().toString()),'');
    await assertScrubPauses(.24,'ruler');
    await assertScrubPauses(.45,'wave');
    await assertScrubPauses(.63,'handle');
    await page.getByRole('option').filter({hasText:'Hello.'}).click();
    const screeningText=page.getByRole('textbox',{name:'修订草稿'});
    await expect(page.getByRole('textbox',{name:'出点',exact:true})).toHaveCount(0);
    assert.equal(await page.locator('.is-screening .review-edit').evaluate(e=>getComputedStyle(e).overflowY),'visible');
    const endTime=page.getByRole('button',{name:'调整波形出点',exact:true}).locator('.handle-time');
    const initialOut=await endTime.textContent();
    for (let attempt=1; attempt<=3; attempt++) {
      let releaseSave, receivedSave;
      const pending=new Promise(resolve=>{releaseSave=resolve;});
      const received=new Promise(resolve=>{receivedSave=resolve;});
      let held=false;
      const intercept=async route=>{
        const {action}=route.request().postDataJSON();
        if (action==='screening-editor' && !held) {
          held=true;
          const response=await route.fetch();
          receivedSave();
          await pending;
          await route.fulfill({response});
        } else await route.continue();
      };
      await page.route('**/api/edit',intercept);
      try {
        await screeningText.fill('Revised text '+attempt);
        await received;
        await expect(page.locator('.save-label')).toHaveText('正在保存草稿');
        const marker=await button('调整波形出点').boundingBox();
        await page.mouse.move(marker.x+marker.width/2,marker.y+marker.height/2);
        await page.mouse.down();
        await page.mouse.move(marker.x+marker.width/2+40,marker.y+marker.height/2,{steps:6});
        await page.mouse.up();
        await expect(endTime).not.toHaveText(initialOut);
        await page.keyboard.press('Control+z');
        await page.keyboard.press('Control+z');
      } finally {
        releaseSave();
      }
      await expect(screeningText).toHaveValue('Hello.');
      await expect(endTime).toHaveText(initialOut);
      await expect(page.locator('.save-label')).toHaveText('已保存至项目');
      const restored=JSON.parse(fs.readFileSync(path.join(legacy,'project.json'),'utf8')).cues[0];
      assert.equal(restored.accepted.text,'Hello.');
      assert.equal(restored.accepted.end_ms,1200);
      await page.unroute('**/api/edit',intercept);
      if (attempt===1) {
        await page.keyboard.press('Control+y');
        await page.keyboard.press('Control+y');
        await expect(screeningText).toHaveValue('Revised text 1');
        await expect(endTime).not.toHaveText(initialOut);
        await page.keyboard.press('Control+z');
        await page.keyboard.press('Control+z');
        await expect(screeningText).toHaveValue('Hello.');
        await expect(endTime).toHaveText(initialOut);
        await expect(page.locator('.save-label')).toHaveText('已保存至项目');
      }
    }
    await button('听改').click();
    await page.getByLabel('字幕状态',{exact:true}).selectOption('all');
    await page.waitForFunction(()=>document.querySelector('.review-wave audio')?.readyState>=2);
    await assertScrubPauses(.20,'ruler');
    await assertScrubPauses(.15,'wave');
    await assertScrubPauses(.29,'handle');
    const statusFilter=page.getByLabel('字幕状态',{exact:true});
    await statusFilter.selectOption('issues');
    const list=page.getByRole('listbox',{name:'字幕列表'});
    await button('批量处理').click();
    await list.getByRole('checkbox',{name:/Candidate 1/}).click();
    await list.getByRole('checkbox',{name:/Candidate 3/}).click({modifiers:['Shift']});
    await expect(list.getByRole('checkbox',{checked:true})).toHaveCount(3);
    await list.getByRole('checkbox',{name:/Candidate 2/}).click();
    await page.keyboard.press('Control+a');
    await expect(list.getByRole('checkbox',{checked:true})).toHaveCount(3);
    await button('全选当前列表').click();
    await expect(button('采纳所选片段')).toBeDisabled();
    const media=await page.locator('.review-wave audio').elementHandle();
    await list.getByRole('option').filter({hasText:'Candidate 2'}).click();
    await expect(page.getByRole('textbox',{name:'候选台词'})).toHaveValue('Candidate 2');
    await expect(list.getByRole('checkbox',{checked:true})).toHaveCount(3);
    let releaseDecision;
    const held=new Promise(resolve=>{releaseDecision=resolve;});
    const delayDecision=async route=>{
      const response=await route.fetch();
      const payload=await response.json();
      assert.equal(payload.project,undefined);
      assert.deepEqual(payload.patch.episodes,['01']);
      await held;
      await route.fulfill({response});
    };
    await page.route('**/api/review-decision',delayDecision);
    try {
      await page.locator('.review-bulk').getByRole('button',{name:'确认不出字幕',exact:true}).click();
      await expect(list.getByRole('option')).toHaveCount(0);
      await expect(page.locator('.save-label')).toHaveText('正在保存草稿');
      assert(await media.evaluate(element=>element===document.querySelector('.review-wave audio')));
    } finally {
      releaseDecision();
    }
    await expect(page.locator('.save-label')).toHaveText('已保存至项目');
    await page.unroute('**/api/review-decision',delayDecision);
    await list.focus();
    await page.keyboard.press('Control+z');
    await expect(list.getByRole('option')).toHaveCount(3);
    await button('退出批量').click();
    const failedDecision=route=>route.fulfill({status:400,json:{error:'模拟项目写盘失败'}});
    await page.route('**/api/review-decision',failedDecision);
    await list.getByRole('option').filter({hasText:'Candidate 1'}).click();
    await button('采纳为字幕').click();
    await expect(page.getByRole('alert')).toContainText('已恢复条目');
    await expect(page.getByRole('textbox',{name:'候选台词'})).toHaveValue('Candidate 1');
    await expect(list.getByRole('option')).toHaveCount(3);
    await page.unroute('**/api/review-decision',failedDecision);
    await statusFilter.selectOption('all');
    await page.getByRole('option').filter({hasText:'Welcome.'}).click();
    await expect(page.getByRole('textbox',{name:'备注',exact:true})).toHaveCount(0);
    await button('添加备注').click();
    await page.getByRole('textbox',{name:'备注',exact:true}).fill('关闭前的新备注');
    const closed=app.waitForEvent('close',{timeout:20000});
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());
    await closed;
    exited = true;
    const saved=JSON.parse(fs.readFileSync(path.join(legacy,'project.json'),'utf8'));
    assert.equal(saved.cues[0].status,'approved');
    assert.equal(saved.cues[1].note,'关闭前的新备注');
    assert.deepEqual(errors,[]);
    console.log('PASS React desktop entry, native drops, save and undo, playback scrubbing, and draft save on close');
  } finally {
    if(!exited) await app.close();
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
