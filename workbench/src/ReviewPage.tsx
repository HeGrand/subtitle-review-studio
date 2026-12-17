import { bindings } from './Bindings';
import { useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement, Ref } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDownToLine, ArrowLeft, Check, CircleAlert, Headphones, Plus, Redo2, Scissors, Trash2, Undo2, Video } from 'lucide-react';
import { compareEpisodes, request } from './api';
import type { Cue, Issue, Project, TimingSuggestion } from './api';
import type { ExportProblem } from './ExportPage';
import { groupDeliveryProblems, problemInEpisode } from './delivery';
import { ToolsMenu } from './ToolsMenu';
import { ReviewContextMenu } from './ReviewContextMenu';
import type { Tool } from './ToolsMenu';
import { parseTime, ReviewWave, timecode } from './ReviewWave';
import type { Boundary, NeighborRange, Playback, Range } from './ReviewWave';

type Entry = Range & {kind: 'cue' | 'issue'; text: string; status: string; number?: number; unlocated?: boolean};
type Editor = {id: string; kind: 'cue' | 'issue'; text: string; start: string; end: string; note: string};
type VersionedEditor = Editor & {editVersion: number};
type Bookmark = {episode:string;ms:number;media:string;fps?:number|null};
type Filter = 'review' | 'low' | 'pending' | 'all' | 'issues' | 'approved' | 'deleted' | 'term' | 'incomplete' | 'candidate' | 'text_clear' | 'correction' | 'ai_corrected';
type ReturnPoint = {id: string; episode: string; filter: Filter; query: string; kind: string};
export type ReviewGuard = {flush: () => Promise<boolean>; unsaved: () => boolean; episode: () => string};
export type ReviewSaveStatus = 'saved' | 'pending' | 'saving' | 'failed';
type Mutation = {result: unknown; project: Project};
const minimumAvoidanceMs = 300;
const issueText = (item: Issue) => item.script_text || item.evidence_text || item.text || item.recognized || '';
const cueRow = (cue: Cue) => cue.current ?? cue.draft ?? cue.accepted;
const snapshotEditor = (cue: Cue): Editor => ({
  id:cue.id, kind:'cue', text:cueRow(cue).text, start:cue.draft_time_inputs?.start ?? timecode(cueRow(cue).start_ms),
  end:cue.draft_time_inputs?.end ?? timecode(cueRow(cue).end_ms), note:cue.human_note ?? cue.note ?? '',
});
const snapshotCandidate = (issue: Issue): Editor => ({
  id:issue.id, kind:'issue', note:'',
  ...(issue.candidate ?? {text:issueText(issue), start:timecode(issue.start_ms), end:timecode(issue.end_ms)}),
});
function unmatchedReason(issue: Issue) {
  if (issue.kind === '文稿外识别') return '这段音频有识别结果，但和本集文稿对不上。请先试听，确认是漏掉的对白还是其他声音。';
  if (issue.kind === '文稿待定位') {
    if (issue.message?.includes('词级时间未通过校验')) return '识别到了候选片段，但每个词的时间点不够可靠。采纳前请试听，确认有没有漏词或切错位置。';
    return '这句在文稿里，但识别结果无法可靠定位。当前时间仅供试听，采纳前请核对台词和边界。';
  }
  return issue.message || issue.triage?.reason || '这段声音还没有可靠对应到一条字幕，请试听并核对后决定是否加入。';
}
const orderEntries = (left: Entry, right: Entry) => left.start - right.start || (left.number ?? 0) - (right.number ?? 0) || left.id.localeCompare(right.id);

export function ReviewPage({round,completion,incomplete,openScreening,project, initialEpisode, repairTarget, guard, write, disabled, openTool, openExport, repair, modalOpen, onSaveStatus, screening = false}: {
  project: Project; initialEpisode: string; repairTarget?: ExportProblem; guard: Ref<ReviewGuard>;
  write: (route: string, body: object) => Promise<Mutation>;
  disabled: boolean; openTool: (tool: Tool, episode: string, cueId?: string) => void; openExport: () => void; modalOpen: boolean;
  repair: (problem: ExportProblem) => void;
  onSaveStatus: (status: ReviewSaveStatus) => void;
  screening?: boolean;
  round?:string[]; completion:{shown:boolean}; incomplete:boolean; openScreening:()=>void;
}) {
  const episodes = useMemo(() => Object.keys(project.episodes).sort(compareEpisodes), [project.episodes]);
  const targetId = repairTarget?.cue_id ?? repairTarget?.issue_id;
  const [episode, setEpisode] = useState(() => {
    const ep = repairTarget?.episode ?? initialEpisode;
    return episodes.includes(ep) ? ep : screening ? episodes[0] ?? '' : '';
  });
  const [bookmark,setBookmark] = useState<Bookmark>();
  const rates=useRef(new Map<string,number>());
  const pendingFrames=useRef<{ms:number;steps:number[]}|null>(null);
  function stepFrame(dir:number,fps:number) {
    const player=playback.current;
    if(!player)return;
    const step=1000/fps;
    const frame=player.time()/step;
    const index=dir<0 ? Math.ceil(frame-0.51/step)-1 : Math.floor(frame+0.51/step)+1;
    player.seekTo(index*step);
  }
  const progressFlight = useRef(Promise.resolve());
  const [filter, setFilter] = useState<Filter>(() => screening || repairTarget?.cue_id ? 'all' : repairTarget?.issue_id ? 'issues' : 'pending');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const [selection, setSelection] = useState<{id: string; preview?: number} | null>(() => targetId ? {id:targetId} : null);
  const [returnPoint, setReturnPoint] = useState<ReturnPoint | null>(null);
  const [videoOpen, setVideoOpen] = useState(false);
  const [videoHost, setVideoHost] = useState<HTMLDivElement | null>(null);
  const [playingCue, setPlayingCue] = useState<string>();
  const lastPlaying = useRef<string>(undefined);
  const previewSequence = useRef(0);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [boundaryPreview, setBoundaryPreview] = useState<{id:string; which:Boundary; ms:number} | null>(null);
  const [avoidPreview, setAvoidPreview] = useState<Range | null>(null);
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [choice, setChoice] = useState<string | null>(null);
  const [split, setSplit] = useState<{left:string; right:string; time:string} | null>(null);
  const [listening,setListening] = useState(false);
  const [across,setAcross] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(()=>setNotice(''),4200);
    return () => window.clearTimeout(timer);
  },[notice]);
  const [bulk, setBulk] = useState<string[] | null>(null);
  const [bulkDelete, setBulkDelete] = useState(false);
  const [noteOpen, setNoteOpen] = useState<string>();
  const [optimistic, setOptimistic] = useState<Set<string>>(()=>new Set());
  const bulkAnchor = useRef<string>(undefined);
  const draftField = useRef<HTMLTextAreaElement>(null);
  const focusDraft = useRef<string | null>(null);
  const dirty = useRef<VersionedEditor | null>(null);
  const editVersion = useRef(0);
  const saveFlight = useRef<Promise<boolean> | null>(null);
  const actionFlight = useRef<Promise<void> | null>(null);
  const historyFlight = useRef<Promise<void> | null>(null);
  const decisionFlight = useRef<Promise<void> | null>(null);
  const decisionEpoch = useRef(0);
  const lastMediaEpisode = useRef<string>(undefined);
  const inAction = useRef(false);
  const transition = useRef(0);
  const activeBoundary = useRef<Boundary>('start');
  const playback = useRef<Playback | null>(null);
  const composing = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const blockers = useMemo(()=>groupDeliveryProblems(project.delivery_checks ?? []),[project.delivery_checks]);
  const counts = useMemo(()=>new Map(episodes.map(ep=>[
    ep,[...blockers.values()].filter(group=>problemInEpisode(group[0],ep,episodes)).length,
  ])),[episodes,blockers]);
  const [prompt,setPrompt]=useState(false);
  const scope=round ?? episodes;
  const complete=!screening && !repairTarget && !incomplete && !disabled && !working && !saving &&
    !editor && !optimistic.size && !error && !modalOpen && !choice && !split && !bulkDelete &&
    Boolean(project.delivery_checks) && scope.length>0 &&
    scope.every(id=>counts.get(id)===0 && project.cues.some(c=>c.episode===id));
  useEffect(()=>{
    if(!complete){setPrompt(false);return;}
    if(completion.shown)return;
    const timer=window.setTimeout(()=>{
      if(decisionFlight.current || historyFlight.current || dirty.current || inAction.current)return;
      playback.current?.pause();setListening(false);setPrompt(true);completion.shown=true;
    },500);
    return ()=>window.clearTimeout(timer);
  },[complete,completion,project.revision]);
  const projectBlockers = [...blockers.values()].map(group=>group[0])
    .filter(problem=>!problem.cue_id && !problem.issue_id && problemInEpisode(problem,episode,episodes));
  const entries = useMemo(() => {
    const cues = project.cues.filter(cue => !cueRow(cue).deleted || filter === 'deleted' || blockers.has(cue.id) ||
      (cue.id === targetId && (cue.draft || repairTarget?.issue_id)));
    const issues = project.issues.filter(item => blockers.has(item.id));
    const items = new Map<string,Entry>();
    for (const cue of cues) {
      const row = cueRow(cue);
      items.set(cue.id,{kind:'cue',id:cue.id,episode:cue.episode,text:row.text,status:cue.category_label ?? cue.status,
        number:cue.source_number,start:row.start_ms,end:row.end_ms});
    }
    for (const item of issues) {
      const start = item.candidate ? parseTime(item.candidate.start) : null;
      const end = item.candidate ? parseTime(item.candidate.end) : null;
      const valid = start !== null && end !== null && end > start;
      items.set(item.id,{kind:'issue',id:item.id,episode:item.episode,text:issueText(item) || '未匹配片段',
        status:'待试听',unlocated:item.timing_estimated ?? item.message?.includes('此范围由相邻字幕定位'),
        start:valid ? start : item.start_ms,end:valid ? end : item.end_ms});
    }
    return items;
  }, [project.cues,project.issues,blockers,targetId,repairTarget?.issue_id,filter === 'deleted']);
  const cuesById = useMemo(() => new Map(project.cues.map(cue => [cue.id,cue])),[project.cues]);
  const issuesById = useMemo(() => new Map(project.issues.map(issue => [issue.id,issue])),[project.issues]);
  const kindsByEntry = useMemo(() => {
    const kinds = new Map<string,Set<string>>();
    for (const issue of project.issues) {
      if (!issue.kind || issue.resolved) continue;
      const id = issue.cue_id || issue.id;
      const group = kinds.get(id) ?? new Set<string>();
      group.add(issue.kind); kinds.set(id,group);
    }
    return kinds;
  },[project.issues]);
  const issueKinds = [...new Set([...kindsByEntry.values()].flatMap(item => [...item]))].sort();
  const visible = useMemo(() => [...entries.values()].filter(item => {
    if (optimistic.has(item.id) && (item.kind === 'issue' || filter === 'pending' || filter === 'review')) return false;
    if (returnPoint && item.id === selection?.id) return true;
    const cue = cuesById.get(item.id);
    if (kind && !kindsByEntry.get(item.id)?.has(kind)) return false;
    if ((episode && item.episode !== episode && !(item.kind === 'issue' && !episodes.includes(item.episode))) ||
        (query.trim() && ![item.text,cue?.human_note ?? cue?.note ?? '', '#' + (item.number ?? '')]
      .join(' ').toLowerCase().includes(query.trim().toLowerCase()))) return false;
    if (filter === 'review' || filter === 'low') return cue?.quality_level === filter;
    if (filter === 'issues') return item.kind === 'issue';
    if (filter === 'all') return item.kind === 'cue';
    if (filter === 'approved') return cue?.status === 'approved' && !cue.draft;
    if (filter === 'deleted') return Boolean(cue && cueRow(cue).deleted);
    if (filter !== 'pending') return cue?.category === filter;
    return blockers.has(item.id);
  }).sort((a,b)=>compareEpisodes(a.episode ?? '',b.episode ?? '')||orderEntries(a,b)),[entries,cuesById,episode,episodes,query,filter,kind,kindsByEntry,returnPoint,selection?.id,blockers,optimistic]);

  const selected = (selection ? entries.get(selection.id) : undefined) ??
    (selection && selection.id === targetId ? undefined : visible[0]);
  const cue = selected?.kind === 'cue' ? cuesById.get(selected.id) : undefined;
  useEffect(() => {
    if (selected && selected.id === focusDraft.current && !working) draftField.current?.focus({preventScroll:true});
  }, [selected?.id, working]);
  const issue = selected?.kind === 'issue' ? issuesById.get(selected.id) : undefined;
  const cueBlockers = cue ? blockers.get(cue.id) : undefined;
  const linkedId = cueBlockers?.find(problem=>problem.issue_id)?.issue_id;
  const linkedIssue = linkedId ? issuesById.get(linkedId) : undefined;
  const editing = selected && editor?.id === selected.id ? editor : cue ? snapshotEditor(cue) : issue ? snapshotCandidate(issue) : undefined;
  const dragging = boundaryPreview?.id === editing?.id ? boundaryPreview : null;
  const avoiding = avoidPreview?.id === editing?.id ? avoidPreview : null;
  const start = avoiding ? avoiding.start : dragging?.which === 'start' ? dragging.ms : editing ? parseTime(editing.start) : null;
  const end = avoiding ? avoiding.end : dragging?.which === 'end' ? dragging.ms : editing ? parseTime(editing.end) : null;
  const validRange = start !== null && end !== null && start < end;
  const range = selected && validRange ? {...selected,start,end} : selected;
  if (selected) lastMediaEpisode.current = selected.episode;
  const mediaEpisode = screening ? episode : selected?.episode || episode || lastMediaEpisode.current;
  const selectedMedia = mediaEpisode ? project.episodes[mediaEpisode] : undefined;
  const hasVideo = /\.(mp4|mkv|mov|avi|webm)$/i.test(selectedMedia?.media ?? '');
  const clips = useMemo(() => [...entries.values()].filter(item => item.episode === mediaEpisode &&
    (item.kind === 'issue' || !cueRow(cuesById.get(item.id)!).deleted)), [entries,mediaEpisode,cuesById]);
  const captions = useMemo(() => screening || (videoOpen && hasVideo)
    ? clips.filter(item=>item.kind === 'cue').sort(orderEntries)
    : [], [clips,videoOpen,hasVideo,screening]);
  const neighbors = useMemo(() => {
    if (!selected) return [];
    return project.cues.filter(other => other.episode === selected.episode && other.id !== selected.id)
      .flatMap(other => {
        const current = cueRow(other);
        const rowRange = (row: typeof current, saved: boolean): NeighborRange => ({
          id: other.id, episode: other.episode, start: row.start_ms, end: row.end_ms,
          label: other.source_number ? '#' + other.source_number : '新增字幕', saved, clickable:!current.deleted,
        });
        const ranges = current.deleted ? [] : [rowRange(current,false)];
        const base = other.accepted;
        if (!base.deleted && (current.deleted || base.start_ms !== current.start_ms || base.end_ms !== current.end_ms)) {
          ranges.push(rowRange(base,true));
        }
        return ranges;
      }).sort((a,b) => a.start-b.start);
  },[project.cues,selected]);
  const overlap = validRange ? neighbors.filter(item => item.start < end && item.end > start) : [];
  const adjacent = useMemo(() => {
    if (!selected) return {};
    const anchor = issue?.candidate ? parseTime(issue.candidate.start) ?? selected.start : selected.start;
    const ordered = [...entries.values()].filter(item => item.kind === 'cue' && item.episode === selected.episode && item.id !== selected.id)
      .sort(orderEntries);
    const next = ordered.findIndex(item => issue ? item.start > anchor : orderEntries(item,selected) > 0);
    return {previous:next < 0 ? ordered.at(-1) : ordered[next-1], next:ordered[next]};
  },[entries,selected,issue]);
  const previousEnd = adjacent.previous ? Math.max(...neighbors.filter(item => item.id === adjacent.previous?.id).map(item => item.end)) : undefined;
  const nextStart = adjacent.next ? Math.min(...neighbors.filter(item => item.id === adjacent.next?.id).map(item => item.start)) : undefined;
  const conflictGroups = new Map<string,NeighborRange[]>();
  for (const item of overlap) {
    const group = conflictGroups.get(item.id);
    if (group) group.push(item); else conflictGroups.set(item.id,[item]);
  }
  const clipEnd = selected && project.episodes[selected.episode]?.duration_ms;
  const timingError = Boolean(editing && (!validRange || (clipEnd && end! > clipEnd + 20)));
  function joinInfo(which: Boundary) {
    const isStart = which === 'start';
    const neighbor = isStart ? adjacent.previous : adjacent.next;
    const target = isStart ? previousEnd : nextStart;
    let reason = '';
    if (!neighbor || target === undefined) reason = isStart ? '本集没有上一条字幕' : '本集没有下一条字幕';
    else if (timingError || !validRange) reason = '请先修正本条时间';
    else if (cuesById.get(neighbor.id)?.draft_time_inputs) reason = '相邻字幕时间格式无效，请先修正';
    else if (target === (isStart ? start : end)) reason = '已经贴齐相邻字幕';
    else if ((isStart ? end - target : target - start) < minimumAvoidanceMs) reason = '接上后须保留至少 0.3 秒，且入点须早于出点';
    else if (!isStart && clipEnd && target > clipEnd) reason = '相邻入点超出片长';
    else {
      const before = isStart ? target : end;
      const after = isStart ? start : target;
      if (before < after && neighbors.some(row => row.start < after && row.end > before)) reason = '接上后会与其他字幕重叠';
    }
    return {neighbor,target,reason};
  }
  const containedBy = validRange ? overlap.find(other => other.start <= start && other.end >= end) : undefined;
  const interior = validRange && overlap.some(other => other.start > start && other.end < end);
  const trimmedStart = validRange ? overlap.reduce((value, other) => other.start <= start ? Math.max(value,other.end) : value,start) : 0;
  const trimmedEnd = validRange ? overlap.reduce((value, other) => other.end >= end ? Math.min(value,other.start) : value,end) : 0;
  const canAvoid = overlap.length > 0 && !containedBy && !interior && !timingError && trimmedEnd - trimmedStart >= minimumAvoidanceMs;
  const suggestions = (['start_ms','end_ms'] as const).flatMap(field => {
    if (!cue || !editing) return [];
    const current = parseTime(editing[field === 'start_ms' ? 'start' : 'end']);
    const match = [...(cue.time_adjustments ?? [])].reverse().find(item =>
      item.field === field && (item.applied ? item.to === current : item.from === current));
    return match ? [match] : [];
  });
  const blockingOverlap = overlap.length > 0;
  const deleting = Boolean(cue && cueRow(cue).deleted);
  const deleteAvailable = Boolean(cue && (!deleting || !cue.accepted.deleted));
  const canApprove = Boolean(cue && !disabled && !working && !deleting && editing?.text.trim() && !timingError && !blockingOverlap);
  const canSplit = Boolean(cue && !deleting && !working && !disabled && !timingError && editing?.text.trim());
  const canDelete = deleteAvailable && !saving && !working && !disabled;
  const virtual = useVirtualizer({count:visible.length,getScrollElement:()=>list.current,estimateSize:()=>58,
    getItemKey:index=>visible[index].id,overscan:8});
  const activeIndex = visible.findIndex(item => item.id === selected?.id);
  const selectable = visible.filter(item => item.kind === 'issue' || !cueRow(cuesById.get(item.id)!).deleted);
  const checked = selectable.filter(item => bulk?.includes(item.id));
  const bulkIds = checked.filter(item=>item.kind === 'cue').map(item=>item.id);
  const bulkIssues = checked.filter(item=>item.kind === 'issue');
  const followIndex = screening ? visible.findIndex(item=>item.id === playingCue) : -1;
  useEffect(() => {
    const index = followIndex >= 0 ? followIndex : activeIndex;
    if (index >= 0) virtual.scrollToIndex(index,{align:'auto',behavior:followIndex >= 0 ? 'smooth' : 'auto'});
  },[activeIndex,followIndex,virtual]);
  useEffect(()=>{if (screening && bookmark) list.current?.focus({preventScroll:true});},[screening,bookmark?.episode]);
  useEffect(()=>{
    if(!screening || !bookmark || bookmark.fps!==undefined)return;
    const probe=new AbortController();
    const id=bookmark.episode;
    const ready=(fps:number|null)=>{
      if(probe.signal.aborted)return;
      if(fps && bookmark.media)rates.current.set(bookmark.media,fps);
      setBookmark(prev=>prev===bookmark ? {...prev,fps} : prev);
      const queued=pendingFrames.current;
      pendingFrames.current=null;
      if(queued && queued.ms===playback.current?.time() && !inAction.current){
        for(const dir of queued.steps)stepFrame(dir,fps||25);
      }
    };
    const hit=rates.current.get(bookmark.media);
    if(hit)ready(hit);
    else void request<{fps:number|null}>('screening-rate',{project_id:project.project_id,episode:id},probe.signal)
      .then(result=>ready(result.fps)).catch(()=>ready(null));
    return ()=>{probe.abort();pendingFrames.current=null;};
  },[screening,bookmark,project.project_id]);
  useEffect(() => { if (targetId) list.current?.focus({preventScroll:true}); },[targetId]);
  useEffect(() => {
    onSaveStatus(saving || working || optimistic.size ? 'saving' : editor ? (error ? 'failed' : 'pending') : 'saved');
  },[editor,saving,working,error,onSaveStatus,optimistic.size]);

  async function flush() {
    if (saveFlight.current) return saveFlight.current;
    if (!dirty.current) return true;
    setSaving(true);
    const task = (async () => {
      try {
        while (dirty.current) {
          const item = dirty.current;
          if (item.kind === 'issue') {
            await write('issue-candidate',{id:item.id,values:{text:item.text,start:item.start,end:item.end}});
          } else {
            await write('edit',{ids:[item.id],action:screening ? 'screening-editor' : 'editor',
              values:{text:item.text,start_input:item.start,end_input:item.end,note:item.note}});
          }
          if (dirty.current?.editVersion === item.editVersion) {
            dirty.current = null;
            setEditor(null);
          }
        }
        setError('');
        return true;
      } catch (failure) {
        setError('草稿未保存。可重试保存或继续编辑。' + (failure as Error).message);
        return false;
      } finally {
        setSaving(false);
      }
    })();
    saveFlight.current = task;
    try { return await task; } finally { saveFlight.current = null; }
  }
  useEffect(() => {
    if (!screening || !editor || working || saving || disabled || dragging || error) return;
    const timer = window.setTimeout(() => {if (!composing.current) void flush();},650);
    return () => window.clearTimeout(timer);
  },[screening,editor,working,saving,disabled,dragging,error]);
  async function readBookmark(id:string,last=false) {
    try {
      return await request<Bookmark>('screening-info',{project_id:project.project_id,episode:id,last});
    } catch {
      setNotice('审片记录暂不可用，从片头开始。');
      return {episode:id,ms:0,media:'',fps:null};
    }
  }
  function remember() {
    const player = playback.current;
    if (!screening || !player || !bookmark?.media || bookmark.episode!==episode) return progressFlight.current;
    const data={project_id:project.project_id,episode,media:bookmark.media,ms:player.time()};
    progressFlight.current=progressFlight.current.then(async()=>{
      try {await request('screening-position',data);}
      catch {setNotice('未能保存审片位置，字幕不受影响。');}
    });
    return progressFlight.current;
  }
  useEffect(()=>{
    if (!screening || bookmark) return;
    let canceled=false;
    void readBookmark(episode,true).then(value=>{
      if (canceled) return;
      setEpisode(value.episode);setBookmark(value);
    });
    return ()=>{canceled=true;};
  },[screening,bookmark,episode]);
  useEffect(()=>{
    if (!screening || !bookmark) return;
    let last=-1;
    const timer=window.setInterval(()=>{
      const current=playback.current?.time();
      if (current!==undefined && last!==current && !inAction.current) {last=current;void remember();}
    },3000);
    return ()=>window.clearInterval(timer);
  },[screening,bookmark]);
  async function changeEpisode(id:string) {
    if (!screening) {changeFilter(()=>setEpisode(id));return;}
    if (!bookmark || id===episode || inAction.current || historyFlight.current) return;
    inAction.current=true;setWorking(true);
    playback.current?.pause();
    try {
      if (!await flush()) return;
      await remember();
      const next=await readBookmark(id);
      setSelection(null);setPlayingCue(undefined);lastPlaying.current=undefined;
      setEpisode(id);setBookmark(next);
    } finally {inAction.current=false;setWorking(false);}
  }
  useImperativeHandle(guard,()=>({
    flush: async () => {
      stopListening();
      while (historyFlight.current || decisionFlight.current) await (historyFlight.current ?? decisionFlight.current);
      if (inAction.current) { setError('正在写入此次操作，请稍后再试。'); return false; }
      if (!await flush()) return false;
      playback.current?.pause();
      await remember();
      return true;
    },
    unsaved: () => Boolean(dirty.current || inAction.current || historyFlight.current || decisionFlight.current),
    episode: () => selected?.episode ?? episode,
  }));
  async function change(action: () => void, pause = true) {
    if (inAction.current || historyFlight.current || modalOpen || choice) return;
    const ticket = ++transition.current;
    if (pause) playback.current?.pause();
    if (await flush() && ticket === transition.current && !inAction.current) {
      activeBoundary.current = 'start';
      action();
    }
  }
  function select(item: Entry, audition = true) {
    if (inAction.current || modalOpen || choice) return;
    if (screening) {
      void change(() => {
        if (audition) playback.current?.seekTo(item.start);
        setSelection({id:item.id});
      },false);
      return;
    }
    if (item.id === returnPoint?.id) { returnToOrigin(audition); return; }
    if (item.id === selected?.id) {
      if (audition) {
        ++transition.current;
        setSelection({id:item.id, preview:++previewSequence.current});
      }
      return;
    }
    void change(() => setSelection({id:item.id, preview:audition ? ++previewSequence.current : undefined}));
  }
  function followCursor(ms: number) {
    if (!screening) return;
    const active = range && selected?.kind === 'cue' && !deleting && range.start <= ms && ms < range.end ? selected.id :
      captions.find(item=>item.id !== selected?.id && item.start <= ms && ms < item.end)?.id;
    if (lastPlaying.current === active) return;
    lastPlaying.current = active;
    setPlayingCue(active);
    if (active && !dirty.current && !inAction.current && !modalOpen && !dragging &&
        !document.activeElement?.closest('.review-inspector input,.review-inspector textarea') &&
        !document.querySelector('[role="dialog"],[role="menu"]')) setSelection({id:active});
  }
  function stopListening(message = '') {
    if (!listening) return;
    playback.current?.pause();
    setListening(false);
    setNotice(message);
  }
  useEffect(()=>{
    if (!listening) return;
    const stop = ()=>stopListening('连续听改已停止');
    if (selected?.unlocated) {stopListening('未定位，请手动核对时间。');return;}
    if (modalOpen || split || choice || bulkDelete || bulk || returnPoint) { stop();return; }
    window.addEventListener('blur',stop);
    return ()=>window.removeEventListener('blur',stop);
  },[listening,modalOpen,split,choice,bulkDelete,bulk,returnPoint,selected?.unlocated]);
  function startListening() {
    if (!selected || activeIndex<0) return;
    list.current?.focus({preventScroll:true});
    setListening(true);
    setNotice(selected.kind==='issue' ? '未匹配片段请手动采纳或确认不出字幕。' : bindings().pass+' 通过并试听下一条，'+bindings().play+' 暂停并退出连续听改。');
    setSelection({id:selected.id,preview:++previewSequence.current});
  }
  function changeFilter(action: () => void) {
    stopListening();
    void change(() => {
      action();
      setReturnPoint(null);
      setSelection(null);
    });
  }
  function update(patch: Partial<Editor>) {
    if (!editing || inAction.current || historyFlight.current || decisionFlight.current || disabled) return;
    const current = dirty.current?.id === editing.id ? dirty.current : editing;
    if (Object.entries(patch).every(([key,value])=>current[key as keyof Editor] === value)) return;
    focusDraft.current = null;
    const next = {...current,...patch,editVersion:++editVersion.current};
    if (!selection || selection.id !== editing.id) setSelection({id:editing.id});
    if (error) setError('');
    dirty.current = next; setEditor(next);
  }
  function setBoundary(which: Boundary, ms: number) {
    if (!selected) return;
    activeBoundary.current = which;
    update({[which]:timecode(Math.max(0,Math.min(clipEnd || Infinity,ms)))});
  }
  function nudgeTimeField(event: ReactKeyboardEvent<HTMLInputElement>, which: Boundary) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || composing.current ||
        event.nativeEvent.isComposing || event.keyCode === 229 || dragging || !editing) return;
    const current = parseTime(editing[which]);
    if (current === null) return;
    event.preventDefault();
    setBoundary(which,current + (event.key === 'ArrowUp' ? 50 : -50));
  }
  function perform(route: string, body: object, done?: (data:Mutation) => void) {
    if (inAction.current || decisionFlight.current || disabled || (historyFlight.current && route !== 'undo' && route !== 'redo')) return;
    ++transition.current;
    inAction.current = true; setWorking(true);
    const task = (async () => {
      try {
        if (!await flush()) return;
        const next = await write(route,body);
        setError(''); done?.(next);
      } catch (failure) { setError((failure as Error).message); }
      finally { actionFlight.current = null; inAction.current = false; setWorking(false); }
    })();
    actionFlight.current = task;
    return task;
  }
  function approve() {
    if (deleting) { deleteCurrent(); return; }
    if (!canApprove || !cue) return;
    if (!screening && !returnPoint) {
      const values = dirty.current?.id === cue.id && editing ? {
        editor:true,text:editing.text,start_input:editing.start,end_input:editing.end,note:editing.note,
      } : undefined;
      queueDecision('approve',[cue.id],{values});
      return;
    }
    const next = visible.find((item,index) => index > activeIndex && item.id !== cue.id);
    void perform('edit',{ids:[cue.id],action:'approve'},({project:updated}) => {
      if (returnPoint || updated.delivery_checks.some(problem=>problem.cue_id===cue.id)) return;
      if (filter === 'pending' && next) setSelection({id:next.id});
      else if (filter === 'pending') setSelection(null);
    });
  }
  function deleteCurrent() {
    if (!cue || !canDelete) return;
    playback.current?.pause();
    void perform('edit',{ids:[cue.id],action:'delete'},() => {
      focusDraft.current = null;
      advanceIssue(cue.id);
      setNotice('已删除此条，可按 Ctrl+Z 恢复。');
      list.current?.focus({preventScroll:true});
    });
  }
  function previewTimingSuggestion(suggestion: TimingSuggestion) {
    if (!range) return;
    const interval = {...range,[suggestion.field === 'start_ms' ? 'start' : 'end']:suggestion.to};
    if (interval.start < interval.end) playback.current?.audition(interval.start,interval.end);
  }
  async function applyTimingSuggestion(suggestion: TimingSuggestion) {
    if (!cue || suggestion.applied || inAction.current || disabled || timingError) return;
    playback.current?.pause();
    setBoundaryPreview({id:cue.id,which:suggestion.field === 'start_ms' ? 'start' : 'end',ms:suggestion.to});
    try {
      await perform('edit',{ids:[cue.id],action:'apply-timing-suggestion',
        values:{field:suggestion.field,from:suggestion.from,to:suggestion.to}});
    } finally { setBoundaryPreview(null); }
  }
  async function avoidOverlap() {
    if (!selected || !canAvoid || disabled || working || inAction.current || dragging) return;
    playback.current?.pause();
    setAvoidPreview({...selected,start:trimmedStart,end:trimmedEnd});
    try {
      await perform('review-avoid-overlap',{
        ...(cue ? {cue_id:cue.id} : {issue_id:issue?.id}),start_ms:trimmedStart,end_ms:trimmedEnd,
      });
    } finally { setAvoidPreview(null); }
  }
  async function joinBoundary(which: Boundary) {
    const {neighbor,target,reason} = joinInfo(which);
    if (!selected || !neighbor || target === undefined || reason || working || disabled || inAction.current || dragging) return;
    playback.current?.pause();
    activeBoundary.current = which;
    setBoundaryPreview({id:selected.id,which,ms:target});
    try {
      await perform('review-join-boundary',{
        ...(cue ? {cue_id:cue.id} : {issue_id:issue?.id}), neighbor_id:neighbor.id,which,target,
      });
    } finally {setBoundaryPreview(null);}
  }
  function viewNeighbor(item: Range, audition = true) {
    const entry = entries.get(item.id);
    if (!selected || !entry) return;
    if (screening || item.id === selected.id || item.id === returnPoint?.id ||
        (!returnPoint && filter === 'all' && visible.some(row => row.id === item.id))) {
      select(entry,audition);
      return;
    }
    const origin = {id:selected.id,episode,filter,query,kind};
    void change(() => {
      if (!screening) setReturnPoint(previous => previous ?? origin);
      setSelection({id:item.id, preview:audition ? ++previewSequence.current : undefined});
    });
  }
  function returnToOrigin(audition = false) {
    if (!returnPoint) return;
    void change(() => {
      setEpisode(returnPoint.episode); setFilter(returnPoint.filter); setQuery(returnPoint.query);setKind(returnPoint.kind);
      setSelection({id:returnPoint.id, preview:audition ? ++previewSequence.current : undefined});
      setReturnPoint(null);
    });
  }
  function canTrimNeighbor(group: NeighborRange[]) {
    if (!validRange || timingError || cuesById.get(group[0].id)?.draft_time_inputs) return false;
    const trimEnd = group[0].start < start;
    return group.every(item => (item.start < start) === trimEnd &&
      (trimEnd ? start - item.start : item.end - end) >= minimumAvoidanceMs);
  }
  function trimNeighbor(group: NeighborRange[]) {
    if (!selected || !canTrimNeighbor(group) || dragging) return;
    playback.current?.pause();
    void perform('review-trim-neighbor',{
      neighbor_id:group[0].id,...(cue ? {cue_id:cue.id} : {issue_id:issue?.id}),
    });
  }
  function useHistory(route: 'undo' | 'redo') {
    stopListening();
    if (disabled) return;
    const prior = historyFlight.current ?? decisionFlight.current ?? actionFlight.current;
    const task = Promise.resolve(prior).then(() => perform(route,{},({project: updated}) => {
      if (focusDraft.current && !updated.cues.some(item => item.id === focusDraft.current)) {
        focusDraft.current = null;
        if (returnPoint) {
          setSelection({id:returnPoint.id}); setReturnPoint(null);
        }
        return;
      }
      const restored = updated.issues.find(item => item.pending_standalone &&
        !issuesById.get(item.id)?.pending_standalone && (!episode || item.episode === episode));
      if (restored && (filter === 'pending' || filter === 'issues') &&
          (!query.trim() || issueText(restored).toLowerCase().includes(query.trim().toLowerCase()))) {
        setSelection({id:restored.id});
      } else if (issue && !updated.issues.some(item => item.id === issue.id && item.pending_standalone)) advanceIssue(issue.id);
    }));
    historyFlight.current = task;
    void task.finally(() => {if (historyFlight.current === task) historyFlight.current = null;});
  }
  function advanceIssue(id: string) {
    const position = visible.findIndex(item => item.id === id);
    const next = visible.slice(position + 1).find(item => item.id !== id) ?? visible.find(item => item.id !== id);
    if (returnPoint) {
      setSelection(returnPoint.id === id ? (next ? {id:next.id} : null) : {id:returnPoint.id});
      setReturnPoint(null);
    } else setSelection(next ? {id:next.id} : null);
  }
  function ignoreIssue() {
    const item = issue ?? linkedIssue;
    if (!item || choice !== item.id) return;
    if (!linkedIssue) {queueDecision('ignore',[item.id]);return;}
    void perform('resolve',{id:item.id,kind:'issue',resolved:true,note:linkedIssue ? '人工确认已处理此疑点' : '人工确认不出字幕'},() => {
      setChoice(null);
      if (!linkedIssue) advanceIssue(item.id);
    });
  }
  const canAdopt = Boolean(issue && editing?.text.trim() && !timingError && !blockingOverlap && !disabled && !working);
  function adoptIssue() {
    if (!canAdopt || !issue || !editing || start === null || end === null) return;
    queueDecision('adopt',[issue.id],{row:{text:editing.text.trim(),start_ms:start,end_ms:end}});
  }
  function queueDecision(action: 'approve' | 'ignore' | 'adopt' | 'adopt-many', ids: string[], values: object = {}) {
    if (disabled || inAction.current || historyFlight.current || ids.some(id=>optimistic.has(id))) return;
    const revision = transition.current;
    const generation = decisionEpoch.current;
    const originalSelection = selected ? {id:selected.id} : null;
    const originalReturn = returnPoint;
    const unsaved = dirty.current && ids.includes(dirty.current.id) ? dirty.current : null;
    if (unsaved) {dirty.current = null;setEditor(null);}
    setChoice(null);
    setError('');
    setOptimistic(previous=>new Set([...previous,...ids]));
    if (selected && ids.includes(selected.id)) {
      playback.current?.pause();
      const rest = [...visible.slice(activeIndex+1),...visible.slice(0,activeIndex)]
        .filter(item=>!ids.includes(item.id) && !optimistic.has(item.id));
      const next = listening ? rest.find(item=>item.episode===selected.episode) ?? (across && !episode ? rest[0] : undefined) : rest[0];
      const auto = listening && !returnPoint && next && !next.unlocated;
      if (listening && !auto) {
        if (!episode && !next && selected.episode) setEpisode(selected.episode);
        stopListening(next?.unlocated ? '已停在未定位片段，请手动核对时间。' : '本集当前筛选已听至末条，请核对剩余阻断。');
      } else if (listening && next?.kind==='issue') setNotice('未匹配片段请手动采纳或确认不出字幕。');
      setSelection(returnPoint ? {id:returnPoint.id} : next ? {id:next.id,preview:auto ? ++previewSequence.current : undefined} : null);
      setReturnPoint(null);
    }
    const task = Promise.resolve(decisionFlight.current).then(async()=>{
      if (decisionEpoch.current !== generation) return;
      try {
        if (saveFlight.current && !await saveFlight.current) throw Error('上一条草稿保存失败。');
        await write('review-decision',{action,ids,...values});
        setOptimistic(previous=>new Set([...previous].filter(id=>!ids.includes(id))));
        setBulk(previous=>previous?.filter(id=>!ids.includes(id)) ?? null);
        if (ids.length > 1) {
          setNotice('已处理 '+ids.length+' 段，可按 Ctrl+Z 恢复。');
        }
      } catch (failure) {
        playback.current?.pause();setListening(false);setNotice('');
        decisionEpoch.current++;
        setOptimistic(new Set());
        if (transition.current === revision || unsaved) {
          setSelection(originalSelection);
          setReturnPoint(originalReturn);
        }
        if (unsaved) {dirty.current=unsaved;setEditor(unsaved);}
        setError('这次处理未保存，已恢复条目。'+(failure as Error).message);
      }
    });
    decisionFlight.current = task;
    void task.finally(() => {if (decisionFlight.current === task) decisionFlight.current = null;});
  }
  function beginSplit() {
    if (!canSplit || !editing || start === null || end === null) return;
    playback.current?.pause();
    const point = playback.current?.time();
    const text = editing.text.trim();
    const words = [...text.matchAll(/\S+/g)];
    const middle = Math.ceil(words.length / 2);
    setError('');
    const offset = words[middle]?.index ?? Math.ceil(text.length / 2);
    setSplit({left:text.slice(0,offset).trim(),right:text.slice(offset).trim(),
      time:timecode(point !== undefined && point > start && point < end ? point : (start + end) / 2)});
  }
  function saveSplit() {
    if (!split || !cue || start === null || end === null) return;
    const point = parseTime(split.time);
    if (point === null || point <= start || point >= end) {
      setError('切点必须位于这条字幕的入点和出点之间。'); return;
    }
    void perform('subtitle-layout',{id:cue.id,action:'split',
      values:{left:split.left,right:split.right,boundary_ms:point}},() => setSplit(null));
  }
  function toggleBulk(id: string, shift: boolean) {
    const at = selectable.findIndex(row => row.id === id);
    if (at === -1) return;
    const anchor = selectable.findIndex(row => row.id === bulkAnchor.current);
    setBulk(previous => shift && anchor !== -1
      ? [...new Set([...(previous ?? []),...selectable.slice(Math.min(at,anchor),Math.max(at,anchor)+1).map(row=>row.id)])]
      : previous?.includes(id) ? previous.filter(key => key !== id) : [...(previous ?? []),id]);
    bulkAnchor.current = id;
  }
  function applyBulk(action: 'approve' | 'delete' | 'certain') {
    if (!bulkIds.length) return;
    void perform(action === 'certain' ? 'apply-certain' : 'edit',{ids:bulkIds,action},() => {
      setNotice('批量操作已完成，可撤销。');setBulk([]);setBulkDelete(false);setSelection(null);
    });
  }
  function addGap(startMs: number, endMs: number) {
    if (!selected) return;
    const origin = {id:selected.id,episode,filter,query,kind};
    playback.current?.pause();
    void perform('review-add-gap',{episode:selected.episode,start_ms:startMs,end_ms:endMs},({result}) => {
      focusDraft.current = String(result);
      if (!screening) setReturnPoint(previous => previous ?? origin);
      setSelection({id:String(result)});
    });
  }
  function entryMenu(id: string, trigger: ReactElement, fromTrack = false) {
    const entry = entries.get(id);
    if (!entry) return trigger;
    const ready = selected?.id === id && !working && !saving && !disabled && !dragging;
    const unmatched = entry.kind === 'issue';
    return <ReviewContextMenu key={id} onOpenChange={open=>{
      if (!open) return;
      if (fromTrack) viewNeighbor(entry,false);
      else select(entry,false);
    }} items={[
      {label:'拆分字幕',shortcut:'Ctrl+B',disabled:!ready || !canSplit,select:beginSplit},
      {label:unmatched ? '采纳为字幕' : '通过此条',shortcut:'Ctrl+Enter',
        disabled:!ready || !(unmatched ? canAdopt : canApprove),select:unmatched ? adoptIssue : approve},
      null,
      {label:'接上条出点',disabled:!ready || deleting || Boolean(joinInfo('start').reason),select:()=>void joinBoundary('start')},
      {label:'接下条入点',disabled:!ready || deleting || Boolean(joinInfo('end').reason),select:()=>void joinBoundary('end')},
      null,
      {label:'删除此条',shortcut:'Del',danger:true,disabled:!ready || !canDelete,select:deleteCurrent},
    ]}>{trigger}</ReviewContextMenu>;
  }

  useEffect(() => {
    const compositionStart = () => { composing.current = true; };
    const compositionEnd = () => { composing.current = false; };
    function keydown(event: KeyboardEvent) {
      const element = event.target as HTMLElement | null;
      if (event.defaultPrevented || modalOpen || choice || split || bulkDelete || composing.current || event.isComposing || event.keyCode === 229 ||
          document.querySelector('[role="dialog"],dialog[open],[role="menu"]') ||
          element?.closest?.('button[aria-haspopup="menu"]')) return;
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'a' &&
          element?.closest('.review-list-scroll') && (!element.matches('input') || element.matches('input[type=checkbox]'))) {
        event.preventDefault();setBulk(selectable.map(item=>item.id));return;
      }
      if (element?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]')) {
        if (element === draftField.current && focusDraft.current === cue?.id && !dirty.current &&
            (event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'z') {
          event.preventDefault();
          if (!event.repeat) useHistory('undo');
        }
        return;
      }
      if (event.altKey || event.shiftKey) return;
      const keys=bindings();
      const keyName=event.code==='Space' ? 'Space' : event.key.length===1 ? event.key.toUpperCase() : event.key;
      if (listening && keyName === keys.pass && !event.ctrlKey && !event.metaKey) {
        if (element?.closest('button,a,summary') && !element.closest('.review-row')) return;
        event.preventDefault();
        if (event.repeat) return;
        if (issue || linkedIssue || !canApprove || activeIndex<0 || selected?.unlocated ||
            cueBlockers?.some(problem=>problem.code==='format' || problem.code==='overlap')) {
          setNotice('请先核对片段或修正阻断项，未自动通过。');
          return;
        }
        approve();
        return;
      }
      if (event.key === 'Delete' && !event.ctrlKey && !event.metaKey) {
        if (canDelete) {event.preventDefault();if (!event.repeat) deleteCurrent();}
        return;
      }
      if (event.ctrlKey || event.metaKey) {
        const key = event.key.toLowerCase();
        if (!['z','y','s','b','enter'].includes(key)) return;
        event.preventDefault();
        if (key === 'z' || key === 'y') {useHistory(key === 'z' ? 'undo' : 'redo');return;}
        if (event.repeat) return;
        if (key === 's') void flush();
        else if (key === 'b') beginSplit();
        else if (key === 'enter') { if (issue) adoptIssue(); else approve(); }
      } else if (keyName === keys.play && (!element?.closest?.('button,a') || element.closest('.real-review'))) {
        event.preventDefault(); if (!event.repeat) playback.current?.toggle();
      } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        const next = activeIndex < 0 ? 0 : activeIndex + (event.key === 'ArrowUp' ? -1 : 1);
        const target = visible[next];
        if (target) {event.preventDefault();select(target);}
      } else if ((screening || editing) && (screening ? keyName===keys.back || keyName===keys.forward : event.key==='ArrowLeft' || event.key==='ArrowRight')) {
        event.preventDefault();
        if (screening) {
          const player = playback.current;
          if (player) {
            player.pause();
            const dir=keyName===keys.back ? -1 : 1;
            if(bookmark?.fps===undefined){
              if(pendingFrames.current?.ms!==player.time())pendingFrames.current={ms:player.time(),steps:[]};
              pendingFrames.current.steps.push(dir);
            }else stepFrame(dir,bookmark.fps||25);
          }
          return;
        }
        const boundary = activeBoundary.current;
        const value = boundary === 'start' ? start : end;
        if (value !== null) setBoundary(boundary,value + (event.key === 'ArrowLeft' ? -100 : 100));
      }
    }
    window.addEventListener('keydown',keydown);
    window.addEventListener('compositionstart',compositionStart);
    window.addEventListener('compositionend',compositionEnd);
    return () => {
      window.removeEventListener('keydown',keydown);
      window.removeEventListener('compositionstart',compositionStart);
      window.removeEventListener('compositionend',compositionEnd);
    };
  });

  const source = cue?.script_context;
  const place = source?.script_source;
  const opinionCount = cue?.opinions?.length ?? 0;
  const hasReviewReasons = Boolean(issue || (linkedIssue && !linkedIssue.resolved) || cue?.human_reasons?.length);
  const selectedEpisode = selected?.episode ?? episode;
  const tools: Tool[] = ['handoff','backup','conflicts','tasks','review'];
  if (cue) tools.unshift('subtitle');
  tools.push('terms','titles','maintenance');
  if (project.issues.some(item=>item.in_scope===false && !item.excluded_by_user)) tools.push('outside');
  if (selectedEpisode) tools.push('add');
  if (selectedEpisode && project.mode === 'generation') tools.push('onset','gaps');
  return <main className={'real-review'+(screening ? ' is-screening' : '')}>
    <div className="review-grid">
      <aside className="review-episodes" aria-label="听改集数">
        <h2>集数</h2>
        <div>{(screening ? episodes : ['',...episodes]).map(ep => <button key={ep} aria-pressed={episode === ep} disabled={screening && (!bookmark || working)} onClick={() => void changeEpisode(ep)}>
          {ep ? '第 ' + ep + ' 集' : '全部集数'}{ep && !screening && <span>{counts.get(ep) || 0}</span>}
        </button>)}</div>
        <label>听改集数<select disabled={screening && (!bookmark || working)} value={episode} onChange={event => void changeEpisode(event.target.value)}>
          {!screening && <option value="">全部集数</option>}{episodes.map(ep => <option key={ep} value={ep}>第 {ep} 集</option>)}</select></label>
      </aside>
      {screening && <section className="screening-screen" aria-label="整集视频">
        <header className="section-heading"><h1>审片</h1><small title="左右方向键暂停并步进">{bindings().back} / {bindings().forward} · {bookmark?.fps===undefined ? '读取帧率中' : bookmark.fps ? Number(bookmark.fps.toFixed(3))+' fps' : '40 ms'}</small><span>{episode ? '第 '+episode+' 集' : '请选择集数'}</span></header>
        {hasVideo ? <div className="review-video-host" ref={setVideoHost}/> :
          <p className="review-empty">本集未关联原视频。可先在生成页添加视频。</p>}
      </section>}
      <section className={'review-list'+(bulk !== null ? ' is-bulk' : '')} aria-label={screening ? '本集字幕' : '字幕与疑点'}>
        {screening ? <div className="review-list-top"><h2>本集字幕</h2></div> : <div className="review-list-top"><div className="section-heading"><h1>听改</h1><div className="actions">
          {bulk===null && (filter==='pending' || filter==='review' || filter==='issues') && <>
            {!episode && !listening && <label style={{display:'flex',alignItems:'center',gap:4}}><input style={{width:15,height:15}} type="checkbox" checked={across} onChange={e=>setAcross(e.target.checked)}/>跨集</label>}
            <button aria-pressed={listening} className={listening?'primary':''}
              disabled={!listening && (!selected || activeIndex<0 || disabled || working || !!returnPoint || !!selected.unlocated)}
              title={selected?.unlocated?'未定位片段须手动核对时间':'Enter 通过当前字幕，空格暂停'}
              onClick={()=>listening ? stopListening('连续听改已停止') : startListening()}>
              <Headphones size={15}/>{listening?'停止连续听改':'连续听改'}</button>
          </>}
          {repairTarget && <button className="return-export" disabled={working || saving} onClick={openExport}><ArrowLeft size={15}/>返回导出</button>}
          <ToolsMenu label="更多听改工具" picks={tools} disabled={working || disabled} onPick={tool=>openTool(tool,selectedEpisode,cue?.id)}
            extra={{label:'本集一键贴合短空隙',disabled:!selectedEpisode,select:()=>void perform('review-short-gaps',
              {episode:selectedEpisode},({result})=>setNotice(Number(result) ? '已贴合 '+result+' 处短空隙，可撤销。' : '本集没有可贴合的短空隙。'))}}/>
        </div></div>
          {repairTarget && !selected && <p className="review-reason" role="status">此条目已处理或无法定位，可返回导出重新检查。</p>}
          <div className="review-filter"><label>状态<select aria-label="字幕状态" value={filter} onChange={event => {
            const next = event.target.value as Filter; changeFilter(() => setFilter(next));
          }}><option value="pending">具体疑点 / 草稿</option><option value="review">建议复核</option><option value="low">低风险</option><option value="all">全部字幕</option><option value="issues">未匹配片段</option><option value="approved">已通过</option>
            <option value="deleted">已删除</option><option value="term">术语集中确认</option><option value="incomplete">文字审查未完成</option>
            <option value="candidate">机器初查候选</option><option value="text_clear">文字未见具体问题</option>
            <option value="correction">确定修正待采用</option><option value="ai_corrected">AI 确定文字修正</option></select></label>
          <label>问题类型<select aria-label="问题类型" value={kind} onChange={event=>{
            const value=event.target.value;changeFilter(()=>setKind(value));
          }}><option value="">所有问题类型</option>
            {kind && !issueKinds.includes(kind) && <option value={kind}>{kind}</option>}
            {issueKinds.map(type=><option key={type}>{type}</option>)}</select></label>
          <label className="review-search">搜索<input aria-label="搜索字幕" value={query} onChange={event => {
            ++transition.current;
            stopListening();setQuery(event.target.value);setReturnPoint(null);
          }} placeholder="文字、备注或序号"/></label>
            {bulk === null && <button disabled={disabled || working} onClick={() => {bulkAnchor.current=undefined;setBulk([]);}}>批量处理</button>}
          </div>
          {bulk !== null && <div className="actions review-bulk"><span>已选 {checked.length} 条</span>
              <button disabled={!selectable.length} onClick={() => setBulk(selectable.map(row => row.id))}>全选当前列表</button>
              <button disabled={!selectable.length} onClick={() => setBulk(selectable.filter(row=>blockers.has(row.id)).map(row=>row.id))}>全选当前待审</button>
              <button disabled={!bulkIds.length || working || disabled} onClick={() => applyBulk('approve')}>通过所选</button>
              <button disabled={!bulkIds.length || working || disabled} onClick={() => applyBulk('certain')}>采用确定文字建议</button>
              <button disabled={!bulkIds.length || working || disabled} onClick={() => setBulkDelete(true)}>删除所选</button>
              <button disabled={!bulkIssues.length || working || disabled} onClick={() => {
                const ids=bulkIssues.map(item=>item.id);
                queueDecision('ignore',ids);
              }}>确认不出字幕</button>
              <button disabled={!bulkIssues.length || bulkIssues.some(item=>item.unlocated || item.end <= item.start) || working || disabled}
                onClick={()=>queueDecision('adopt-many',bulkIssues.map(item=>item.id))}>采纳所选片段</button>
              {bulkIssues.some(item=>item.unlocated) && <span>未定位片段须逐条核对时间后采纳</span>}
              <button className="review-bulk-exit" onClick={() => {bulkAnchor.current=undefined;setBulk(null);}}>退出批量</button>
          </div>}
        </div>}
        {filter === 'pending' && projectBlockers.length > 0 && <div className="review-project-blockers">
          {projectBlockers.map(problem=><div className="review-project-blocker" key={problem.task_id ?? problem.message}>
            <span>{problem.message}</span>
            {problem.code !== 'scope' && <button disabled={disabled || working} onClick={()=>void change(()=>repair(problem))}>
              {problem.code === 'generation' ? '去生成' : '去处理'}</button>}
          </div>)}</div>}
        <div className="review-list-head">{bulk !== null && <span aria-label="多选"/>}<span>{screening ? '时间' : '集数 / 时间'}</span><span>字幕</span>{!screening && <span>状态</span>}</div>
        <div className="review-list-scroll" ref={list} role="listbox" tabIndex={0} aria-label="字幕列表"
          aria-activedescendant={virtual.getVirtualItems().some(item => item.index === activeIndex) ? 'cue-'+selected?.id : undefined}>
          {!visible.length && !(filter === 'pending' && projectBlockers.length) && <p className="review-empty">当前筛选没有字幕或疑点。</p>}
          <div style={{height:virtual.getTotalSize(),position:'relative'}}>{virtual.getVirtualItems().map(item => {
            const row = visible[item.index];
            return entryMenu(row.id,<div ref={virtual.measureElement} data-index={item.index} id={'cue-'+row.id} role="option" aria-selected={row.id === selected?.id} aria-current={row.id === playingCue ? 'true' : undefined} data-bulk={bulk?.includes(row.id)}
              aria-posinset={item.index+1} aria-setsize={visible.length} className="review-row" style={{transform:'translateY('+item.start+'px)'}}
              onClick={() => {list.current?.focus({preventScroll:true});select(row);}}>
              {bulk !== null && <span className="review-checkbox">{(row.kind === 'issue' || !cueRow(cuesById.get(row.id)!).deleted) &&
                <input type="checkbox" aria-label={'勾选 '+(row.number ? '#'+row.number : row.text || '空白字幕')} checked={bulk.includes(row.id)} readOnly
                  onClick={event=>{event.stopPropagation();toggleBulk(row.id,event.shiftKey);}}/>}</span>}
              <span className="review-mono">{!screening && <>{row.episode}{row.number ? ' / '+row.number : ''}<br/></>}
                {row.unlocated ? '未定位' : timecode(screening && row.id === range?.id ? range.start : row.start)}</span>
              <span className="review-row-text">{screening && row.id === editing?.id ? editing.text : row.text}</span>{!screening && <small>{optimistic.has(row.id) ? '正在保存' : blockers.has(row.id) ? '交付阻断' : cuesById.get(row.id)?.quality_level === 'review' ? '建议复核' : cuesById.get(row.id)?.quality_level === 'low' ? '低风险' : row.status}</small>}
            </div>);
          })}</div>
        </div>
      </section>
      <aside className="review-inspector" aria-label="试听与修订">
        <div className="section-heading"><div><h2>{screening ? '快速修订' : '试听与修订'}</h2><p>{selected ? '第 '+selected.episode+' 集 · '+(selected.kind === 'issue' ? '未匹配片段' : '#'+(selected.number ?? '新增')) : '请选择字幕或片段'}</p></div>
          <div className="actions"><button className="icon" title="撤销（Ctrl+Z）" aria-label="撤销" disabled={disabled || (!working && !project.can_undo && editor?.kind !== 'cue')} onClick={() => useHistory('undo')}><Undo2 size={17}/></button>
            <button className="icon" title="重做（Ctrl+Y）" aria-label="重做" disabled={disabled || (!working && (!project.can_redo || Boolean(editor)))} onClick={() => useHistory('redo')}><Redo2 size={17}/></button></div></div>
        {returnPoint && <div className="review-return">
          <div><strong>正在临时调整 {selected?.number ? '#' + selected.number : '相邻字幕'}</strong>
            <p>试听后可通过此条，或保留草稿再返回。</p></div>
          <button disabled={working} onClick={()=>returnToOrigin()}><ArrowLeft size={15}/>改完返回原条目</button>
        </div>}
        {!screening && hasVideo && <div className="review-preview-toggle"><button aria-pressed={videoOpen} onClick={() => {
          playback.current?.pause(); setVideoOpen(!videoOpen);
        }}><Video size={16}/>原视频 + 字幕</button></div>}
        {!screening && <div className="review-video-host" ref={setVideoHost} hidden={!videoOpen || !hasVideo}/>}
        <div className="review-edit">
          {!screening && !cueBlockers && cue?.quality_reason && <p>{cue.quality_reason}</p>}
          {!screening && cueBlockers?.some(problem=>!problem.issue_id) && <section className="issue-card" aria-label="交付阻塞原因">
            <h3>交付阻塞原因</h3>
            {cueBlockers.filter(problem=>!problem.issue_id).map(problem=><p key={problem.message}>{problem.message}</p>)}
          </section>}
          {!screening && linkedIssue && !linkedIssue.resolved && <section className="issue-card" aria-label="交付待处理疑点">
            <h3>{linkedIssue.kind ?? '交付待处理疑点'}</h3>
            <p>{linkedIssue.message || repairTarget?.message}</p>
            <button disabled={working || disabled} onClick={() => setChoice(linkedIssue.id)}>确认疑点已处理</button>
          </section>}
          {!screening && issue && <section className="issue-card" aria-label="未自动入轴原因">
            <div className="section-heading"><h3>未自动入轴原因</h3><button onClick={() => playback.current?.toggle()}><Headphones size={16}/>试听片段</button></div>
            <p>{unmatchedReason(issue)}</p>
          </section>}
          {editing && <>
            <div className="review-draft">
              <div className="section-heading"><label htmlFor="review-draft-text">{issue ? '候选台词' : '修订草稿'}</label>
                {cue && !deleting && <button disabled={!canSplit} title="拆分字幕（Ctrl+B）" onClick={beginSplit}><Scissors size={14}/>拆分字幕</button>}</div>
              <textarea id="review-draft-text" ref={draftField} value={editing.text} disabled={working || disabled || optimistic.size > 0} onChange={event => update({text:event.target.value})}/>
              <output className={Array.from(editing.text).length > 44 ? 'draft-length exceeds' : 'draft-length'}>{Array.from(editing.text).length} / 44</output>
            </div>
            {!screening && <div className="review-time-fields">{(['start','end'] as const).map(which => {
              const label = (issue ? '候选' : '') + (which === 'start' ? '入点' : '出点');
              const join = joinInfo(which);
              return <label key={which}>{label}
              <input aria-label={label} className="review-mono" value={avoiding ? timecode(avoiding[which]) : dragging?.which === which ? timecode(dragging.ms) : editing[which]} disabled={working || disabled || optimistic.size > 0}
                title="↑ 延后 0.05 秒，↓ 提前 0.05 秒" onKeyDown={event=>nudgeTimeField(event,which)}
                onFocus={() => {activeBoundary.current=which;}} onChange={event => update({[which]:event.target.value})}/>
                <span className="join-boundary" title={join.reason || (join.target === undefined ? undefined : timecode(join.target))}>
                  <button type="button" disabled={working || disabled || Boolean(dragging) || Boolean(join.reason)}
                    onClick={() => void joinBoundary(which)}>{which === 'start' ? '接上条出点' : '接下条入点'}</button>
                </span>
            </label>;})}</div>}
            {timingError && <p className="review-reason" role="status">请检查时间格式，出点须晚于入点且位于片长内。</p>}
            {screening && overlap.length > 0 && <p className="review-reason" role="status">有时间重叠，请在时间轴调整抓手。</p>}
            {!screening && overlap.length > 0 && <section className="review-overlap" aria-label="时间重叠">
              <div className="overlap-summary"><CircleAlert size={16}/><span>与相邻字幕时间重叠</span>
                <button disabled={!canAvoid || disabled || working || Boolean(dragging)} onClick={() => void avoidOverlap()}>自动避让</button></div>
              <div className="overlap-list">{[...conflictGroups.values()].map(group => {
                const item = group[0];
                const canTrim = canTrimNeighbor(group);
                return <div key={item.id}>
                  <div>{group.map(row => <div key={String(row.saved)}>
                    <p>与 {row.label}{row.saved ? '（已保存范围）' : ''} 重叠 {Math.min(end!,row.end)-Math.max(start!,row.start)} 毫秒</p>
                    <span className="review-mono">{timecode(row.start)} → {timecode(row.end)}</span>
                  </div>)}</div>
                  <div className="overlap-actions">
                    <button disabled={!canTrim || disabled || working || Boolean(dragging)} title={canTrim ? undefined : '无法单侧裁切并保留至少 0.3 秒'} onClick={() => trimNeighbor(group)}>裁切 {item.label} 边界</button>
                    <button className="view-neighbor" disabled={!entries.has(item.id) || working} onClick={() => viewNeighbor(item)}>查看 {item.label}</button>
                  </div>
                </div>;
              })}</div>
              {!canAvoid && <p>{containedBy ? '当前范围完全在 '+containedBy.label+' 之内，请查看或手动调整。'
                : interior ? '冲突落在当前范围中间，请试听后选择保留哪一侧。' : '无法留出至少 0.3 秒，请查看相邻字幕后手动调整。'}</p>}
            </section>}
            {!screening && !issue && (editing.note.trim() || noteOpen === editing.id
              ? <label>备注<textarea rows={2} value={editing.note} disabled={working || disabled || optimistic.size > 0} onChange={event => update({note:event.target.value})}/></label>
              : <button type="button" className="ghost review-add-note" onClick={()=>setNoteOpen(editing.id)}><Plus size={14}/>添加备注</button>)}
            {!screening && <details className="issue-card review-original" key={editing.id}><summary>原始信息与 AI 意见
              {hasReviewReasons && <span className="review-info-badge">有疑点</span>}
              {opinionCount > 0 && <span className="review-info-badge">{opinionCount} 条 AI 意见</span>}
            </summary>
              <div className="review-original-body">
              {cue?.human_reasons?.filter(reason=>!reason.startsWith('本条备注：') &&
                !suggestions.some(item=>reason.startsWith('本地音频检测：'+item.reason+'：'))).map((reason,index)=><p className="review-reason" key={index}>{reason}</p>)}
              {suggestions.map(item => <div className="timing-suggestion" key={item.field}>
                <div><p>{item.reason}</p><span className="review-mono">{timecode(item.from)} → {timecode(item.to)}</span></div>
                {!item.applied && <button disabled={working || timingError} onClick={()=>previewTimingSuggestion(item)}>试听建议时间</button>}
                <button disabled={item.applied || working || disabled || timingError} onClick={() => void applyTimingSuggestion(item)}>
                  {item.applied ? <><Check size={14}/>已应用</> : item.field === 'start_ms' ? '应用建议入点' : '应用建议出点'}
                </button>
                {!item.applied && item.field === 'start_ms' && cue && <button disabled={!canApprove || Boolean(editor)}
                  onClick={()=>void perform('edit',{ids:[cue.id],action:'approve',values:{onset_target:item.to}},()=>advanceIssue(cue.id))}>采纳并通过</button>}
              </div>)}
              <dl>
                <dt>原台词</dt><dd>{issue?.script_text || source?.script_excerpt || '—'}</dd>
                <dt>机器识别</dt><dd>{issue?.evidence_text || issue?.recognized || (!issue?.script_text ? issue?.text : undefined) || source?.asr_text || '—'}</dd>
                <dt>出处</dt><dd>{place ? place.reference_name + ' · 提取行 ' + place.line : '—'}</dd>
                {cue && <><dt>原始字幕</dt><dd>{cue.original.text || '—'}</dd></>}
              </dl>
              {cue?.deleted_prefix && range && <button onClick={()=>playback.current?.audition(cue.deleted_prefix!.start_ms,range.end)}>试听含删去的开头</button>}
              {cue && source?.script_status === 'context_candidate' && source.script_excerpt &&
                <button disabled={disabled || working || Boolean(cue.draft) || Boolean(editor) || (cue.status === 'approved' && !cue.deleted_prefix)}
                  onClick={()=>update({text:source.script_excerpt!})}>用对照台词作草稿</button>}
              {cue?.opinions?.map((opinion,index) => {
                const proposal = opinion.suggestion;
                const baseline = opinion.baseline;
                const usable = !editor && (opinion.origin !== 'api_review' || (cue.status !== 'approved' && !cue.draft &&
                  baseline?.text === cue.accepted.text && baseline?.start_ms === cue.accepted.start_ms && baseline?.end_ms === cue.accepted.end_ms));
                return <div key={index}>
                <p>{opinion.origin === 'api_review' ? 'AI 接口复查' : '外部 AI 意见'} · {opinion.reason || '无附加说明'}</p>
                {proposal?.text && <p>建议文字 · {proposal.text}</p>}
                {proposal && <button disabled={working || disabled || !usable}
                  onClick={()=>void perform('edit',{ids:[cue.id],action:'draft',values:proposal})}>采用为草稿</button>}
                {opinion.layout_suggestion && project.mode === 'generation' ? <button disabled={working || disabled || Boolean(cue.draft) || Boolean(editor)}
                  onClick={() => void perform('subtitle-layout',{id:cue.id,action:'resegment',values:{opinion:index}})}>采用 AI 断句建议</button> : null}
              </div>;})}
              </div>
            </details>}
          </>}
          {error && <div className="review-reason error" role="alert"><CircleAlert size={15}/><span>{error}</span></div>}
        </div>
        <footer className="review-controls">
          {cue && <><div className="actions review-draft-actions">
            {deleteAvailable && <button type="button" className="ghost review-delete"
              disabled={!canDelete} title="删除此条（Del · Ctrl+Z 恢复）" onClick={deleteCurrent}>
              <Trash2 size={16}/>删除此条
            </button>}
            <button disabled={saving || working || !editor} onClick={() => void flush()}>{saving ? '正在保存' : error && editor ? '重试保存' : '保存草稿'}</button>
          </div>
            {!deleting && <button className="primary" disabled={!canApprove} title="通过此条（Ctrl+Enter）" onClick={approve}><Check size={16}/>通过此条</button>}</>}
          {issue && <><button disabled={working || disabled} title="适用于杂音或画面已自带字幕的片段" onClick={() => setChoice(issue.id)}>确认不出字幕</button>
            <button className="primary" disabled={!canAdopt} title="采纳为字幕（Ctrl+Enter）" onClick={adoptIssue}><Plus size={16}/>采纳为字幕</button></>}
          {!screening && !selected && ![...blockers.values()].some(group=>problemInEpisode(group[0],episode,episodes)) &&
            <button onClick={openExport}><ArrowDownToLine size={16}/>前往导出</button>}
        </footer>
      </aside>
    </div>
    {notice && <p role="status" className="review-operation-notice">{notice}</p>}
    {(!screening || (bookmark && (!hasVideo || videoHost))) && <ReviewWave resumeMs={bookmark?.ms} project={project.project_id} target={range} episode={selectedMedia} neighbors={neighbors}
      openNeighbor={item => { if (entries.has(item.id)) viewNeighbor(item); }}
      clips={clips}
      openClip={viewNeighbor} wrapClip={(id,trigger)=>entryMenu(id,trigger,true)} addGap={addGap}
      previousEnd={previousEnd} nextStart={nextStart}
      playback={playback} apply={editing ? setBoundary : undefined} boundaryDisabled={disabled || working || deleting || optimistic.size > 0} preview={selection?.preview}
      onBoundaryPreview={setBoundaryPreview}
      videoHost={(screening || videoOpen) && hasVideo ? videoHost : null} captions={captions}
      onUserPause={()=>stopListening('已暂停，连续听改已停止')} continuous={screening} episodeId={mediaEpisode} onCursor={screening ? followCursor : undefined}
      extraControls={screening ? <button className="primary" disabled={working || saving} onClick={openExport}><ArrowDownToLine size={16}/>前往导出</button> : undefined}
      draftCaption={editing ? editing.text : undefined}/>}
    <Dialog.Root open={prompt && complete} onOpenChange={setPrompt}>
      <Dialog.Portal><Dialog.Overlay className="overlay"/><Dialog.Content className="dialog">
        <Dialog.Title>本轮 {scope.length} 集具体疑点已处理</Dialog.Title>
        <Dialog.Description>第 {scope.join('、')} 集已通过当前检查。可开始整集审片，也可留在听改继续检查。</Dialog.Description>
        <div className="actions"><Dialog.Close asChild><button>留在听改</button></Dialog.Close>
          <button className="primary" onClick={()=>{setPrompt(false);openScreening();}}>去审片</button></div>
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>
    <Dialog.Root open={bulkDelete} onOpenChange={open=>{if(!working)setBulkDelete(open);}}>
      <Dialog.Portal><Dialog.Overlay className="overlay"/><Dialog.Content className="dialog">
        <Dialog.Title>删除所选 {bulkIds.length} 条字幕</Dialog.Title>
        <Dialog.Description>会从 SRT 中移除整条字幕，删除后可撤销。</Dialog.Description>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions"><Dialog.Close asChild><button disabled={working}>取消</button></Dialog.Close>
          <button disabled={working || !bulkIds.length} onClick={()=>applyBulk('delete')}>确认删除</button></div>
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>
    <Dialog.Root open={Boolean(split)} onOpenChange={open=>{if(!open&&!working)setSplit(null);}}>
      <Dialog.Portal><Dialog.Overlay className="overlay"/><Dialog.Content className="dialog">
        <Dialog.Title asChild><h2>拆分字幕</h2></Dialog.Title>
        <Dialog.Description>在当前字幕的时间范围内设置切点。拆分后的两段会留在待确认中，可撤销。</Dialog.Description>
        {split && <>
          <label>前半句<textarea value={split.left} onChange={event => setSplit({...split,left:event.target.value})}/></label>
          <label>后半句<textarea value={split.right} onChange={event => setSplit({...split,right:event.target.value})}/></label>
          <label>切点<input value={split.time} onChange={event => setSplit({...split,time:event.target.value})}/></label>
        </>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions"><Dialog.Close asChild><button disabled={working}>取消</button></Dialog.Close>
          <button className="primary" disabled={working || !split?.left.trim() || !split?.right.trim() || parseTime(split.time) === null} onClick={saveSplit}>确认拆分</button></div>
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>
    <Dialog.Root open={Boolean(choice)} onOpenChange={open=>{if(!open&&!working)setChoice(null);}}>
      <Dialog.Portal><Dialog.Overlay className="overlay"/><Dialog.Content className="dialog">
        <Dialog.Title asChild><h2>{linkedIssue ? '确认疑点已处理' : '确认不出字幕'}</h2></Dialog.Title>
        <Dialog.Description>{linkedIssue ? '请根据试听和核对结果确认。此操作会关闭这条疑点，可以撤销。' :
          '适用于杂音或画面已自带字幕的片段。确认后可撤销。'}</Dialog.Description>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions"><Dialog.Close asChild><button disabled={working}>返回试听</button></Dialog.Close>
          <button className="primary" disabled={working} onClick={ignoreIssue}>{linkedIssue ? '确认疑点已处理' : '确认不出字幕'}</button></div>
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>
  </main>;
}
