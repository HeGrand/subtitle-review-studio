import { useEffect, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import { request } from './api';
import type { AppSettings, Cue, Project } from './api';
import { parseTime, timecode } from './ReviewWave';
import type { Tool } from './ToolsMenu';

const desktop = window.subtitleDesktop;
const handoffPrompt = '读取包内 README_先读我.md，按里面的任务开始审查并返回指定结果。';
type Bundle = {directory: string; zip?: string; missing?: string[]};
type TimingRow = {id: string; number?: number; text: string; start?: number; end_ms?: number; target: number; needs_listen?: boolean};
type AIResult = {reviewed:number; findings:number; unreviewed?:number; failures?:string[]};
type Execute = (action: () => Promise<unknown>) => Promise<boolean>;
type Mutate = <T = unknown>(route: string, body: object) => Promise<T>;

export function ToolsPanel({tool, project, episode, cueId, busy, disabled, run, mutate, onLocate, onChangeTool}: {
  tool: Tool; project: Project; episode: string; cueId?: string; busy: boolean; disabled: boolean; run: Execute; mutate: Mutate;
  onLocate: (id: string) => void; onChangeTool: (tool: Tool | 'settings') => void;
}) {
  if (tool === 'onset' || tool === 'gaps') return <TimingPanel key={tool+episode} {...{tool,project,episode,busy,disabled,run,mutate}}/>;
  if (tool === 'subtitle' || tool === 'add') return <SubtitlePanel key={tool+episode+(cueId ?? '')} {...{tool,project,episode,cueId,disabled,run,mutate,onLocate}}/>;
  if (tool === 'review') return <AIReviewPanel key={project.project_id} {...{project,episode,disabled,run,mutate,onChangeTool}}/>;
  if (tool === 'maintenance') return <MaintenancePanel {...{disabled,run,mutate}}/>;
  if (tool === 'terms' || tool === 'titles') return <LanguageTools key={tool} {...{tool,project,disabled,run,mutate}}/>;
  if (tool === 'outside') return <OutsideIssues {...{project,disabled,run,mutate}}/>;
  if (tool === 'tasks' || tool === 'conflicts') {
    const items = (tool === 'tasks' ? project.review_tasks : project.opinion_conflicts) ?? [];
    return <ReviewTasks key={tool} items={items.filter(item=>!item.resolved && item.in_scope !== false)}
      kind={tool === 'tasks' ? 'task' : 'conflict'} disabled={disabled} run={run} mutate={mutate} onLocate={onLocate}/>;
  }
  return <BundlePanel key={tool} tool={tool} disabled={disabled} busy={busy} run={run} mutate={mutate}/>;
}

const rowOf = (cue: Cue) => cue.current ?? cue.draft ?? cue.accepted;
function OutsideIssues({project,disabled,run,mutate}:{project:Project;disabled:boolean;run:Execute;mutate:Mutate}) {
  const [selected,setSelected] = useState<string[]>([]);
  const issues = project.issues.filter(item=>item.in_scope===false && !item.excluded_by_user);
  const ids = issues.filter(item=>selected.includes(item.id)).map(item=>item.id);
  return <div className="tool-panel">
    <p>这些识别记录没有对应字幕，可批量收起。收起后保留在项目记录中。</p>
    <div className="actions">
      <button disabled={!issues.length || disabled} onClick={()=>setSelected(issues.map(item=>item.id))}>全选范围外记录</button>
      <button disabled={!ids.length || disabled} onClick={()=>void run(async()=>{
        await mutate('scope-ignore',{ids});setSelected([]);
      })}>收起选中记录</button>
    </div>
    {issues.map(item=><label className="check-label" key={item.id}><input type="checkbox" disabled={disabled} checked={selected.includes(item.id)}
      onChange={event=>setSelected(event.target.checked ? [...selected,item.id] : selected.filter(id=>id!==item.id))}/>
      第 {item.episode} 集 · {timecode(item.start_ms)} · {item.evidence_text || item.text || item.message || item.kind}</label>)}
  </div>;
}

type SubtitleAction = 'prev'|'next'|'shared'|'pending'|'restore';
const subtitleActions: Record<SubtitleAction,string> = {
  prev:'与上一条合并',next:'与下一条合并',shared:'和下一条调切点',pending:'恢复待审',restore:'恢复原文为草稿',
};
function SubtitlePanel({tool,project,episode,cueId,disabled,run,mutate,onLocate}: {
  tool:'subtitle'|'add'; project:Project; episode:string; cueId?:string; disabled:boolean; run:Execute; mutate:Mutate;
  onLocate:(id:string)=>void;
}) {
  const cues = project.cues.filter(item=>item.episode===episode && (!rowOf(item).deleted || item.id===cueId))
    .sort((a,b)=>rowOf(a).start_ms-rowOf(b).start_ms || a.id.localeCompare(b.id));
  const index = cues.findIndex(item=>item.id===cueId);
  const cue = cues[index];
  const row = cue && rowOf(cue);
  const [action,setAction] = useState<SubtitleAction>();
  const [text,setText] = useState('');
  const [start,setStart] = useState(()=>timecode(row?.end_ms ?? 0));
  const [end,setEnd] = useState(()=>timecode((row?.end_ms ?? 0)+1000));
  const [message,setMessage] = useState('');
  const startMs = parseTime(start), endMs = parseTime(end);
  const merge = action === 'prev' || action === 'next';
  const neighbor = merge || action === 'shared' ? cues[index+(action==='prev' ? -1 : 1)] : undefined;
  const invalid = tool === 'add' ? !text.trim() || startMs === null || endMs === null || endMs <= startMs :
    action === 'shared' ? !row || !neighbor || startMs === null || startMs <= row.start_ms || startMs >= rowOf(neighbor).end_ms :
    merge ? !neighbor || !text.trim() : !action || !cue;

  function select(next: SubtitleAction) {
    if (!row) return;
    setAction(next);setMessage('');
    const adjacent = cues[index+(next==='prev' ? -1 : 1)];
    if (next === 'shared' && adjacent) {
      setStart(timecode((row.end_ms+rowOf(adjacent).start_ms)/2));
    } else if ((next === 'prev' || next === 'next') && adjacent) {
      const other = rowOf(adjacent).text;
      setText(next === 'prev' ? other+' '+row.text : row.text+' '+other);
    }
  }
  return <div className="tool-panel">
    {tool === 'subtitle' && (cue ? <><p>第 {episode} 集 · #{cue.source_number ?? '新增'}</p>
      <div className="actions tool-actions">
        {(Object.keys(subtitleActions) as SubtitleAction[]).filter(item=>row?.deleted ? item==='restore' :
          project.mode==='generation' || !['shared','prev','next'].includes(item))
          .map(item=><button key={item} aria-pressed={item===action} disabled={disabled || (item==='prev' && index===0) ||
            ((item==='next' || item==='shared') && index===cues.length-1)} onClick={()=>select(item)}>{subtitleActions[item]}</button>)}
      </div></> : <p>当前字幕已移除。</p>)}
    {tool === 'add' && <p>第 {episode} 集 · 新字幕将加入听改队列，确认后进入交付字幕。</p>}
    {(tool === 'add' || merge) && <label>字幕文字<textarea rows={2}
      value={text} onChange={event=>setText(event.target.value)} disabled={disabled}/></label>}
    {(tool === 'add' || action === 'shared') && <label>{action === 'shared' ? '共同切点' : '入点'}<input value={start} onChange={event=>setStart(event.target.value)} disabled={disabled}/></label>}
    {tool === 'add' && <label>出点<input value={end} onChange={event=>setEnd(event.target.value)} disabled={disabled}/></label>}
    {(action || tool === 'add') && <button className="primary" disabled={disabled || invalid} onClick={()=>void run(async()=>{
      if (tool === 'add') {
        const id = await mutate<string>('add-cue',{episode,row:{text:text.trim(),start_ms:startMs,end_ms:endMs}});
        onLocate(id);return;
      }
      if (!cue || !action) return;
      if (action === 'shared' && neighbor) {
        await mutate('subtitle-layout',{id:cue.id,action:'shared-boundary',values:{next_id:neighbor.id,boundary_ms:startMs,before:[rowOf(cue),rowOf(neighbor)]}});
      } else if (merge && neighbor) {
        const [left,tail] = action==='prev' ? [neighbor,cue] : [cue,neighbor];
        await mutate('subtitle-layout',{id:left.id,action:'merge',values:{text,next_id:tail.id}});
        onLocate(left.id);return;
      } else {
        await mutate('edit',{ids:[cue.id],action});
      }
      setAction(undefined);setMessage('已保存，可在听改页撤销。');
    })}>保存操作</button>}
    {message && <p role="status">{message}</p>}
  </div>;
}

function MaintenancePanel({disabled,run,mutate}:{disabled:boolean;run:Execute;mutate:Mutate}) {
  const [plan,setPlan] = useState<{token:string; warning:string; files:{path:string}[]; bytes:number}>();
  const [message,setMessage] = useState('');
  return <div className="tool-panel">
    <div className="actions">
      <button disabled={disabled} onClick={()=>void run(async()=>{
        await mutate('acceleration-reset',{});setMessage('已重置测速，下次识别时重新检测。');
      })}>重新检测识别设备</button>
      <button disabled={disabled} onClick={()=>void run(async()=>{
        setPlan(await mutate('cleanup-plan',{}));setMessage('');
      })}>预览可清理缓存</button>
    </div>
    {plan && <div className="tool-result">
      <p>{plan.files.length} 个文件 · {(plan.bytes/1048576).toFixed(2)} MB。{plan.warning}</p>
      {plan.files.length > 0 && <button disabled={disabled} onClick={()=>void run(async()=>{
        const files=await mutate<{deleted?:boolean}[]>('cleanup',{token:plan.token});
        setPlan(undefined);setMessage('已清理 '+files.filter(row=>row.deleted).length+' 个缓存文件。');
      })}>确认清理所列缓存</button>}
    </div>}
    {message && <p role="status">{message}</p>}
  </div>;
}

type TermGroup = {id:string; canonical:string; pending:number; members:{id:string;episode:string;text:string; protected:boolean}[]};
type TitleCandidate = {ids:string[];episode:string;text:string;eligible:boolean;reasons:string[]};
function LanguageTools({tool,project,disabled,run,mutate}:{
  tool:'terms'|'titles';project:Project;disabled:boolean;run:Execute;mutate:Mutate;
}) {
  const [plan,setPlan] = useState<{token:string;groups?:TermGroup[];candidates?:TitleCandidate[];revision:number}>();
  const [ids,setIds] = useState<string[]>([]);
  const [groupId,setGroupId] = useState('');
  const [choice,setChoice] = useState('script');
  const [text,setText] = useState('');
  const [message,setMessage] = useState('');
  const group=plan?.groups?.find(item=>item.id===groupId);
  const stale=plan?.revision!==project.revision;
  return <div className="tool-panel">
    <button disabled={disabled} onClick={()=>void run(async()=>{
      const result=await mutate<Omit<NonNullable<typeof plan>,'revision'>>(tool==='terms'?'term-preview':'merge-preview',{});
      setPlan({...result,revision:project.revision});
      setIds(result.candidates?.filter(row=>row.eligible).map(row=>row.ids[0]) ?? []);
      setGroupId(result.groups?.[0]?.id ?? '');setText(result.groups?.[0]?.canonical ?? '');setMessage('');
    })}>预览{tool==='terms'?'术语组':'可合并称谓'}</button>
    {plan && !(plan.groups?.length || plan.candidates?.length) && <p>没有待处理的结果。</p>}
    {plan && stale && <p>字幕已变化，请重新预览。</p>}
    {plan?.groups?.length ? <label>术语组<select value={groupId} onChange={event=>{
      setGroupId(event.target.value);setText(plan.groups?.find(item=>item.id===event.target.value)?.canonical ?? '');
    }}>{plan.groups.map(row=><option key={row.id} value={row.id}>{row.canonical} · {row.pending} 处待确认</option>)}</select></label> : null}
    {group && <>
      <ul>{group.members.map(row=><li key={row.id}>第 {row.episode} 集 · {row.text}{row.protected ? '（已有人工修改）' : ''}</li>)}</ul>
      <label>统一依据<select value={choice} onChange={event=>setChoice(event.target.value)}>
        <option value="script">依据剧本</option><option value="current">保留当前写法</option><option value="audio">按音频指定写法</option>
      </select></label>
      {choice==='audio' && <label>统一术语<input value={text} onChange={event=>setText(event.target.value)}/></label>}
      <button disabled={disabled || stale || (choice==='audio' && !text.trim())} onClick={()=>void run(async()=>{
        const result=await mutate<{applied:number}>('term-apply',{group_id:group.id,choice,text,token:plan?.token});
        setPlan(undefined);setMessage('已处理 '+result.applied+' 处，可撤销。');
      })}>应用本组术语</button>
    </>}
    {plan?.candidates?.map(row=><label key={row.ids[0]} className="check-label"><input type="checkbox"
      disabled={!row.eligible || stale} checked={ids.includes(row.ids[0])} onChange={event=>{
        setIds(event.target.checked ? [...ids,row.ids[0]] : ids.filter(id=>id!==row.ids[0]));
      }}/>第 {row.episode} 集 · {row.text} {row.reasons.join('；')}</label>)}
    {!!ids.length && <button disabled={disabled || stale} onClick={()=>void run(async()=>{
      const result=await mutate<{merged:number}>('merge-apply',{ids,token:plan?.token});
      setPlan(undefined);setIds([]);setMessage('已合并 '+result.merged+' 处，可撤销。');
    })}>应用勾选的合并项</button>}
    {message && <p role="status">{message}</p>}
  </div>;
}

function BundlePanel({tool, disabled, busy, run, mutate}: {
  tool: 'handoff' | 'backup'; disabled: boolean; busy: boolean; run: Execute; mutate: Mutate;
}) {
  const [includeVideo,setIncludeVideo] = useState(false);
  const [result,setResult] = useState<Bundle>();
  const [feedback,setFeedback] = useState('');
  function pack(full: boolean) {
    void run(async () => {
      const {export_folder} = await request<AppSettings>('ai-config');
      const folder = await desktop?.pickPath('folder',export_folder);
      if (!folder) return;
      setResult(undefined); setFeedback('');
      setResult(await mutate<Bundle>('export',{folder,kind:tool === 'backup' ? 'backup' : 'ai',full,include_video:includeVideo}));
    });
  }
  return <div className="tool-panel">
    {tool === 'handoff' ? <>
      <p>把字幕和审查证据交给外部 AI。轻量包附疑点音频，完整包附整集音频。</p>
      <div className="actions tool-actions">
        <button className="primary" disabled={disabled || !desktop} onClick={()=>pack(false)}>导出文字与疑点音频包</button>
        <button disabled={disabled || !desktop} onClick={()=>pack(true)}>导出含完整音频包</button>
      </div>
      <div className="actions tool-actions">
        <button disabled={disabled || !desktop} onClick={()=>void run(async()=>{await desktop?.copyText(handoffPrompt);setFeedback('已复制交接提示词。');})}>复制交接提示词</button>
        <button disabled={disabled || !desktop} onClick={()=>void run(async()=>{
          const path = await desktop?.pickPath('json');
          if (!path) return;
          await mutate('import',{path});
          setFeedback('AI 意见已导入，可在听改中查看。');
        })}>导入 AI 意见 JSON</button>
      </div>
    </> : <>
      <p>备份项目进度、原字幕、资料和现有证据。</p>
      <label className="check-label"><input type="checkbox" checked={includeVideo} disabled={busy}
        onChange={event=>setIncludeVideo(event.target.checked)}/>附带原视频和音频</label>
      <button className="primary" disabled={disabled || !desktop} onClick={()=>pack(false)}>选择目录并备份</button>
    </>}
    {busy && <p role="status">正在处理，请稍候…</p>}
    {feedback && <p role="status">{feedback}</p>}
    {result && <div className="tool-result" role="status">
      <strong>已保存</strong><p>{result.zip || result.directory}</p>
      {result.missing?.map((item,index)=><p key={index}>{item}</p>)}
      <button disabled={disabled || !desktop} onClick={()=>void run(()=>desktop!.openFolder(result.directory))}><FolderOpen size={15}/>打开输出目录</button>
    </div>}
  </div>;
}

function ReviewTasks({items,kind,disabled,run,mutate,onLocate}: {
  items: NonNullable<Project['review_tasks']>; kind:'task'|'conflict'; disabled:boolean;
  run:Execute; mutate:Mutate; onLocate:(id:string)=>void;
}) {
  const [notes,setNotes] = useState<Record<string,string>>({});
  return <div className="tool-panel">
    {!items.length && <p>没有待处理的{kind === 'task' ? '审查任务' : '意见冲突'}。</p>}
    {items.map(item=>{
      const id = item.stable_id || item.related_stable_ids?.[0] || item.opinion?.stable_id;
      return <section key={item.id} className="tool-result">
        <p>{item.episode ? '第 '+item.episode+' 集 · ' : ''}{item.reason || item.message || '请核对此项意见。'}</p>
        {id && <button disabled={disabled} onClick={()=>onLocate(id)}>定位字幕</button>}
        <label>处理说明<textarea rows={2} value={notes[item.id] ?? ''}
          onChange={event=>setNotes(previous=>({...previous,[item.id]:event.target.value}))}/></label>
        <button disabled={disabled || !notes[item.id]?.trim()} onClick={()=>void run(()=>mutate('resolve',{
          kind,id:item.id,resolved:true,note:notes[item.id].trim(),
        }))}>记录为已处理</button>
      </section>;
    })}
  </div>;
}

function TimingPanel({tool,project,episode,disabled,busy,run,mutate}: {
  tool:'onset'|'gaps'; project:Project; episode:string; disabled:boolean; busy:boolean; run:Execute; mutate:Mutate;
}) {
  const [plan,setPlan] = useState<{revision:number; rows:TimingRow[]}>();
  const [selected,setSelected] = useState<Record<string,string>>({});
  const [status,setStatus] = useState('');
  const onset = tool === 'onset';
  const stale = plan && plan.revision !== project.revision;
  const changes = Object.fromEntries(Object.entries(selected).map(([id,value])=>[id,parseTime(value)]));
  return <div className="tool-panel">
    <p>第 {episode} 集 · {onset ? '检测人声起点。' : '检测连续人声覆盖的短空档。'}采用后可撤销。</p>
    <button disabled={disabled} onClick={()=>void run(async()=>{
      const rows = await mutate<TimingRow[]>('generation-'+(onset ? 'onset' : 'gap')+'-preview',{episode});
      setPlan({revision:project.revision,rows});
      setSelected(Object.fromEntries(rows.filter(row=>!row.needs_listen).map(row=>[row.id,timecode(row.target)])));
      setStatus(rows.length ? '' : '本集没有发现可应用的建议。');
    })}>{busy ? '正在处理…' : '检测本集'}</button>
    {stale && <p className="error">字幕已经变化，请重新检测。</p>}
    {plan?.rows.map(row=><div className="tool-result" key={row.id}>
      <label className="check-label"><input type="checkbox" checked={row.id in selected} disabled={disabled || stale}
        onChange={event=>setSelected(previous=>{
          const next = {...previous};
          if(event.target.checked) next[row.id]=timecode(row.target); else delete next[row.id];
          return next;
        })}/>{row.number ? '#'+row.number+' · ' : ''}{row.text}{row.needs_listen ? '（建议先试听）' : ''}</label>
      <p>{timecode((onset ? row.start : row.end_ms) ?? 0)} → {timecode(row.target)}</p>
      {onset && row.id in selected && <label>拟用入点<input value={selected[row.id]} disabled={disabled || stale}
        onChange={event=>setSelected(previous=>({...previous,[row.id]:event.target.value}))}/></label>}
    </div>)}
    {plan?.rows.length ? <button className="primary" disabled={disabled || stale || !Object.keys(changes).length ||
      Object.values(changes).some(value=>value === null)} onClick={()=>void run(async()=>{
        const result = await mutate<{applied:number}>('generation-'+(onset ? 'onset' : 'gap')+'-apply',{
          episode,preview_revision:plan.revision,...(onset ? {changes} : {ids:Object.keys(changes)}),
        });
        setPlan(undefined);setSelected({});setStatus('已保存 '+result.applied+' 条时间调整。');
      })}>采用勾选项</button> : null}
    {status && <p role="status">{status}</p>}
  </div>;
}

function AIReviewPanel({project,episode,disabled,run,mutate,onChangeTool}: {
  project:Project; episode:string; disabled:boolean; run:Execute; mutate:Mutate; onChangeTool:(tool: Tool | 'settings')=>void;
}) {
  const [configured,setConfigured] = useState<boolean>();
  const [checkingError,setCheckingError] = useState(false);
  const [status,setStatus] = useState('');
  const [failures,setFailures] = useState<string[]>([]);
  const episodes = Object.keys(project.episodes).filter(ep=>project.cues.some(cue=>
    cue.episode === ep && cue.status !== 'approved' && !cue.draft && !cue.accepted.deleted));
  function review(list:string[]) {
    void run(async()=>{
      let reviewed=0,findings=0,unreviewed=0;
      const problems:string[]=[];
      setFailures([]);
      for(const [index,ep] of list.entries()) {
        setStatus('正在复查第 '+ep+' 集（'+(index+1)+' / '+list.length+'）…');
        try {
          const result=await mutate<AIResult>('ai-review-episode',{episode:ep,resume:true});
          reviewed+=result.reviewed;findings+=result.findings;unreviewed+=result.unreviewed ?? 0;
          problems.push(...(result.failures ?? []).map(error=>'第 '+ep+' 集 · '+error));
        } catch(error) {problems.push('第 '+ep+' 集 · '+(error as Error).message);}
      }
      setFailures(problems);
      setStatus('已复查 '+reviewed+' 条，'+findings+' 条需核对，'+unreviewed+' 条未完成。');
    });
  }
  useEffect(()=>{
    const controller = new AbortController();
    void request<AppSettings>('ai-config',undefined,controller.signal).then(config=>setConfigured(Boolean(config.base_url && config.model)))
      .catch(()=>{if(!controller.signal.aborted) setCheckingError(true);});
    return ()=>controller.abort();
  },[]);
  return <div className="tool-panel">
    <p>复查会把待审核字幕、识别文字和对应文稿片段发给已配置的 AI 服务，可能产生 API 费用。</p>
    {checkingError ? <p className="error">无法读取 AI 配置，请重新打开此工具。</p> : configured === undefined ? <p>正在读取配置…</p> :
      !configured ? <div className="actions tool-actions">
        <button disabled={disabled} onClick={()=>onChangeTool('settings')}>去设置 AI 接口</button>
        <button disabled={disabled} onClick={()=>onChangeTool('handoff')}>前往 AI 交接</button>
      </div> : <div className="actions">
        <button className="primary" disabled={disabled || !episodes.length} onClick={()=>review(episodes)}>
          {episodes.length ? '开始复查 '+episodes.length+' 集' : '没有待复查的字幕'}</button>
        {episodes.length > 1 && episodes.includes(episode) &&
          <button disabled={disabled} onClick={()=>review([episode])}>只复查第 {episode} 集</button>}
      </div>}
    {status && <p role="status">{status}</p>}
    {failures.length>0 && <details><summary>查看未完成原因</summary>{failures.map((text,index)=><p key={index}>{text}</p>)}</details>}
  </div>;
}
