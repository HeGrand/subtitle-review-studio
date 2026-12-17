import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import * as Dialog from '@radix-ui/react-dialog';
import { version } from '../package.json';
import { AudioLines, ArrowDownToLine, ArrowRight, Check, ChevronDown, CircleAlert, Clapperboard, Clipboard, FileText, Film, FolderOpen, Plus, RotateCcw, Settings2, X } from 'lucide-react';
import { compareEpisodes, episodeFromFilename, episodeId, extractionPrompt, filename, request, stripFence } from './api';
import type { AppSettings, AppState, Language, Project, UpdateState } from './api';
import { ReviewPage } from './ReviewPage';
import type { ReviewGuard, ReviewSaveStatus } from './ReviewPage';
import { ExportPage } from './ExportPage';
import type { ExportProblem } from './ExportPage';
import { SettingsPanel } from './SettingsPanel';
import { ReviewMaterials } from './ReviewMaterials';
import { ToolsPanel } from './ToolsPanel';
import { toolTitles } from './ToolsMenu';
import type { Tool } from './ToolsMenu';
import './style.css';
import './review.css';
import './export.css';
import './dialogs.css';
import { BatchManuscript } from './BatchManuscript';

type Draft = { project: string; episode: string; language: Language; text: string };
type Binding = { path: string; episode: string; reason?: string };
type ReviewPatch = Pick<Project,'cues'|'issues'|'delivery_checks'|'quality'|'revision'|'saved_at'|'can_undo'|'can_redo'> & {episodes:string[]};
type View = 'generate' | 'review' | 'screening' | 'export';
type Modal = 'flow' | 'create' | 'open' | 'settings' | 'rematch' | 'bindings' | 'tools' | 'batch' | 'episode' | 'batch-ai' | 'manuscript-ai' | 'review-create' | 'match-settings' | 'finish' | 'update';
type GenerationVersion = {id:string;at:string;rows:{text:string; start_ms:number; end_ms:number}[]};
const empty: AppState = { project: null, recent: [], models: [], processing: false };
const desktop = window.subtitleDesktop;
const episodeOrder = (p: Project) => [...new Set([...Object.keys(p.episodes), ...Object.keys(p.generation?.episode_source ?? {})])].sort(compareEpisodes);

function hasRepeatedPassage(text: string) {
  const lines = text.split(/\r?\n/).map(line=>line.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')).filter(Boolean);
  const starts = new Map<string,number[]>();
  return lines.some((line,second)=>{
    const previous = starts.get(line) ?? [];
    const copy = previous.some(first=>{
      const distance = second-first;
      if (distance < 3 || distance > lines.length-second+2) return false;
      let length = 1;
      while (length < distance && second+length < lines.length && lines[first+length] === lines[second+length]) length++;
      return length >= 3 && distance-length <= 2 && new Set(lines.slice(first,first+length)).size >= 3;
    });
    starts.set(line,[...previous,second]);
    return copy;
  });
}

function Workbench() {
  const [state, setState] = useState(empty);
  const [appUpdate, setAppUpdate] = useState<UpdateState>();
  const [updateBusy, setUpdateBusy] = useState<'check'|'download'>();
  const [updateMessage, setUpdateMessage] = useState<{message?:string; error?:string} | null>(null);
  const updateInProgress = useRef(false);
  const current = useRef(empty);
  const serial = useRef(0);
  const active = useRef(false);
  const autosave = useRef<Promise<boolean> | null>(null);
  const draftRef = useRef<Draft | null>(null);
  const closeHandler = useRef<() => void>(() => {});
  const reviewGuard = useRef<ReviewGuard>(null);
  const [view, setView] = useState<View>(() =>
    new URLSearchParams(location.search).get('view') === 'export' ? 'export' : 'generate');
  const [repairTarget, setRepairTarget] = useState<ExportProblem>();
  const [exportScopes, setExportScopes] = useState<Record<string,string>>({});
  const [settingsVersion,setSettingsVersion] = useState(0);
  const [activeTool,setActiveTool] = useState<{tool:Tool;episode:string;cueId?:string}>();
  const [reviewSaveStatus, setReviewSaveStatus] = useState<ReviewSaveStatus>('saved');
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [connected, setConnected] = useState(false);
  const [episode, setEpisode] = useState('');
  const [language, setLanguage] = useState<Language>('en');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [modal, setModal] = useState<Modal | null>(null);
  const [includeAudioBatch, setIncludeAudioBatch] = useState(false);
  const [folder, setFolder] = useState('');
  const [projectName, setProjectName] = useState('');
  const [scriptPath, setScriptPath] = useState('');
  const [scriptDragging, setScriptDragging] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<{key: string; failed: boolean} | null>(null);
  const [bindings, setBindings] = useState<Binding[]>([]);
  const [bindingLanguage, setBindingLanguage] = useState<Language>('en');
  const [dragging, setDragging] = useState(false);
  const [model, setModel] = useState(() => localStorage.getItem('subtitle-workbench-model') ?? '');
  const [theme, setTheme] = useState(() => localStorage.getItem('subtitle-workbench-theme') ?? 'dark');
  const [notice, setNotice] = useState('');
  const [retry,setRetry] = useState<string[]>();
  const completion=useRef({shown:false});
  const [batch, setBatch] = useState<{failures?:Record<string,string>;project:string; episodes:string[]; missing:string[]}>();
  const [error, setError] = useState('');
  const [modalError, setModalError] = useState('');
  const [versions, setVersions] = useState<GenerationVersion[]>([]);
  const [chosenVersion, setChosenVersion] = useState('');
  const [episodeReason, setEpisodeReason] = useState('');
  const p = state.project;
  const generation = p?.mode === 'generation';
  const order = p && generation ? episodeOrder(p) : [];
  const videoOrder = order.filter(key => p?.episodes[key]?.media);
  const ep = order.includes(episode) ? episode : (videoOrder[0] ?? order[0] ?? '');
  const media = p?.episodes[ep];
  const lang = media?.generation_language ?? language;
  const source = p?.generation?.episode_source?.[ep];
  const parentEpisode = /[A-Z]$/.test(ep) ? ep.slice(0,-1) : '';
  const hasWholeEpisodeScript = !source?.length && parentEpisode && p?.generation?.episode_source?.[parentEpisode]?.length;
  const copyKey = JSON.stringify([p?.project_id, ep, lang]);
  const feedback = copyFeedback?.key === copyKey ? copyFeedback : null;
  const script = p?.references.find(row => row.id === p.generation?.reference_id);
  const lines = p?.generation?.lines?.filter(item => item.episode === ep && item.language === lang) ?? [];
  const manuscript = draft?.project === p?.project_id && draft?.episode === ep && draft?.language === lang ? draft.text : lines.map(item => item.text).join('\n');
  const repeatedPassage = useMemo(()=>hasRepeatedPassage(manuscript),[manuscript]);
  const hasText = Boolean(manuscript.trim());
  const episodesWithCues = new Set(p?.cues.map(cue => cue.episode));
  const generated = (id: string) => Boolean(p?.episodes[id]?.original_srt || episodesWithCues.has(id));
  const scriptsByEpisode = new Set(p?.generation?.lines?.filter(row => row.text.trim() &&
    row.language === p?.episodes[row.episode]?.generation_language).map(row => row.episode));
  const pendingVideos = videoOrder.filter(id => !generated(id));
  const withScript = pendingVideos.filter(id => scriptsByEpisode.has(id));
  const withoutScript = pendingVideos.filter(id => !scriptsByEpisode.has(id));
  const batchEpisodes = includeAudioBatch ? pendingVideos : withScript;
  const unboundScripts = order.filter(id => !p?.episodes[id]?.media && !generated(id));
  const batchRun = batch?.project === p?.project_id ? batch : undefined;
  const batchJobs = batchRun?.episodes.map(id => p?.jobs[id]) ?? [];
  const batchDone = batchJobs.filter(job => job?.status === 'done').length;
  const batchFailed = batchJobs.filter(job => job?.status === 'failed').length;
  const skipped = Object.keys(batchRun?.failures ?? {}).length + (batchRun?.missing.length ?? 0);
  const batchProgress = batchJobs.reduce((sum,job) => sum + (job?.status === 'failed' ? 100 : job?.progress ?? 0),0);
  const alreadyGenerated = generated(ep);
  const job = p?.jobs[ep];
  const locked = busy || state.processing;
  const canEdit = Boolean(ep && p && !alreadyGenerated && !locked && connected);
  const canChooseScript = Boolean(connected && !locked && !p?.cues.length);

  async function refresh() {
    const ticket = ++serial.current;
    try {
      const next = await request<AppState>('state');
      if (ticket !== serial.current) return;
      current.current = next; setState(next); setConnected(true);
    } catch (failure) {
      if (ticket === serial.current) throw failure;
    }
  }
  useEffect(() => {
    let stopped = false;
    let timer = 0;
    async function poll() {
      if (!active.current) {
        try { await refresh(); }
        catch (failure) { if (!stopped) { setConnected(false); setError((failure as Error).message); } }
      }
      if (!stopped) timer = window.setTimeout(poll, current.current.processing ? 900 : 3600);
    }
    void poll();
    return () => { stopped = true; clearTimeout(timer); ++serial.current; };
  }, []);
  useEffect(() => {
    const preferred = matchMedia('(prefers-color-scheme: dark)');
    const apply = () => { document.documentElement.dataset.theme = theme === 'system' ? (preferred.matches ? 'dark' : 'light') : theme; };
    apply();
    preferred.addEventListener('change', apply);
    localStorage.setItem('subtitle-workbench-theme', theme);
    return () => preferred.removeEventListener('change', apply);
  }, [theme]);
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    void request<AppSettings>('ai-config',undefined,controller.signal).then(config=>{
      if (config.workbench_theme) setTheme(config.workbench_theme);
    }).catch(()=>{});
    return ()=>controller.abort();
  },[connected]);
  useEffect(() => {
    if (!draft || locked || !connected) return;
    const timer = setTimeout(() => {
      autosave.current = run(saveDraft, false);
      void autosave.current.finally(() => { autosave.current = null; });
    }, 900);
    return () => clearTimeout(timer);
  }, [draft, locked, connected]);
  useEffect(() => { desktop?.onCloseRequested(() => closeHandler.current()); }, []);
  useEffect(() => {
    if (!desktop) return;
    void desktop.updateResult?.().then(setUpdateMessage).catch(()=>{});
    const timer = window.setTimeout(() => void updateAction('check', true), 3000);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!copyFeedback) return;
    const timer = window.setTimeout(() => setCopyFeedback(null), 3000);
    return () => clearTimeout(timer);
  }, [copyFeedback]);
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => { if (draftRef.current || reviewGuard.current?.unsaved()) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, []);

  function setLocalDraft(value: Draft | null) { draftRef.current = value; setDraft(value); }
  function showDialog(value: Modal) { setModalError(''); setModal(value); }
  async function updateAction(action: 'check'|'download'|'install', quiet = false) {
    if (!desktop || updateInProgress.current) return;
    updateInProgress.current = true;
    if (action !== 'install') setUpdateBusy(action);
    if (!quiet) setUpdateMessage(null);
    try {
      if (action === 'install') await desktop.installUpdate();
      else setAppUpdate(await (action === 'check' ? desktop.checkUpdate() : desktop.downloadUpdate()));
    } catch (error) {
      if (!quiet) setUpdateMessage({error: (error as Error).message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')});
    } finally {
      updateInProgress.current = false;
      setUpdateBusy(undefined);
    }
  }
  function changeModel(value: string) { setModel(value); localStorage.setItem('subtitle-workbench-model', value); }
  async function mutate<T = unknown>(route: string, data: object) {
    const project = current.current.project;
    if (!project) throw Error('请先打开项目。');
    const result = await request<{result: T}>(route, { ...data, project_id: project.project_id, revision: project.revision });
    await refresh();
    return result.result;
  }
  async function reviewWrite(route: string, body: object) {
    if (active.current) throw Error('另一项操作仍在进行，请稍后重试。');
    active.current = true; ++serial.current;
    try {
      const project = current.current.project;
      if (!project) throw Error('请重新打开项目。');
      const response = await request<{result:unknown;project?:Project;patch?:ReviewPatch}>(route, {
        ...body, project_id: project.project_id, revision: project.revision, return_project: true,
      });
      let updated = response.project;
      if (response.patch) {
        const {episodes,cues,issues,delivery_checks,...metadata} = response.patch;
        const affected = new Set(episodes);
        updated = {...project,...metadata,quality:{...project.quality,...response.patch.quality},
          cues:[...project.cues.filter(cue=>!affected.has(cue.episode)),...cues],
          issues:[...project.issues.filter(issue=>!affected.has(issue.episode)),...issues],
          delivery_checks:[...project.delivery_checks.filter(item=>!item.episode || !affected.has(item.episode)),...delivery_checks]};
      }
      if (!updated) throw Error('本机服务版本较旧，请重启后检查已写入的进度。');
      const next = {...current.current,project:updated};
      current.current = next; setState(next);
      return {result:response.result,project:updated};
    } catch (failure) {
      try { await refresh(); } catch { setConnected(false); }
      throw failure;
    } finally { active.current = false; }
  }
  async function saveDraft() {
    const item = draftRef.current;
    if (!item) return;
    if (current.current.project?.project_id !== item.project) throw Error('项目已切换，文稿仍保留在编辑框。');
    await mutate('generation-confirm', {episode: item.episode, language: item.language, lines: item.text.split(/\r?\n/)});
    if (draftRef.current === item) setLocalDraft(null);
  }
  async function run(fn: () => Promise<unknown>, showError = true) {
    if (showError && autosave.current) await autosave.current;
    if (active.current) return false;
    active.current = true; ++serial.current;
    if (showError) setBusy(true); else setSaving(true);
    if (showError) { setError(''); setNotice(''); setModalError(''); }
    try { await fn(); return true; }
    catch (failure) {
      const message = (failure as Error).message;
      setError(message); setModalError(message);
      if (showError) { try { await refresh(); } catch { setConnected(false); } }
      return false;
    } finally { active.current = false; if (showError) setBusy(false); else setSaving(false); }
  }
  closeHandler.current = () => {
    void (async () => {
      if (!await leaveReview()) { desktop?.cancelClose(); return; }
      if (active.current && !autosave.current) { desktop?.cancelClose(); setNotice('请等本次保存或文件选择结束再关闭。'); return; }
      const ok = await run(async () => { await saveDraft(); await request('close', {}); desktop?.finishClose(); });
      if (!ok) desktop?.cancelClose();
    })();
  };

  async function leaveReview() { return await (reviewGuard.current?.flush() ?? true); }
  async function newProject() { if (await leaveReview()) {setFolder(''); setProjectName(''); showDialog('create');} }
  async function openPicker() { if (await leaveReview()) {setFolder(''); showDialog('open');} }
  async function switchView(next: View) {
    const reviewEpisode = reviewGuard.current?.episode();
    if (next === view || !await leaveReview()) return;
    if (next !== 'generate' && !await run(saveDraft)) return;
    if (reviewEpisode && (next === 'screening' || next === 'review')) setEpisode(reviewEpisode);
    setRepairTarget(undefined);
    setView(next);
  }
  function repairExport(problem: ExportProblem) {
    if (problem.code === 'generation' && problem.episode) {
      setEpisode(problem.episode); setView('generate');
    } else if (['conflict','task'].includes(problem.code)) {
      void openTools(problem.code === 'conflict' ? 'conflicts' : 'tasks');
    } else {
      setRepairTarget(problem); setView('review');
    }
  }
  async function chooseProject(create: boolean) {
    if (!desktop) throw Error('请用桌面入口打开工作台。');
    const path = await desktop.pickPath('folder', folder);
    if (path) setFolder(path);
    if (path && create) setProjectName(name => name || filename(path));
  }
  async function openProject(path: string, name?: string, mode = 'generation') {
    await saveDraft();
    await request(name === undefined ? 'open' : 'create', {folder: path, name, mode});
    await refresh(); completion.current={shown:false};setBatch(undefined);setEpisode(''); setScriptPath(''); setModal(null); setRepairTarget(undefined); setView('generate');
  }
  async function openTools(tool: Tool, target = reviewGuard.current?.episode() ?? ep, cueId?: string) {
    if (!await leaveReview()) return;
    if (!await run(saveDraft)) return;
    setActiveTool({tool,episode:target,cueId});
    showDialog('tools');
  }
  function locateToolCue(id: string) {
    const cue = current.current.project?.cues.find(item=>item.id === id && !(item.current ?? item.draft ?? item.accepted).deleted);
    if (!cue) {setModalError('这条字幕已删除或已合并，可从当前列表继续核对。');return;}
    setRepairTarget({code:'review',message:'定位审查字幕',cue_id:cue.id,episode:cue.episode});
    setView('review');
    setModal(null);
  }
  async function selectEpisode(id: string) {
    if (draftRef.current) await saveDraft();
    setEpisode(id);
  }
  async function selectDroppedScript(files: File[]) {
    if (!desktop || !files.length) return;
    if (files.length !== 1) throw Error('请一次拖入一份剧本。');
    const path = desktop.filePath(files[0]);
    const [file] = path ? await desktop.describePaths([path]) : [];
    if (!file || file.directory || !/\.(docx|txt|md|pdf)$/i.test(file.name)) {
      throw Error('请拖入 DOCX、TXT、Markdown 或文字 PDF 剧本。');
    }
    setScriptPath(file.path);
  }
  async function copyPrompt() {
    if (!source?.length) return;
    try {
      const prompt = extractionPrompt(ep, lang, source);
      if (desktop) await desktop.copyText(prompt);
      else await navigator.clipboard.writeText(prompt);
      setCopyFeedback({key: copyKey, failed: false});
    } catch {
      setCopyFeedback({key: copyKey, failed: true});
    }
  }
  async function addPaths(paths: string[], manual = false) {
    if (!paths.length || !desktop) return;
    const project = current.current.project;
    if (!project) throw Error('请先新建或打开生成项目。');
    const unique = [...new Set(paths)];
    const items = [];
    for (let start = 0; start < unique.length; start += 20) items.push(...await desktop.describePaths(unique.slice(start, start + 20)));
    if (items.some(item => item.directory || !/\.(mp4|mkv|mov|avi|webm|wav|mp3|m4a|flac|aac)$/i.test(item.name))) {
      throw Error('请选择视频或音频文件。文件夹和其他文件类型无法入队。');
    }
    await saveDraft();
    const rows = items.map(item => ({path: item.path, episode: episodeFromFilename(item.name)}));
    const uncertain: Binding[] = [];
    let first = '';
    let added = 0;
    for (const row of rows) {
      const id = row.episode;
      let reason = !id ? '文件名无法判断集数' : project.episodes[id] || project.excluded_episodes?.[id] ? '该集已经存在' :
        rows.filter(other => other.episode === id).length > 1 ? '有多个文件指向同一集' :
        project.generation?.reference_id && !project.generation.episode_source?.[id] ? '导入的剧本没有该集，请确认集数' :
        manual ? '手动指定集数' : '';
      if (!reason) {
        try { await mutate('generation-video', {episode: id, media: row.path, language: lang}); first ||= id; added++; }
        catch (failure) { reason = (failure as Error).message; }
      }
      if (reason) uncertain.push({...row, episode: id && !project.episodes[id] && !project.excluded_episodes?.[id] ? id : '', reason});
    }
    if (first) setEpisode(first);
    if (added) setNotice('已加入 ' + added + ' 集。');
    if (uncertain.length) { setBindings(uncertain); setBindingLanguage(lang); showDialog('bindings'); }
  }
  async function commitBindings() {
    const chosen = bindings.filter(row => row.episode.trim());
    const ids = chosen.map(row => episodeId(row.episode.trim()));
    const project = current.current.project;
    if (ids.some(id => !id || project?.episodes[id] || project?.excluded_episodes?.[id]) || new Set(ids).size !== ids.length) {
      throw Error('请填写未入队且不重复的集数，如 38、38A 或 38B。留空可跳过。');
    }
    let added = 0;
    const failures: Binding[] = [];
    for (const [index, row] of chosen.entries()) {
      try {
        await mutate('generation-video', {episode: ids[index], media: row.path, language: bindingLanguage});
        if (!added) setEpisode(ids[index]);
        added++;
      } catch (failure) { failures.push({...row, reason:(failure as Error).message}); }
    }
    setBindings(failures);
    if (!failures.length) setModal(null);
    setNotice('已加入 ' + added + ' 集。');
  }
  async function start(rematching = false) {
    await saveDraft();
    if (!media?.media) throw Error('请先为这集添加视频。');
    const chosenModel = model || state.models[0] || '';
    setModal(null);
    try { await mutate('process', {episodes:[ep], model:chosenModel, rematch:rematching}); }
    catch (failure) {
      if (rematching) throw Error('重新匹配未能启动，原字幕已完整保留。' + (failure as Error).message);
      throw failure;
    }
  }
  function openFlow(ids?:string[]) {
    void run(async()=>{await saveDraft();setRetry(ids);showDialog('flow');});
  }
  async function launch(episodes:string[], failures:Record<string,string>) {
    const latest = current.current.project;
    if (!p || latest?.project_id !== p.project_id) throw Error('项目已切换，请重新选择。');
    const result = await mutate<{episodes:string[];missing:string[]}>('process',
      {episodes,model:model || state.models[0] || '',skip_missing:true,require_lines:true});
    completion.current={shown:false};setBatch({...result,failures,project:p.project_id});
    setModal(null);
    if(result.episodes.length) setEpisode(result.episodes[0]);
  }
  const retryIds = batchRun?.failures ? [...Object.keys(batchRun.failures ?? {}),...batchRun.missing,
    ...batchRun.episodes.filter(id=>p?.jobs[id]?.status!=='done')].filter(id=>!generated(id)) : [];
  async function startBatch() {
    await saveDraft();
    if (!batchEpisodes.length) throw Error('没有可以批量处理的集数。');
    if (!p) return;
    const result = await mutate<{episodes:string[]; missing:string[]}>('process',
      {episodes:batchEpisodes, model:model || state.models[0] || '', skip_missing:true});
    completion.current={shown:false};setBatch({...result,project:p.project_id});
    setModal(null);
    if (result.episodes[0]) setEpisode(result.episodes[0]);
    setNotice(result.episodes.length ? '已加入 ' + result.episodes.length + ' 集，按队列顺序生成。' : '所选视频均缺失，请重新定位视频。');
  }

  const scopeKey = 'subtitle-export-scope:' + (p?.project_id ?? '');
  const reviewing = view === 'review' || view === 'screening';
  return <div className={'studio' + (reviewing && p ? ' studio-review' : '')}>
    <header className="topbar">
      <div className="identity"><img src="/studio.svg" width="32" height="32" alt=""/><strong>字幕工作室</strong><small className="studio-version">v{version}</small><span className="project-name" title={p?.root}>{p?.name ?? '未打开项目'}</span></div>
      <nav aria-label="工作台">
        <button className={view === 'generate' ? 'nav-active' : undefined} aria-current={view === 'generate' ? 'page' : undefined} disabled={busy} onClick={() => void switchView('generate')}><Film size={16}/>{p && !generation ? '素材与初查' : '生成'}</button>
        <button className={view === 'review' ? 'nav-active' : undefined} aria-current={view === 'review' ? 'page' : undefined} disabled={!p || busy} onClick={() => void switchView('review')}><AudioLines size={16}/>听改</button>
        <button className={view === 'screening' ? 'nav-active' : undefined} aria-current={view === 'screening' ? 'page' : undefined} disabled={!p || busy} onClick={() => void switchView('screening')}><Clapperboard size={16}/>审片</button>
        <button className={view === 'export' ? 'nav-active' : undefined} aria-current={view === 'export' ? 'page' : undefined} disabled={!p || busy} onClick={() => void switchView('export')}><ArrowDownToLine size={16}/>导出</button>
      </nav>
      <div className="top-actions"><span className="save-label" role="status">{reviewing ? {saved:'已保存至项目',pending:'草稿待保存',saving:'正在保存草稿',failed:'草稿保存失败'}[reviewSaveStatus] : draft ? (busy || saving ? '正在保存文稿' : '文稿待保存') : p ? '已保存至项目' : connected ? '本机服务已连接' : '正在连接'}</span>
        <button className="icon" title="打开项目" aria-label="打开项目" disabled={locked} onClick={() => void openPicker()}><FolderOpen size={17}/></button>
        <button className="icon" title="设置" aria-label="设置" onClick={() => showDialog('settings')}><Settings2 size={17}/></button>
        {desktop && appUpdate?.state !== 'unavailable' && <button className={appUpdate?.state === 'available' || appUpdate?.state === 'ready' ? 'active' : 'icon'}
          title="软件更新" aria-label="软件更新" onClick={() => showDialog('update')}><ArrowDownToLine size={17}/>
          {(appUpdate?.state === 'available' || appUpdate?.state === 'ready') && '有更新'}</button>}
      </div>
    </header>
    {reviewing && p ? <ReviewPage key={p.project_id+':'+view+':'+(repairTarget?.cue_id ?? repairTarget?.issue_id ?? '')}
      round={batchRun?.episodes} completion={completion.current} openScreening={()=>void switchView('screening')}
      incomplete={state.processing || Boolean(batchRun && (skipped || batchDone!==batchJobs.length))}
      screening={view === 'screening'} project={p} initialEpisode={ep} repairTarget={repairTarget}
      guard={reviewGuard} write={reviewWrite} onSaveStatus={setReviewSaveStatus}
      disabled={locked} modalOpen={Boolean(modal)} openTool={(tool,target,cueId) => void openTools(tool,target,cueId)}
      openExport={() => void switchView('export')} repair={repairExport}/> :
    view === 'export' && p ? <ExportPage key={p.project_id} project={p} scope={exportScopes[scopeKey] ?? sessionStorage.getItem(scopeKey) ?? ''}
      setScope={value => { sessionStorage.setItem(scopeKey,value); setExportScopes(scopes => ({...scopes,[scopeKey]:value})); }}
      disabled={locked} processing={state.processing} run={run} repair={repairExport}
      settingsVersion={settingsVersion} openTool={tool => void openTools(tool)} finish={()=>showDialog('finish')}
      relink={async (episode,path) => { await mutate('relink',{episode,path}); }}/> :
    !generation || !p ? <main className="welcome">
      <h1>{p ? p.name : '选择字幕项目'}</h1>
      <p>{p ? '导入已有字幕和视频，初查后进入听改。' : '新建项目，或打开已有项目继续处理。'}</p>
      <div className="actions"><button className="primary" disabled={!connected || locked} onClick={newProject}><Plus size={16}/>新建生成项目</button>
        <button disabled={!connected || locked} onClick={() => { setFolder(''); showDialog('open'); }}><FolderOpen size={16}/>打开项目</button>
        {!p && <button disabled={!connected || locked} onClick={() => {setFolder('');setProjectName('');showDialog('review-create');}}>新建已有字幕审查项目</button>}
        {p && <button onClick={() => void switchView('review')}>进入听改<ArrowRight size={16}/></button>}</div>
      {p && <ReviewMaterials key={p.project_id} project={p} locked={locked} models={state.models} model={model}
        processing={state.processing} mutate={mutate} run={run}/>}
      {state.recent.length > 0 && <section className="recent"><h2>最近项目</h2>{state.recent.map(item => <button key={item.path} disabled={locked} onClick={() => void run(() => openProject(item.path))}><strong>{item.name}</strong><span>{item.path}</span></button>)}</section>}
      {error && <p className="error" role="alert">{error}</p>}
    </main> : <main className="generation">
      <aside className={'queue' + (dragging ? ' dragging' : '')} onDragOver={event => { event.preventDefault(); if (!locked && event.dataTransfer.types.includes('Files')) setDragging(true); }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
        onDrop={event => {
          event.preventDefault(); setDragging(false);
          if (locked || !desktop) return;
          const paths = Array.from(event.dataTransfer.files, file => desktop.filePath(file));
          void run(() => addPaths(paths));
        }}>
        <div className="section-heading"><h2>集数</h2><span>{videoOrder.length} 集已加入</span></div>
        <button className="add-video" disabled={locked || !connected} onClick={() => void run(async () => { if (desktop) await addPaths(await desktop.pickVideos()); })}>
          <Plus size={17}/><span>添加视频<small>支持多选或拖入此处</small></span></button>
        <button className="batch-generate primary" disabled={locked || !connected || !pendingVideos.length}
          onClick={()=>openFlow()}>一键全流程生成</button>
        <button className="batch-generate" disabled={locked || !connected || !order.some(id => p.generation?.episode_source?.[id]?.length)}
          onClick={() => void run(async () => { await saveDraft(); showDialog('batch-ai'); })}><Clipboard size={16}/>批量 AI 文稿</button>
        <button className="batch-generate" disabled={locked || !connected || !pendingVideos.length} onClick={() => void run(async () => {
          await saveDraft();
          setIncludeAudioBatch(false);
          showDialog('batch');
        })}><ArrowRight size={16}/>批量文稿匹配</button>
        <details className="queue-tools"><summary>生成设置与队列管理</summary>
          <button disabled={locked || !desktop} onClick={()=>void run(async()=>{if(desktop)await addPaths(await desktop.pickVideos(),true);})}>手动指定视频集数</button>
          <button disabled={locked} onClick={() => void run(async()=>{await saveDraft();showDialog('match-settings');})}>匹配与断句设置</button>
          <button disabled={locked} onClick={() => void openTools('maintenance')}>项目维护</button>
          {Object.keys(p.excluded_episodes ?? {}).sort(compareEpisodes).map(id =>
            <button key={id} disabled={locked} onClick={() => void run(async () => {
              await mutate('episode-manage',{episode:id,action:'restore'});setEpisode(id);
            })}>恢复已移出的第 {id} 集</button>)}
        </details>
        {batchRun && <div className="batch-progress" role="status" aria-label="批量生成总进度">
          {batchJobs.length > 0 && <>
            {batchRun.failures && <span>全流程 · 选中 {batchJobs.length+skipped} 集 · 文稿失败或缺素材 {skipped} 集</span>}
            <span>批量进度 · 已完成 {batchDone} / {batchJobs.length} 集{batchFailed ? ' · '+batchFailed+' 集失败' : ''}
              {!state.processing && batchDone+batchFailed < batchJobs.length ? ' · 已暂停' : ''}</span>
            <progress aria-label="批量生成百分比" max={batchJobs.length*100} value={batchProgress}/>
            {batchRun.failures && batchDone>0 && <details><summary>已质检 {batchDone} 集</summary>
              {batchRun.episodes.filter(id=>p.jobs[id]?.status==='done').map(id=><p key={id}>
                {id} · 阻断 {p.quality?.[id]?.block ?? 0} · 建议 {p.quality?.[id]?.review ?? 0} · 低风险 {p.quality?.[id]?.low ?? 0}
              </p>)}
            </details>}
            {state.processing && <button disabled={busy} onClick={() => void run(async () => {await request('pause', {}); await refresh();})}>暂停批量任务</button>}
          </>}
          {Object.entries(batchRun.failures ?? {}).map(([id,why])=><p className="error" key={id}>{id} 文稿失败 · {why}</p>)}
          {!state.processing && retryIds.length>0 && <button disabled={locked} onClick={()=>openFlow(retryIds)}>继续 / 重试未完成集</button>}
          {batchRun.missing.length > 0 && <p>已跳过缺失视频的集数 · {batchRun.missing.join('、')}。重新定位素材后可再次生成。</p>}
        </div>}
        {p.quality?.[ep] && generated(ep) && <button disabled={busy} className="batch-generate" onClick={()=>void switchView('review')}>
          质检 · 阻断 {p.quality[ep].block} · 建议 {p.quality[ep].review ?? 0} · 低风险 {p.quality[ep].low ?? 0}</button>}
        {videoOrder.length > 0 && <label className="queue-picker">当前集数<select value={media?.media ? ep : ''} onChange={event => { const value = event.target.value; void run(() => selectEpisode(value)); }} disabled={busy}>
          {!media?.media && <option value="" disabled>选择已添加的视频</option>}{videoOrder.map(id => <option key={id} value={id}>第 {id} 集</option>)}</select></label>}
        <div className="queue-rows">{videoOrder.map(id => <button key={id} aria-pressed={id === ep} className={id === ep ? 'selected' : ''} disabled={busy} onClick={() => void run(() => selectEpisode(id))}>
          <strong>第 {id} 集</strong><span>{p.jobs[id]?.message || (generated(id) ? '已生成字幕' : '等待生成')}</span></button>)}</div>
      </aside>
      <section className="generation-main">
        <div className="section-heading generation-heading"><div><h1>{ep ? '第 ' + ep + ' 集' : '字幕生成'}</h1><p>{media?.video_version ?? '添加视频或导入剧本以开始'}</p></div>
          <div className="actions generation-heading-actions">
            {order.length > 1 && order.length > videoOrder.length && <label>文稿集数<select value={ep} disabled={busy} onChange={event => {
              const next = event.target.value; void run(() => selectEpisode(next));
            }}>{order.map(id => <option key={id} value={id}>第 {id} 集</option>)}</select></label>}
            <label>原声语言<select value={lang} disabled={Boolean(media) || locked} onChange={event => { const value = event.target.value as Language; void run(async () => {await saveDraft(); setLanguage(value);}); }}><option value="en">英文</option><option value="zh">中文</option></select></label>
            <button type="button" className="ghost" aria-haspopup="dialog" disabled={locked || !media} onClick={() => void run(async () => {
              await saveDraft(); setVersions([]); setChosenVersion('');setEpisodeReason('');showDialog('episode');
            })}>本集管理<ChevronDown size={14}/></button>
          </div></div>
        <section className={'script-source' + (scriptDragging ? ' dragging' : '')} aria-label="项目剧本"
          onDragOver={event => {
            if (!event.dataTransfer.types.includes('Files')) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = canChooseScript ? 'copy' : 'none';
            if (canChooseScript) setScriptDragging(true);
          }}
          onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setScriptDragging(false); }}
          onDrop={event => {
            event.preventDefault(); setScriptDragging(false);
            if (!canChooseScript) return;
            const files = Array.from(event.dataTransfer.files);
            void run(() => selectDroppedScript(files));
          }}>
          <FileText size={19}/><div><h2>项目剧本</h2><p title={scriptPath}>{scriptPath || (script ? (script.name || script.original_name || filename(script.path || '已导入剧本')) + ' · ' + Object.keys(p.generation?.episode_source ?? {}).length + ' 集' : '可拖入 DOCX / TXT / Markdown / 文字 PDF')}</p></div>
          <button disabled={!canChooseScript} onClick={() => void run(async () => { const path = await desktop?.pickPath('reference', scriptPath); if (path) setScriptPath(path); })}>选择剧本</button>
          <button disabled={!canChooseScript || !scriptPath} onClick={() => void run(async () => {
            try {
              const result = await mutate<{episodes: string[];lines:number}>('generation-script', {path:scriptPath});
              setNotice('已提取 ' + result.episodes.length + ' 集 · ' + result.lines + ' 段台词。');
            } finally { setScriptPath(''); }
          })}>导入并按集提取</button>
        </section>
        <section className="manuscript"><div className="section-heading"><div><h2>本集文稿</h2>
          <p>{draft || p.generation?.edited_lines?.includes(ep + ':' + lang) ? '来源 · 手动编辑 / 粘贴' : source?.length ? '来源 · 项目剧本按集提取' : '粘贴台词后按文稿匹配，留空则按音频识别。'}</p></div><span>{manuscript.split(/\r?\n/).filter(line => line.trim()).length} 行</span></div>
          {repeatedPassage && <p className="review-reason" role="status">发现重复段落，匹配时会跳过重复副本。可在本集文稿中核对。</p>}
          <textarea value={manuscript} aria-label="本集文稿" spellCheck={false} disabled={!canEdit} placeholder="每行填写一条字幕"
            onChange={event => setLocalDraft({project:p.project_id,episode:ep,language:lang,text:event.target.value})}
            onPaste={event => {
              const pasted = stripFence(event.clipboardData.getData('text/plain'));
              if (pasted === undefined) return;
              event.preventDefault();
              const input = event.currentTarget; const cursor = input.selectionStart + pasted.length;
              setLocalDraft({project:p.project_id,episode:ep,language:lang,text:input.value.slice(0,input.selectionStart) + pasted + input.value.slice(input.selectionEnd)});
              requestAnimationFrame(() => input.setSelectionRange(cursor,cursor));
            }}/>
          {hasWholeEpisodeScript ? <p>剧本只标了第 {parentEpisode} 集。请在第 {ep} 集粘贴这一段的台词，或将剧本分段标为第 {ep} 集后再导入。</p> : null}
          <div className="section-heading"><div className="actions"><button disabled={!source?.length} onClick={() => void copyPrompt()}><Clipboard size={16}/>复制本集剧本和提示词</button>
            <button disabled={!canEdit || (!source?.length && !hasText)} onClick={() => showDialog('manuscript-ai')}>AI 文稿工具</button></div>
          <span className={feedback?.failed ? 'error' : undefined} role="status">{feedback ? (feedback.failed ? '复制失败，请重试' : '已复制本集剧本和提示词。') : alreadyGenerated ? '本集已有字幕，文稿已锁定' : '文稿自动保存'}</span></div>
        </section>
        {job && <section className="job" aria-label="生成进度" aria-live="polite"><div className="section-heading"><strong>{job.message || media?.local_status || '生成中'}</strong><span>{job.device ? '识别设备 ' + job.device.toUpperCase() + ' · ' : ''}{job.progress ?? 0}%</span></div>
          <progress max={100} value={job.progress ?? 0}/>{job.error && <>
            <p className="error">{job.error.title}。{job.error.action}</p>
            {job.error.detail && <details className="job-error-details"><summary>错误详情</summary>
              <button type="button" onClick={async () => {
                try {
                  if (desktop) await desktop.copyText(job.error!.detail);
                  else await navigator.clipboard.writeText(job.error!.detail);
                  setNotice('已复制错误详情。');
                } catch { setError('复制失败，可展开并手动复制错误详情。'); }
              }}>复制错误详情</button>
              <pre>{job.error.detail}</pre>
            </details>}
          </>}</section>}
        {error ? <p className="error notification" role="alert"><CircleAlert size={16}/>{error}</p> : notice ? <p className="notification" role="status"><Check size={16}/>{notice}</p> : null}
        <footer className="work-footer" aria-live="polite">
          <span>{state.processing ? (job?.status === 'running' ? '本集正在生成' : '生成队列运行中') : !media?.media ? '缺少视频，请为本集添加视频。' : alreadyGenerated ? p.versioned_episodes?.includes(ep) ? '已有归档版本' : '本集字幕已就绪' : hasText ? '本集视频和文稿已就绪' : '文稿为空，将直接识别音频'}</span>
          <div className="actions">
            {state.processing && <button disabled={busy} onClick={() => void run(async () => {await request('pause', {}); await refresh();})}>暂停任务</button>}
            {alreadyGenerated ? <><button className="ghost" disabled={locked} onClick={() => showDialog('rematch')}><RotateCcw size={15}/>重新匹配</button>
              <button className="primary" disabled={busy} onClick={() => void switchView('review')}>进入本集听改<ArrowRight size={16}/></button></> :
              <button className="primary" disabled={locked || !media?.media || !connected} onClick={() => void run(() => start())}>{hasText ? '开始文稿匹配' : '开始音频识别'}<ArrowRight size={16}/></button>}
          </div>
        </footer>
      </section>
    </main>}
    <footer className="statusbar"><span>语音在本机处理</span><button disabled={locked || !connected} onClick={newProject}>新建生成项目</button></footer>
    <Dialog.Root open={Boolean(modal)} onOpenChange={open => { if (!open && !busy) setModal(null); }}>
      <Dialog.Portal><Dialog.Overlay className="overlay"/><Dialog.Content className={'dialog'+(modal === 'settings' || modal === 'flow' || modal === 'batch-ai' || modal === 'tools' ? ' dialog-wide' : '')}>
        <Dialog.Title asChild><h2>{{create:'新建生成项目','review-create':'新建已有字幕审查项目',open:'打开项目',settings:'工作台设置',rematch:'重新匹配第 ' + ep + ' 集',
          flow:'一键全流程生成',bindings:'确认视频集数',batch:'批量文稿匹配','batch-ai':'批量 AI 文稿',episode:'第 '+ep+' 集管理','manuscript-ai':'AI 文稿工具','match-settings':'匹配与断句设置',update:'软件更新',
          tools:activeTool ? toolTitles[activeTool.tool] : '听改工具',finish:'完成并关闭项目'}[modal!]}</h2></Dialog.Title>
        <Dialog.Close asChild><button disabled={busy} className="icon dialog-close" aria-label="关闭"><X size={18}/></button></Dialog.Close>
        <Dialog.Description className="dialog-description">{modal === 'rematch' ? '将使用已保存的本集文稿重新生成。生成成功后才归档当前字幕、草稿和审查记录。' :
          modal === 'bindings' ? '支持 38、38A、38B 等集数，留空即可跳过。' : modal === 'settings' ? '管理导出、AI 接口和工作台偏好。' :
          modal === 'update' ? '检查和下载更新需要联网。识别模型、CUDA 组件及项目继续使用本机文件。' :
          modal === 'flow' ? '选集 → 整理文稿 → 批量匹配 → 自动质检。已生成的集数不会覆盖。' :
          modal === 'batch-ai' ? '默认选择已添加视频且未手改的集数。可直接调用已保存的 AI 接口，也可复制给外部 AI 后整批粘贴。' :
          modal === 'batch' ? '按集数顺序处理，每集使用各自的文稿。已生成的集数会跳过。' :
          modal === 'episode' ? '管理本集素材、归档版本与队列。' :
          modal === 'match-settings' ? '应用于后续生成。' :
          modal === 'manuscript-ai' ? '所选文稿会发往设置中已保存的 AI 接口。也可继续复制提示词到外部 AI。' :
          modal === 'finish' ? '所有集数通过检查并导出当前修订的交付版后，即可标记完成。项目随时可以重新打开。' :
          modal === 'tools' ? (p?.name ?? '当前项目') : '选择项目所在的文件夹。'}</Dialog.Description>
        {(modal === 'create' || modal === 'review-create' || modal === 'open') && <>
          {modal !== 'open' && <label>项目名称<input value={projectName} onChange={event => setProjectName(event.target.value)}/></label>}
          <div className="folder"><span title={folder}>{folder || '尚未选择文件夹'}</span><button disabled={busy} onClick={() => void run(() => chooseProject(modal !== 'open'))}>选择文件夹</button></div>
          <button className="primary" disabled={busy || !folder || (modal !== 'open' && !projectName.trim())} onClick={() => void run(() =>
            openProject(folder, modal === 'open' ? undefined : projectName.trim(), modal === 'review-create' ? 'review' : 'generation'))}>{modal === 'open' ? '打开' : '创建'}</button>
          {modal === 'open' && state.recent.map(item => <button key={item.path} disabled={busy} onClick={() => void run(() => openProject(item.path))}>{item.name}</button>)}
        </>}
        {modal === 'settings' && <SettingsPanel {...{state,theme,locked,busy,run}} modelPath={model}
          onSave={(config,value)=>{if(config.workbench_theme) setTheme(config.workbench_theme);
            changeModel(value);setSettingsVersion(version=>version+1);setModal(null);}}/>}
        {modal === 'update' && <>
          <p>当前版本 v{version}</p>
          <p role="status">{updateBusy === 'check' ? '正在检查更新…' :
            updateBusy === 'download' ? '正在下载并校验更新…' :
            appUpdate?.state === 'available' ? '发现 v'+appUpdate.version+' · '+Math.ceil(appUpdate.bytes / 1024)+' KiB' :
            appUpdate?.state === 'ready' ? 'v'+appUpdate.version+' 已下载。重启前会先保存项目。' :
            appUpdate?.state === 'manual' ? 'v'+appUpdate.version+' 需要手动升级，请从发布页下载对应版本。' :
            appUpdate?.state === 'current' ? '已是当前发布版本。' :
            appUpdate?.state === 'no-feed' ? '发布页暂未提供应用内更新。' : '可手动检查最新版本。'}</p>
          {updateMessage && <p className={updateMessage.error ? 'error' : undefined} role={updateMessage.error ? 'alert' : 'status'}>{updateMessage.error || updateMessage.message}</p>}
          {appUpdate?.state === 'ready' && locked && <small>请等当前生成任务或文件操作完成后再重启。</small>}
          <div className="actions">
            {appUpdate?.state === 'ready' ?
              <button className="primary" disabled={locked || !!updateBusy} onClick={()=>void updateAction('install')}>保存并重启更新</button> :
              <button disabled={!!updateBusy} onClick={()=>void updateAction('check')}>检查更新</button>}
            {appUpdate?.state === 'available' &&
              <button className="primary" disabled={!!updateBusy} onClick={()=>void updateAction('download')}>下载更新</button>}
          </div>
        </>}
        {modal === 'finish' && <button className="primary" disabled={locked} onClick={()=>void run(async()=>{
          await request('close',{finished:true});await refresh();setRepairTarget(undefined);setEpisode('');setView('generate');setModal(null);
        })}>确认完成并关闭</button>}
        {modal === 'tools' && p && activeTool && <ToolsPanel key={activeTool.tool} tool={activeTool.tool} episode={activeTool.episode} cueId={activeTool.cueId}
          project={p} disabled={locked} busy={busy} run={run} mutate={mutate} onLocate={locateToolCue}
          onChangeTool={tool=>{if(tool === 'settings') showDialog('settings'); else setActiveTool({...activeTool,tool});}}/>}
        {modal === 'rematch' && <div className="actions"><Dialog.Close asChild><button disabled={busy}>取消</button></Dialog.Close>
          <button className="primary" disabled={locked} onClick={() => void run(() => start(true))}>归档并重新匹配</button></div>}
        {modal === 'flow' && p && <BatchManuscript key={p.project_id} project={p} {...{order,language,generated,locked,run,mutate,launch,retry}}/>}
        {modal === 'batch-ai' && p && <BatchManuscript key={p.project_id} project={p} {...{order,language,generated,locked,run,mutate}}/>}
        {modal === 'manuscript-ai' && <div className="actions">
          <button disabled={locked || !source?.length} onClick={() => void run(async () => {
            await saveDraft();
            const result = await mutate<{lines:number; fallback?:boolean}>('generation-ai-extract',{episode:ep,language:lang});
            setNotice('已提取 '+result.lines+' 行'+(result.fallback ? '，部分采用本地断句。' : '，可检查文稿后开始匹配。'));
            setModal(null);
          })}>AI 提取并断句</button>
          <button disabled={locked || !hasText} onClick={() => void run(async () => {
            await saveDraft();
            const {lines} = await mutate<{lines:string[]}>('generation-ai-wrap',{episode:ep,language:lang,text:manuscript});
            await mutate('generation-confirm',{episode:ep,language:lang,lines});
            setNotice('已整理 '+lines.length+' 行文稿。');setModal(null);
          })}>AI 文稿断句</button>
        </div>}
        {modal === 'episode' && <div className="tool-panel">
          <div className="actions tool-actions">
            <button disabled={locked || !desktop} onClick={() => void run(async () => {
              const path = await desktop?.pickPath('media',media?.media);
              if (path) {await mutate('relink',{episode:ep,path});setModal(null);}
            })}>重新定位视频</button>
            <button disabled={locked || !p?.versioned_episodes?.includes(ep)} onClick={() => void run(async () => {
              const result = await mutate<{versions:GenerationVersion[]}>('generation-episode-versions',{episode:ep});
              setVersions(result.versions);setChosenVersion(result.versions[0]?.id ?? '');
            })}>查看归档版本</button>
          </div>
          {versions.length > 0 && <>
            <label>选择版本<select value={chosenVersion} onChange={event => setChosenVersion(event.target.value)}>{versions.map(item =>
              <option key={item.id} value={item.id}>{item.at} · {item.rows.length} 条</option>)}</select></label>
            <ul>{versions.find(item => item.id === chosenVersion)?.rows.slice(0,8).map((row,index) => <li key={index}>{row.text}</li>)}</ul>
            <button disabled={locked || !chosenVersion} onClick={() => void run(async () => {
              await mutate('generation-restore-version',{episode:ep,version_id:chosenVersion});setModal(null);setNotice('已恢复所选的字幕版本。');
            })}>恢复所选归档版本</button>
          </>}
          {alreadyGenerated && <details><summary>清空字幕并解锁文稿</summary><p>现有字幕与听改记录会先归档。</p>
            <button disabled={locked} onClick={() => void run(async () => {
              await mutate('generation-reset-episode',{episode:ep});setNotice('现有字幕已归档，文稿已解锁。');setModal(null);
            })}>确认归档并清空本集字幕</button></details>}
          <details><summary>从队列移除本集</summary><label>移除原因<input value={episodeReason} onChange={event=>setEpisodeReason(event.target.value)}/></label>
            <button disabled={locked || !episodeReason.trim()} onClick={() => void run(async () => {
              await mutate('episode-manage',{episode:ep,action:'exclude',reason:episodeReason});setEpisode('');setModal(null);
            })}>确认移出本集</button></details>
        </div>}
        {modal === 'match-settings' && <form className="tool-panel" onSubmit={event=>{
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const settings = {...Object.fromEntries(form),quiet_onset:form.has('quiet_onset')};
          void run(async()=>{await mutate('generation-settings',{settings});setModal(null);});
        }}>
          <label>英文每行字符上限<input name="max_line_chars_en" type="number" required min={8} max={80}
            defaultValue={p?.generation?.settings?.max_line_chars_en ?? 42}/></label>
          <label>中文每行字数上限<input name="max_line_chars_zh" type="number" required min={8} max={40}
            defaultValue={p?.generation?.settings?.max_line_chars_zh ?? 18}/></label>
          <label>每条最长秒数<input name="max_cue_seconds" type="number" required min={1} max={12} step="any"
            defaultValue={p?.generation?.settings?.max_cue_seconds ?? 6}/></label>
          <label className="check-label"><input name="quiet_onset" type="checkbox"
            defaultChecked={p?.generation?.settings?.quiet_onset ?? true}/>轻声起音入点提前优化</label>
          <button className="primary" type="submit" disabled={locked}>保存匹配与断句设置</button>
        </form>}
        {modal === 'batch' && <>
          <section className="batch-summary">
            <strong>有文稿 · {withScript.length} 集</strong>
            <p>{withScript.length ? withScript.join('、') : '请先为待生成的集数填写文稿。'}</p>
            {!!unboundScripts.length && <p>缺少视频，将跳过 {unboundScripts.join('、')}。</p>}
            {!!withoutScript.length && <>
              <strong>无文稿 · {withoutScript.length} 集</strong>
              <p>{withoutScript.join('、')}</p>
              <label className="check-label"><input type="checkbox" checked={includeAudioBatch} disabled={locked}
                onChange={event=>setIncludeAudioBatch(event.target.checked)}/>同时对无文稿的集数做音频识别</label>
            </>}
          </section>
          <div className="actions"><Dialog.Close asChild><button disabled={busy}>取消</button></Dialog.Close>
            <button className="primary" disabled={locked || !batchEpisodes.length} onClick={() => void run(startBatch)}>
              开始批量生成 · {batchEpisodes.length} 集
            </button></div>
        </>}
        {modal === 'bindings' && <>
          <label>原声语言<select value={bindingLanguage} onChange={event => setBindingLanguage(event.target.value as Language)}><option value="en">英文</option><option value="zh">中文</option></select></label>
          <div className="bindings">{bindings.map(row => <label key={row.path}><strong>{filename(row.path)}</strong><small>{row.reason}</small>
            <input value={row.episode} placeholder="跳过" onChange={event => setBindings(items => items.map(item => item.path === row.path ? {...item, episode:event.target.value} : item))}/></label>)}</div>
          <button className="primary" disabled={busy} onClick={() => void run(commitBindings)}>加入所选集数</button>
        </>}
        {modalError && <p className="error" role="alert">{modalError}</p>}
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>
  </div>;
}
createRoot(document.getElementById('root')!).render(<Workbench/>);
