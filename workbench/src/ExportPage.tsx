import { useEffect, useState } from 'react';
import { ArrowDownToLine, Check, CircleAlert, FolderOpen } from 'lucide-react';
import { compareEpisodes, filename, request, RequestError } from './api';
import type { AppSettings, Project } from './api';
import { ToolsMenu } from './ToolsMenu';
import type { Tool } from './ToolsMenu';
import { groupDeliveryProblems } from './delivery';
import type { ExportProblem } from './delivery';

export type { ExportProblem } from './delivery';
type Checks = {
  revision: number; current: ExportProblem[]; delivery: ExportProblem[];
  missing_media: {episode: string; path: string}[];
};
type Receipt = {directory: string; episodes: number; files?: string[]};
type Failure = {message: string; next: string; detail: string; chooseFolder?: boolean};
const desktop = window.subtitleDesktop;

function explain(error: unknown): Failure {
  const message = error instanceof Error ? error.message : String(error);
  const detail = error instanceof RequestError ? error.detail ?? message : String(error);
  switch (error instanceof RequestError ? error.code : undefined) {
    case 'file_busy':
      return {message, detail, next:'关闭正在使用该目录或字幕文件的剪辑软件，再重试。也可以换一个目录。', chooseFolder:true};
    case 'directory_access':
    case 'directory_missing':
    case 'disk_full':
      return {message, detail, next:'选择一个可写且有剩余空间的目录，再导出。', chooseFolder:true};
    case 'export_io':
      return {message, detail, next:'检查磁盘是否连通，或换一个目录后重试。', chooseFolder:true};
    case 'unexpected':
      return {message, detail, next:'重新检查后重试。若仍失败，复制错误详情。'};
    default:
      if (/文件夹不存在|程序目录以外|当前项目以外/.test(message)) {
        return {message, detail, next:'请更换保存目录。', chooseFolder:true};
      }
      if (/页面版本已变化|导出检查未通过/.test(message)) {
        return {message:'交付条件已更新，请查看最新检查结果。', detail, next:'按列表处理阻塞项后重试。'};
      }
      return {message:error instanceof RequestError ? message : '本次操作未完成。', detail, next:'重试一次，或复制错误详情。'};
  }
}

export function ExportPage({project, scope, setScope, disabled, processing, run, relink, repair, settingsVersion, openTool, finish}: {
  project: Project; scope: string; setScope: (scope: string) => void;
  disabled: boolean; processing: boolean;
  run: (action: () => Promise<void>) => Promise<boolean>;
  relink: (episode: string, path: string) => Promise<void>; repair: (problem: ExportProblem) => void;
  settingsVersion: number; openTool: (tool: Tool) => void; finish: () => void;
}) {
  const episodes = Object.keys(project.episodes).sort(compareEpisodes);
  const selected = episodes.includes(scope) ? scope : '';
  const [folder, setFolder] = useState('');
  const gapSetting = 'subtitle-workbench-export-short-gaps';
  const [layout,setLayout]=useState("auto");
  const [joinShortGaps, setJoinShortGaps] = useState(() => localStorage.getItem(gapSetting) !== 'off');
  const [confirmFolder,setConfirmFolder] = useState(false);
  const [loadedSettings,setLoadedSettings] = useState<number>();
  const [report,setReport] = useState<{key:string;result:string}>();
  const [checked, setChecked] = useState<{key: string; data: Checks}>();
  const [checkError, setCheckError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<Failure>();
  const [retryKind, setRetryKind] = useState<'srt' | 'delivery'>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [copied, setCopied] = useState(false);
  const params = new URLSearchParams({project:project.project_id, ...(selected ? {episode:selected} : {})});
  const query = 'export-check?' + params;
  const currentKey = query + ':' + project.revision + ':' + attempt;
  const checks = checked?.key === currentKey ? checked.data : undefined;

  useEffect(() => {
    const controller = new AbortController();
    void request<AppSettings>('ai-config',undefined,controller.signal)
      .then(data => {
        if (controller.signal.aborted) return;
        setFolder(data.export_folder);setConfirmFolder(data.confirm_export_folder);setLoadedSettings(settingsVersion);
      })
      .catch(error => {
        if (controller.signal.aborted) return;
        setFailure(explain(error));setFolder('');setConfirmFolder(true);setLoadedSettings(settingsVersion);
      });
    return () => controller.abort();
  }, [settingsVersion]);
  useEffect(() => {
    const controller = new AbortController();
    setCheckError('');
    void request<Checks>(query,undefined,controller.signal).then(data => {
      if (!controller.signal.aborted && data.revision === project.revision) setChecked({key:currentKey,data});
    }).catch(error => { if (!controller.signal.aborted) setCheckError((error as Error).message); });
    return () => controller.abort();
  },[currentKey,query,project.revision]);

  function execute(action: () => Promise<void>, kind?: 'srt' | 'delivery') {
    void run(async () => {
      setFailure(undefined); setCopied(false); setRetryKind(kind);
      try { await action(); }
      catch (error) { setFailure(explain(error)); setAttempt(value => value+1); }
    });
  }
  function chooseFolder() {
    execute(async () => {
      const path = await desktop?.pickPath('folder',folder);
      if (!path) return;
      const {result} = await request<{result:string}>('export-folder',{folder:path});
      setFolder(result); setReceipt(undefined);
    });
  }
  function write(kind: 'srt' | 'delivery') {
    execute(async () => {
      const destination = confirmFolder || !folder ? await desktop?.pickPath('folder',folder) : folder;
      if (!destination) return;
      setReceipt(undefined);
      const {result} = await request<{result:Receipt}>('export',{
        kind, folder:destination, episodes:selected ? [selected] : episodes, project_id:project.project_id, revision:project.revision,
        join_short_gaps:joinShortGaps, layout:kind==='delivery' ? layout : 'keep',
      });
      setReceipt(result);
    },kind);
  }
  function evaluate() {
    execute(async()=>{
      const reference = await desktop?.pickPath('srt');
      if (!reference) return;
      setReport(undefined);
      const {result:r} = await request<{result:{missing_reference_numbers:number[];extra_generated_numbers:number[];
        reference:number;onset_samples:number;median_abs_ms:number|null;token_f1:number|null;overlapping_rows:number;
        manual_review:number;reference_coverage:number|null;warnings:string[]}}>('quality-eval',{
        project_id:project.project_id,revision:project.revision,episode:selected,reference});
      const pct=(x:number|null)=>x===null?'无样本':(100*x).toFixed(1)+'%';
      setReport({key:currentKey,result:[
        filename(reference),'入点绝对误差中位数 '+(r.median_abs_ms===null?'无样本':r.median_abs_ms+' ms'),
        '可比入点 '+r.onset_samples+'/'+r.reference,'精修覆盖 '+pct(r.reference_coverage),'文本 F1 '+pct(r.token_f1),
        '疑漏 '+r.missing_reference_numbers.length+' 条','疑多 '+r.extra_generated_numbers.length+' 条',
        '重叠 '+r.overlapping_rows+' 条','需人工复核 '+r.manual_review+' 项',...r.warnings].join(' · ')});
    });
  }
  const problems = checks?.delivery ?? [];
  const groups = groupDeliveryProblems(problems);
  const unavailable = disabled || !checks || loadedSettings !== settingsVersion || ((!folder || confirmFolder) && !desktop);
  return <main className="export-page">
    <div className="export-content">
      <div className="section-heading"><h1>导出</h1><ToolsMenu label="AI 交接与项目备份"
        picks={['handoff','backup','conflicts','tasks','review']} disabled={disabled} onPick={openTool}/></div>
      <details><summary>本地质量评测</summary>
        <p>在导出范围选择单集，与同画面的精修 SRT 对比。使用当前已确认字幕，不含草稿，不改动交付检查。</p>
        <button disabled={!selected || disabled || processing || !desktop} onClick={evaluate}>选择精修 SRT 并评测</button>
        {report?.key===currentKey && <p role="status">{report.result}</p>}
        <small>按词序匹配，允许拆并句。命中不足一半的条目计疑漏或疑多，双方首词对齐且均覆盖至少一半才比较入点。人工复核量为阻断与建议合计。</small>
      </details>
      <section className="export-settings" aria-label="导出设置">
        <label>导出范围<select aria-label="导出范围" value={selected} disabled={disabled} onChange={event => {
          setScope(event.target.value); setReceipt(undefined); setFailure(undefined);
        }}><option value="">全部集数（{episodes.length} 集）</option>
          {episodes.map(ep => <option key={ep} value={ep}>第 {ep} 集</option>)}</select></label>
        <div><span className="export-label">保存目录</span><div className="folder">
          <span title={folder}>{folder || '请选择保存目录'}</span>
          <button disabled={disabled || !desktop} onClick={chooseFolder}><FolderOpen size={15}/>更换目录</button>
        </div></div>
        <label className="export-short-gaps"><input type="checkbox" checked={joinShortGaps} disabled={disabled} onChange={event => {
          setJoinShortGaps(event.target.checked);
          localStorage.setItem(gapSetting, event.target.checked ? 'on' : 'off');
        }}/>自动贴合 ≤ 0.25s 短空隙</label>
        <label>交付 SRT 正文换行<select aria-label="交付 SRT 正文换行" disabled={disabled} value={layout} onChange={e=>{setLayout(e.target.value);setReceipt(undefined);}}>
          <option value="auto">仅去掉自动折行（默认）</option>
          <option value="keep">保留所有换行</option>
          <option value="all">合并所有正文行（含人工换行）</option>
        </select><small>{layout==='all'?'将合并人工换行，旧数据的英文空格按标点推断，请核对。':'旧数据无法区分来源时保留原换行。当前 SRT 不受影响。'}</small></label>
      </section>
      {failure && <section className="export-message" role="alert">
        <strong>{failure.message}</strong><p>{failure.next}</p>
        <div className="actions">
          {failure.chooseFolder && <button disabled={disabled || !desktop} onClick={chooseFolder}>更换保存目录</button>}
          {retryKind && <button disabled={unavailable || Boolean((retryKind === 'srt' ? checks?.current : problems)?.length)}
            onClick={() => write(retryKind)}>重试导出</button>}
          <button disabled={!desktop} onClick={() => {
            void desktop?.copyText(failure.detail).then(() => setCopied(true)).catch(() => setCopied(false));
          }}>{copied ? '已复制错误详情' : '复制错误详情'}</button>
        </div>
      </section>}
      {receipt && <section className="export-message" role="status">
        <strong><Check size={16}/>已导出 {receipt.episodes} 集字幕</strong>
        <p>{receipt.directory}</p>
        <button disabled={!desktop} onClick={() => execute(async () => { await desktop?.openFolder(receipt.directory); })}><FolderOpen size={15}/>打开导出目录</button>
      </section>}
      {!!checks?.missing_media.length && <section className="export-message" aria-label="缺失素材">
        <strong><CircleAlert size={16}/>有原视频或音频找不到</strong>
        <p>已有字幕仍可导出。需要试听时，请重新定位原素材。</p>
        {checks.missing_media.map(item => <div key={item.episode} className="folder">
          <span title={item.path}>第 {item.episode} 集 · {filename(item.path)}</span>
          <button disabled={disabled || !desktop} onClick={() => execute(async () => {
            const path = await desktop?.pickPath('media',item.path);
            if (!path) return;
            try { await relink(item.episode,path); setAttempt(value => value+1); }
            catch (error) {
              const detail = (error as Error).message;
              setFailure({message:'素材未能重新关联。',next:'请选择这一集原来使用的同一份视频或音频。',detail});
            }
          })}>重新定位素材</button>
        </div>)}
      </section>}
      <section className="export-checks" aria-labelledby="checks-title">
        <div className="section-heading"><h2 id="checks-title">交付检查</h2>
          <span>{checks ? (groups.size ? `${groups.size} 项待处理` : '检查通过') : checkError ? '检查失败' : '检查中…'}</span>
        </div>
        {checkError && <div className="folder"><p role="alert">暂时无法读取项目状态。</p>
          <button disabled={disabled} onClick={() => setAttempt(value => value+1)}>重新检查</button></div>}
        {[...groups.entries()].map(([id,items]) => {
          const first = items.find(item=>item.issue_id) ?? items[0];
          const action = first.cue_id ? '去修复' : first.issue_id ? '去试听' :
            first.code === 'generation' ? '去生成' : ['conflict','task'].includes(first.code) ? '去处理' : '';
          return <div key={id} className="export-problem">
            <div>{[...new Set(items.map(item => item.message))].map(message => <p key={message}>{message}</p>)}</div>
            {action && <button disabled={disabled} onClick={() => repair(first)}>{action}</button>}
          </div>;
        })}
      </section>
    </div>
    <footer className="export-actions">
      <p>{processing ? '请先暂停或等待本地任务完成。' : !checks ? '等待交付检查。' : checks.current.length ?
        '当前字幕仍有时间或格式问题，请先修复。' : !folder || confirmFolder ? '点击导出后会打开窗口确认保存目录。' : '当前 SRT 使用已保存的字幕，待确认草稿保留在项目内。'}</p>
      <div className="actions">
        <button disabled={disabled || !checks || Boolean(problems.length)} onClick={finish}>完成并关闭项目</button>
        <button disabled={unavailable || Boolean(checks?.current.length)} onClick={() => write('srt')}>导出当前 SRT</button>
        <button className="primary" disabled={unavailable || Boolean(problems.length)} onClick={() => write('delivery')}><ArrowDownToLine size={16}/>导出交付 SRT</button>
      </div>
    </footer>
  </main>;
}
