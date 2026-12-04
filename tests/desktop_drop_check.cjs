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
const video = path.join(base, '第 01 集 视频.mp4');
const splitVideos = ['38A.mp4','38b.mp4'].map(name=>path.join(base,name));
const script = path.join(base, '剧本 新版.txt');
fs.writeFileSync(video, 'path fixture');
for(const item of splitVideos) fs.writeFileSync(item,'split episode path fixture');
fs.writeFileSync(script, 'EPISODE 1\n\nMARA\nHello.\n\nELI\nWelcome.\n\nEPISODE 41\n\nMARA\nNo video for this line.\n');
const fixture = `import sys
from pathlib import Path
from app.core import Project
from app.generation import add_video
r=Path(sys.argv[1]); srt=r/'01.srt'
srt.write_text('1\\n00:00:00,100 --> 00:00:01,200\\nHello.\\n\\n2\\n00:00:02,000 --> 00:00:03,000\\nWelcome.\\n',encoding='utf-8')
for name,mode in [('旧项目','review'),('生成项目','generation')]:
    root=r/name; root.mkdir(); p=Project.create(root,name)
    p.data['mode']=mode
    if mode=='review':
        p.import_pairs([{'episode':'01','srt':str(srt)}])
        p.edit([p.data['cues'][0]['id']],'approve')
    else:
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
    await drop('.script-source',script);
    await expect(page.locator('.script-source')).toContainText(path.basename(script));
    await button('导入并按集提取').click();
    await expect(page.getByRole('textbox',{name:'本集文稿'})).toHaveValue(/Welcome\./);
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

    await openProject(legacy);
    await button('听改').click();
    await page.getByLabel('字幕状态',{exact:true}).selectOption('all');
    await page.getByRole('option').filter({hasText:'Welcome.'}).click();
    await page.getByRole('textbox',{name:'备注',exact:true}).fill('关闭前的新备注');
    const closed=app.waitForEvent('close',{timeout:20000});
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());
    await closed;
    exited = true;
    const saved=JSON.parse(fs.readFileSync(path.join(legacy,'project.json'),'utf8'));
    assert.equal(saved.cues[0].status,'approved');
    assert.equal(saved.cues[1].note,'关闭前的新备注');
    assert.deepEqual(errors,[]);
    console.log('PASS React desktop entry, native file drops and draft save on close');
  } finally {
    if(!exited) await app.close();
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
