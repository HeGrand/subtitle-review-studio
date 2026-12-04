import { useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement, Ref } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDownToLine, ArrowLeft, Check, CircleAlert, Headphones, Plus, Redo2, Scissors, Trash2, Undo2, Video } from 'lucide-react';
import { compareEpisodes } from './api';
import type { Cue, Issue, Project, TimingSuggestion } from './api';
import type { ExportProblem } from './ExportPage';
import { groupDeliveryProblems, problemInEpisode } from './delivery';
import { ToolsMenu } from './ToolsMenu';
import { ReviewContextMenu } from './ReviewContextMenu';
import type { Tool } from './ToolsMenu';
import { parseTime, ReviewWave, timecode } from './ReviewWave';
import type { Boundary, NeighborRange, Playback, Range } from './ReviewWave';

type Entry = Range & {kind: 'cue' | 'issue'; text: string; status: string; number?: number};
type Editor = {id: string; kind: 'cue' | 'issue'; text: string; start: string; end: string; note: string};
type Filter = 'pending' | 'all' | 'issues' | 'approved' | 'deleted' | 'term' | 'incomplete' | 'candidate' | 'text_clear' | 'correction' | 'ai_corrected';
type ReturnPoint = {id: string; episode: string; filter: Filter; query: string; kind: string};
export type ReviewGuard = {flush: () => Promise<boolean>; unsaved: () => boolean; episode: () => string};
export type ReviewSaveStatus = 'saved' | 'pending' | 'saving' | 'failed';
type Mutation = {result: unknown; project: Project};
const minimumAvoidanceMs = 300;
const issueText = (item: Issue) => item.script_text || item.evidence_text || item.text || item.recognized || '';
const cueRow = (cue: Cue) => cue.current ?? cue.draft ?? cue.accepted;
const snapshotEditor = (cue: Cue): Editor => ({
  id:cue.id, kind:'cue', text:cueRow(cue).text, start:cue.draft_time_inputs?.start ?? timecode(cueRow(cue).start_ms),
  end:cue.draft_time_inputs?.end ?? timecode(cueRow(cue).end_ms), note:cue.note ?? '',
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

export function ReviewPage({project, initialEpisode, repairTarget, guard, write, disabled, openTool, openExport, repair, modalOpen, onSaveStatus}: {
  project: Project; initialEpisode: string; repairTarget?: ExportProblem; guard: Ref<ReviewGuard>;
  write: (route: string, body: object) => Promise<Mutation>;
  disabled: boolean; openTool: (tool: Tool, episode: string, cueId?: string) => void; openExport: () => void; modalOpen: boolean;
  repair: (problem: ExportProblem) => void;
  onSaveStatus: (status: ReviewSaveStatus) => void;
}) {
  const episodes = useMemo(() => Object.keys(project.episodes).sort(compareEpisodes), [project.episodes]);
  const targetId = repairTarget?.cue_id ?? repairTarget?.issue_id;
  const [episode, setEpisode] = useState(() => {
    const ep = repairTarget?.episode ?? initialEpisode;
    return episodes.includes(ep) ? ep : '';
  });
  const [filter, setFilter] = useState<Filter>(() => repairTarget?.cue_id ? 'all' : repairTarget?.issue_id ? 'issues' : 'pending');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const [selection, setSelection] = useState<{id: string; preview?: number} | null>(() => targetId ? {id:targetId} : null);
  const [returnPoint, setReturnPoint] = useState<ReturnPoint | null>(null);
  const [videoOpen, setVideoOpen] = useState(false);
  const [videoHost, setVideoHost] = useState<HTMLDivElement | null>(null);
  const previewSequence = useRef(0);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [boundaryPreview, setBoundaryPreview] = useState<{id:string; which:Boundary; ms:number} | null>(null);
  const [avoidPreview, setAvoidPreview] = useState<Range | null>(null);
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [choice, setChoice] = useState<string | null>(null);
  const [split, setSplit] = useState<{left:string; right:string; time:string} | null>(null);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(()=>setNotice(''),4200);
    return () => window.clearTimeout(timer);
  },[notice]);
  const [bulk, setBulk] = useState<string[] | null>(null);
  const [bulkDelete, setBulkDelete] = useState(false);
  const bulkAnchor = useRef<string>(undefined);
  const draftField = useRef<HTMLTextAreaElement>(null);
  const focusDraft = useRef<string | null>(null);
  const dirty = useRef<Editor | null>(null);
  const saveFlight = useRef<Promise<boolean> | null>(null);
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
        status:'待试听',start:valid ? start : item.start_ms,end:valid ? end : item.end_ms});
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
    if (returnPoint && item.id === selection?.id) return true;
    const cue = cuesById.get(item.id);
    if (kind && !kindsByEntry.get(item.id)?.has(kind)) return false;
    if ((episode && item.episode !== episode && !(item.kind === 'issue' && !episodes.includes(item.episode))) ||
        (query.trim() && ![item.text,cue?.note ?? '', '#' + (item.number ?? '')]
      .join(' ').toLowerCase().includes(query.trim().toLowerCase()))) return false;
    if (filter === 'issues') return item.kind === 'issue';
    if (filter === 'all') return item.kind === 'cue';
    if (filter === 'approved') return cue?.status === 'approved' && !cue.draft;
    if (filter === 'deleted') return Boolean(cue && cueRow(cue).deleted);
    if (filter !== 'pending') return cue?.category === filter;
    return blockers.has(item.id);
  }).sort((a,b)=>compareEpisodes(a.episode ?? '',b.episode ?? '')||orderEntries(a,b)),[entries,cuesById,episode,episodes,query,filter,kind,kindsByEntry,returnPoint,selection?.id,blockers]);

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
  const selectedMedia = selected ? project.episodes[selected.episode] : undefined;
  const hasVideo = /\.(mp4|mkv|mov|avi|webm)$/i.test(selectedMedia?.media ?? '');
  const captions = useMemo(() => videoOpen && hasVideo && selected
    ? [...entries.values()].filter(item => item.episode === selected.episode && item.kind === 'cue')
    : [], [entries,selected?.episode,videoOpen,hasVideo]);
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
  const visibleCues = visible.filter(item => item.kind === 'cue' && !cueRow(cuesById.get(item.id)!).deleted);
  const bulkIds = visibleCues.filter(item => bulk?.includes(item.id)).map(item => item.id);
  useEffect(() => { if (activeIndex >= 0) virtual.scrollToIndex(activeIndex,{align:'auto'}); },[activeIndex,virtual]);
  useEffect(() => { if (targetId) list.current?.focus({preventScroll:true}); },[targetId]);
  useEffect(() => {
    onSaveStatus(saving || working ? 'saving' : editor ? (error ? 'failed' : 'pending') : 'saved');
  },[editor,saving,working,error,onSaveStatus]);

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
            await write('edit',{ids:[item.id],action:'editor',values:{text:item.text,start_input:item.start,end_input:item.end,note:item.note}});
          }
          if (dirty.current === item) {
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
  useImperativeHandle(guard,()=>({
    flush: async () => {
      if (inAction.current) { setError('正在写入此次操作，请稍后再试。'); return false; }
      if (!await flush()) return false;
      playback.current?.pause();
      return true;
    },
    unsaved: () => Boolean(dirty.current || inAction.current),
    episode: () => selected?.episode ?? episode,
  }));
  async function change(action: () => void) {
    if (inAction.current || modalOpen || choice) return;
    const ticket = ++transition.current;
    playback.current?.pause();
    if (await flush() && ticket === transition.current && !inAction.current) {
      activeBoundary.current = 'start';
      action();
    }
  }
  function select(item: Entry, audition = true) {
    if (inAction.current || modalOpen || choice) return;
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
  function changeFilter(action: () => void) {
    void change(() => {
      action();
      setReturnPoint(null);
      setSelection(null);
    });
  }
  function update(patch: Partial<Editor>) {
    if (!editing || inAction.current || disabled) return;
    focusDraft.current = null;
    const next = {...(dirty.current?.id === editing.id ? dirty.current : editing),...patch};
    if (!selection || selection.id !== editing.id) setSelection({id:editing.id});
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
  async function perform(route: string, body: object, done?: (data:Mutation) => void) {
    if (inAction.current || disabled) return;
    ++transition.current;
    inAction.current = true; setWorking(true);
    try {
      if (!await flush()) return;
      const next = await write(route,body);
      setError(''); done?.(next);
    } catch (failure) { setError((failure as Error).message); }
    finally { inAction.current = false; setWorking(false); }
  }
  function approve() {
    if (deleting) { deleteCurrent(); return; }
    if (!canApprove || !cue) return;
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
    if (item.id === selected.id || item.id === returnPoint?.id ||
        (!returnPoint && filter === 'all' && visible.some(row => row.id === item.id))) {
      select(entry,audition);
      return;
    }
    const origin = {id:selected.id,episode,filter,query,kind};
    void change(() => {
      setReturnPoint(previous => previous ?? origin);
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
    if (route === 'undo' ? !project.can_undo && dirty.current?.kind !== 'cue' : !project.can_redo || dirty.current) return;
    void perform(route,{},({project: updated}) => {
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
    });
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
    void perform('resolve',{id:item.id,kind:'issue',resolved:true,note:linkedIssue ? '人工确认已处理此疑点' : '人工确认不出字幕'},() => {
      setChoice(null);
      if (!linkedIssue) advanceIssue(item.id);
    });
  }
  const canAdopt = Boolean(issue && editing?.text.trim() && !timingError && !blockingOverlap && !disabled && !working);
  function adoptIssue() {
    if (!canAdopt || !issue || !editing || start === null || end === null) return;
    playback.current?.pause();
    void perform('add-cue',{episode:issue.episode,issue_id:issue.id,approve:true,
      row:{text:editing.text.trim(),start_ms:start,end_ms:end}},() => advanceIssue(issue.id));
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
    const at = visibleCues.findIndex(row => row.id === id);
    if (at === -1) return;
    const anchor = visibleCues.findIndex(row => row.id === bulkAnchor.current);
    setBulk(previous => shift && anchor !== -1
      ? [...new Set([...(previous ?? []),...visibleCues.slice(Math.min(at,anchor),Math.max(at,anchor)+1).map(row=>row.id)])]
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
      setReturnPoint(previous => previous ?? origin);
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
      if (element?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]')) {
        if (element === draftField.current && focusDraft.current === cue?.id && !dirty.current &&
            (event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'z') {
          event.preventDefault();
          if (!event.repeat) useHistory('undo');
        }
        return;
      }
      if (event.altKey || event.shiftKey) return;
      if (event.key === 'Delete' && !event.ctrlKey && !event.metaKey) {
        if (canDelete) {event.preventDefault();if (!event.repeat) deleteCurrent();}
        return;
      }
      if (event.ctrlKey || event.metaKey) {
        const key = event.key.toLowerCase();
        if (key === 'a' && element?.closest('.review-list-scroll')) {
          event.preventDefault();setBulk(visibleCues.map(item => item.id));return;
        }
        if (!['z','y','s','b','enter'].includes(key)) return;
        event.preventDefault();
        if (event.repeat) return;
        if (key === 's') void flush();
        else if (key === 'b') beginSplit();
        else if (key === 'enter') { if (issue) adoptIssue(); else approve(); }
        else useHistory(key === 'z' ? 'undo' : 'redo');
      } else if (event.code === 'Space' && (!element?.closest?.('button,a') || element.closest('.real-review'))) {
        event.preventDefault(); if (!event.repeat) playback.current?.toggle();
      } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        const next = activeIndex < 0 ? 0 : activeIndex + (event.key === 'ArrowUp' ? -1 : 1);
        const target = visible[next];
        if (target) {event.preventDefault();select(target);}
      } else if (editing && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault();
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
  return <main className="real-review">
    <div className="review-grid">
      <aside className="review-episodes" aria-label="听改集数">
        <h2>集数</h2>
        <div>{['',...episodes].map(ep => <button key={ep} aria-pressed={episode === ep} onClick={() => changeFilter(() => setEpisode(ep))}>
          {ep ? '第 ' + ep + ' 集' : '全部集数'}{ep && <span>{counts.get(ep) || 0}</span>}
        </button>)}</div>
        <label>听改集数<select value={episode} onChange={event => {const ep = event.target.value;changeFilter(() => setEpisode(ep));}}>
          <option value="">全部集数</option>{episodes.map(ep => <option key={ep} value={ep}>第 {ep} 集</option>)}</select></label>
      </aside>
      <section className="review-list" aria-label="字幕与疑点">
        <div className="review-list-top"><div className="section-heading"><h1>听改</h1><div className="actions">
          {repairTarget && <button className="return-export" disabled={working || saving} onClick={openExport}><ArrowLeft size={15}/>返回导出</button>}
          <ToolsMenu label="更多听改工具" picks={tools} disabled={working || disabled} onPick={tool=>openTool(tool,selectedEpisode,cue?.id)}
            extra={{label:'本集一键贴合短空隙',disabled:!selectedEpisode,select:()=>void perform('review-short-gaps',
              {episode:selectedEpisode},({result})=>setNotice(Number(result) ? '已贴合 '+result+' 处短空隙，可撤销。' : '本集没有可贴合的短空隙。'))}}/>
        </div></div>
          {repairTarget && !selected && <p className="review-reason" role="status">此条目已处理或无法定位，可返回导出重新检查。</p>}
          <div className="review-filter"><label>状态<select aria-label="字幕状态" value={filter} onChange={event => {
            const next = event.target.value as Filter; changeFilter(() => setFilter(next));
          }}><option value="pending">具体疑点 / 草稿</option><option value="all">全部字幕</option><option value="issues">未匹配片段</option><option value="approved">已通过</option>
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
            setQuery(event.target.value);setReturnPoint(null);
          }} placeholder="文字、备注或序号"/></label>
            <button disabled={disabled || working} aria-pressed={bulk !== null} onClick={() => setBulk(bulk === null ? [] : null)}>批量处理</button>
          </div>
          {bulk !== null && <div className="actions review-bulk"><span>已选 {bulkIds.length} 条</span>
              <button disabled={!visibleCues.length} onClick={() => setBulk(visibleCues.map(row => row.id))}>全选当前列表</button>
              <button disabled={!visibleCues.length} onClick={() => setBulk(visibleCues.filter(row=>blockers.has(row.id)).map(row=>row.id))}>全选当前待审</button>
              <button disabled={!bulkIds.length || working || disabled} onClick={() => applyBulk('approve')}>通过所选</button>
              <button disabled={!bulkIds.length || working || disabled} onClick={() => applyBulk('certain')}>采用确定文字建议</button>
              <button disabled={!bulkIds.length || working || disabled} onClick={() => setBulkDelete(true)}>删除所选</button>
          </div>}
        </div>
        {filter === 'pending' && projectBlockers.length > 0 && <div className="review-project-blockers">
          {projectBlockers.map(problem=><div className="review-project-blocker" key={problem.task_id ?? problem.message}>
            <span>{problem.message}</span>
            {problem.code !== 'scope' && <button disabled={disabled || working} onClick={()=>void change(()=>repair(problem))}>
              {problem.code === 'generation' ? '去生成' : '去处理'}</button>}
          </div>)}</div>}
        <div className="review-list-head"><span>集数 / 时间</span><span>字幕</span><span>状态</span></div>
        <div className="review-list-scroll" ref={list} role="listbox" tabIndex={0} aria-label="字幕列表"
          aria-activedescendant={virtual.getVirtualItems().some(item => item.index === activeIndex) ? 'cue-'+selected?.id : undefined}>
          {!visible.length && !(filter === 'pending' && projectBlockers.length) && <p className="review-empty">当前筛选没有字幕或疑点。</p>}
          <div style={{height:virtual.getTotalSize(),position:'relative'}}>{virtual.getVirtualItems().map(item => {
            const row = visible[item.index];
            return entryMenu(row.id,<div ref={virtual.measureElement} data-index={item.index} id={'cue-'+row.id} role="option" aria-selected={row.id === selected?.id} data-bulk={bulk?.includes(row.id)}
              aria-posinset={item.index+1} aria-setsize={visible.length} className="review-row" style={{transform:'translateY('+item.start+'px)'}}
              onClick={event => {list.current?.focus({preventScroll:true});
                if (event.ctrlKey || event.metaKey || event.shiftKey || (bulk !== null && row.kind === 'cue' && row.id !== returnPoint?.id)) toggleBulk(row.id,event.shiftKey);
                else select(row);}}>
              <span className="review-mono">{row.episode}{row.number ? ' / '+row.number : ''}<br/>{timecode(row.start)}</span><span>{row.text}</span><small>{row.status}</small>
            </div>);
          })}</div>
        </div>
      </section>
      <aside className="review-inspector" aria-label="试听与修订">
        <div className="section-heading"><div><h2>试听与修订</h2><p>{selected ? '第 '+selected.episode+' 集 · '+(selected.kind === 'issue' ? '未匹配片段' : '#'+(selected.number ?? '新增')) : '请选择字幕或片段'}</p></div>
          <div className="actions"><button className="icon" title="撤销（Ctrl+Z）" aria-label="撤销" disabled={working || disabled || (!project.can_undo && editor?.kind !== 'cue')} onClick={() => useHistory('undo')}><Undo2 size={17}/></button>
            <button className="icon" title="重做（Ctrl+Y）" aria-label="重做" disabled={working || disabled || !project.can_redo || Boolean(editor)} onClick={() => useHistory('redo')}><Redo2 size={17}/></button></div></div>
        {returnPoint && <div className="review-return">
          <div><strong>正在临时调整 {selected?.number ? '#' + selected.number : '相邻字幕'}</strong>
            <p>试听后可通过此条，或保留草稿再返回。</p></div>
          <button disabled={working} onClick={()=>returnToOrigin()}><ArrowLeft size={15}/>改完返回原条目</button>
        </div>}
        {hasVideo && <div className="review-preview-toggle"><button aria-pressed={videoOpen} onClick={() => {
          playback.current?.pause(); setVideoOpen(!videoOpen);
        }}><Video size={16}/>原视频 + 字幕</button></div>}
        <div className="review-video-host" ref={setVideoHost} hidden={!videoOpen || !hasVideo}/>
        <div className="review-edit">
          {cueBlockers?.some(problem=>!problem.issue_id) && <section className="issue-card" aria-label="交付阻塞原因">
            <h3>交付阻塞原因</h3>
            {cueBlockers.filter(problem=>!problem.issue_id).map(problem=><p key={problem.message}>{problem.message}</p>)}
          </section>}
          {linkedIssue && !linkedIssue.resolved && <section className="issue-card" aria-label="交付待处理疑点">
            <h3>{linkedIssue.kind ?? '交付待处理疑点'}</h3>
            <p>{linkedIssue.message || repairTarget?.message}</p>
            <button disabled={working || disabled} onClick={() => setChoice(linkedIssue.id)}>确认疑点已处理</button>
          </section>}
          {issue && <section className="issue-card" aria-label="未自动入轴原因">
            <div className="section-heading"><h3>未自动入轴原因</h3><button onClick={() => playback.current?.toggle()}><Headphones size={16}/>试听片段</button></div>
            <p>{unmatchedReason(issue)}</p>
          </section>}
          {editing && <>
            <div className="review-draft">
              <div className="section-heading"><label htmlFor="review-draft-text">{issue ? '候选台词' : '修订草稿'}</label>
                {cue && !deleting && <button disabled={!canSplit} title="拆分字幕（Ctrl+B）" onClick={beginSplit}><Scissors size={14}/>拆分字幕</button>}</div>
              <textarea id="review-draft-text" ref={draftField} value={editing.text} disabled={working || disabled} onChange={event => update({text:event.target.value})}/>
              <output className={Array.from(editing.text).length > 44 ? 'draft-length exceeds' : 'draft-length'}>{Array.from(editing.text).length} / 44</output>
            </div>
            <div className="review-time-fields">{(['start','end'] as const).map(which => {
              const label = (issue ? '候选' : '') + (which === 'start' ? '入点' : '出点');
              const join = joinInfo(which);
              return <label key={which}>{label}
              <input aria-label={label} className="review-mono" value={avoiding ? timecode(avoiding[which]) : dragging?.which === which ? timecode(dragging.ms) : editing[which]} disabled={working || disabled}
                title="↑ 延后 0.05 秒，↓ 提前 0.05 秒" onKeyDown={event=>nudgeTimeField(event,which)}
                onFocus={() => {activeBoundary.current=which;}} onChange={event => update({[which]:event.target.value})}/>
                <span className="join-boundary" title={join.reason || (join.target === undefined ? undefined : timecode(join.target))}>
                  <button type="button" disabled={working || disabled || Boolean(dragging) || Boolean(join.reason)}
                    onClick={() => void joinBoundary(which)}>{which === 'start' ? '接上条出点' : '接下条入点'}</button>
                </span>
            </label>;})}</div>
            {suggestions.map(item => <div className="timing-suggestion" key={item.field}>
              <div><p>{item.reason}</p><span className="review-mono">{timecode(item.from)} → {timecode(item.to)}</span></div>
              {!item.applied && <button disabled={working || timingError} onClick={()=>previewTimingSuggestion(item)}>试听建议时间</button>}
              <button disabled={item.applied || working || disabled || timingError} onClick={() => void applyTimingSuggestion(item)}>
                {item.applied ? <><Check size={14}/>已应用</> : item.field === 'start_ms' ? '应用建议入点' : '应用建议出点'}
              </button>
              {!item.applied && item.field === 'start_ms' && cue && <button disabled={!canApprove || Boolean(editor)}
                onClick={()=>void perform('edit',{ids:[cue.id],action:'approve',values:{onset_target:item.to}},()=>advanceIssue(cue.id))}>采纳并通过</button>}
            </div>)}
            {timingError && <p className="review-reason" role="status">请检查时间格式，出点须晚于入点且位于片长内。</p>}
            {overlap.length > 0 && <section className="review-overlap" aria-label="时间重叠">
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
            {!issue && <label>备注<textarea rows={2} value={editing.note} disabled={working || disabled} onChange={event => update({note:event.target.value})}/></label>}
            <details className="issue-card review-original" key={editing.id}><summary>原始信息与 AI 意见
              {hasReviewReasons && <span className="review-info-badge">有疑点</span>}
              {opinionCount > 0 && <span className="review-info-badge">{opinionCount} 条 AI 意见</span>}
            </summary>
              <div className="review-original-body">
              {cue?.human_reasons?.map((reason,index)=><p className="review-reason" key={index}>{reason}</p>)}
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
            </details>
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
          {!selected && ![...blockers.values()].some(group=>problemInEpisode(group[0],episode,episodes)) &&
            <button onClick={openExport}><ArrowDownToLine size={16}/>前往导出</button>}
        </footer>
      </aside>
    </div>
    {notice && <p role="status" className="review-operation-notice">{notice}</p>}
    <ReviewWave project={project.project_id} target={range} episode={selectedMedia} neighbors={neighbors}
      openNeighbor={item => { if (entries.has(item.id)) viewNeighbor(item); }}
      clips={[...entries.values()].filter(item => item.episode === selected?.episode)}
      openClip={viewNeighbor} wrapClip={(id,trigger)=>entryMenu(id,trigger,true)} addGap={addGap}
      previousEnd={previousEnd} nextStart={nextStart}
      playback={playback} apply={editing ? setBoundary : undefined} boundaryDisabled={disabled || working || deleting} preview={selection?.preview}
      onBoundaryPreview={setBoundaryPreview}
      videoHost={videoOpen && hasVideo ? videoHost : null} captions={captions}
      draftCaption={editing ? editing.text : undefined}/>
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
