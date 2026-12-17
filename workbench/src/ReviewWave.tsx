import { bindings } from './Bindings';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MutableRefObject, ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { AudioLines, Magnet, Pause, Play, Plus, Repeat2 } from 'lucide-react';
import { mediaSource, request } from './api';
import type { Episode } from './api';
import { ReviewContextMenu } from './ReviewContextMenu';

export type Boundary = 'start' | 'end';
export type Playback = {toggle: () => void; pause: () => void; time: () => number; seekTo: (ms:number) => void; audition: (start:number,end:number) => void};
export type Range = {id: string; episode: string; start: number; end: number};
export type NeighborRange = Range & {label: string; saved: boolean; clickable: boolean};
type Clip = Range & {text: string; kind: 'cue' | 'issue'};
type Peaks = {peaks: number[]; resolution_ms?: number};
type BoundaryDrag = {id:string; which:Boundary; ms:number; original:number; opposite:number; from:number; to:number; offset:number;
  cursor:number; raw?:number; snapped?:number};
const magnetSetting = 'subtitle-workbench-wave-magnet';
const snapDistancePx = 9;
export function timecode(value: number) {
  const ms = Math.max(0, Math.round(value));
  const parts = [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60];
  return parts.map(part => String(part).padStart(2, '0')).join(':') + ',' + String(ms % 1000).padStart(3, '0');
}
export function parseTime(raw: string) {
  const match = /^(\d{2,}):([0-5]\d):([0-5]\d)[,.](\d{3})$/.exec(raw.trim());
  if (!match) return null;
  const [, hours, minutes, seconds, ms] = match.map(Number);
  const value = ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
  return Number.isSafeInteger(value) ? value : null;
}

export function ReviewWave({project, episode, target, playback, apply, boundaryDisabled, preview, videoHost, captions, draftCaption,
  onBoundaryPreview, neighbors, openNeighbor, previousEnd, nextStart, clips, openClip, wrapClip, addGap,
  continuous, episodeId, onCursor, extraControls, onUserPause, resumeMs}: {
  project: string; episode?: Episode; target?: Range; playback: MutableRefObject<Playback | null>;
  apply?: (which: Boundary, ms: number) => void; boundaryDisabled: boolean; preview?: number; videoHost: HTMLDivElement | null;
  captions: (Range & {text:string})[]; draftCaption?: string;
  neighbors: NeighborRange[];
  openNeighbor: (item: NeighborRange) => void;
  clips: Clip[]; openClip: (item: Clip) => void; addGap: (start: number, end: number) => void;
  wrapClip: (id: string, trigger: ReactElement) => ReactElement;
  previousEnd?: number; nextStart?: number;
  resumeMs?:number; onUserPause?:()=>void; continuous?: boolean; episodeId?: string; onCursor?: (ms:number) => void; extraControls?: ReactElement;
  onBoundaryPreview: (value: {id:string; which:Boundary; ms:number} | null) => void;
}) {
  const media = useRef<HTMLMediaElement | null>(null);
  const attachMedia = useCallback((value: HTMLMediaElement | null) => {
    if (media.current !== value) {
      media.current?.pause();
      media.current = value;
    }
  }, []);
  const overlay = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const playhead = useRef<HTMLSpanElement>(null);
  const scrubTime = useRef<HTMLSpanElement>(null);
  const readout = useRef<HTMLSpanElement>(null);
  const seekSlider = useRef<HTMLDivElement>(null);
  const cursor = useRef(target?.start ?? 0);
  const gapMenuPoint = useRef<number>(undefined);
  const manualSeek = useRef(false);
  const lastPreview = useRef<number | undefined>(undefined);
  const plan = useRef<{repeat:boolean; end?:number} | null>(null);
  const scrub = useRef<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(false);
  const [rate, setRate] = useState(1);
  const [viewport, setViewport] = useState<{id:string; from:number; to:number}>();
  const [metadata, setMetadata] = useState<{key:string; duration:number}>();
  const [wave, setWave] = useState<{key:string; data?:Peaks; failed?:boolean}>();
  const waveCache = useRef(new Map<string, NonNullable<typeof wave>>());
  const [mediaError, setMediaError] = useState<{key:string; message:string}>();
  const [drag, setDrag] = useState<BoundaryDrag>();
  const dragRef = useRef<typeof drag>(undefined);
  const [magnet, setMagnet] = useState(() => {
    try {return localStorage.getItem(magnetSetting) !== 'off';} catch {return true;}
  });
  const magnetTouched = useRef(false);
  const [lastGuide, setLastGuide] = useState<{id:string; ms:number}>();
  const ep = episodeId ?? target?.episode ?? '';
  const video = Boolean(videoHost);
  const waveVersion = episode?.audio || episode?.media || '';
  const version = video ? (episode?.media ?? '') : waveVersion;
  const waveKey = JSON.stringify([project, ep, waveVersion]);
  const mediaKey = JSON.stringify([project, ep, version, video]);
  const mediaUrl = ep && version ? mediaSource(project, ep, version, video) : undefined;
  const duration = (metadata?.key === mediaKey ? metadata.duration : undefined) || episode?.duration_ms;
  const activeDrag = drag?.id === target?.id ? drag : undefined;
  const viewportId = continuous ? mediaKey : target?.id;
  const windowRange = viewport?.id === viewportId ? viewport : undefined;
  const from = activeDrag?.from ?? windowRange?.from ?? (continuous ? 0 : Math.max(0, (target?.start ?? 0) - 3000));
  const to = activeDrag?.to ?? windowRange?.to ?? (continuous
    ? Math.max(1,duration ?? clips.reduce((end,item)=>Math.max(end,item.end),0))
    : Math.max(from + 1, Math.min(duration ?? Infinity, (target?.end ?? from + 1) + 3000)));
  const width = to - from;
  const percent = (ms: number) => (ms - from) / width * 100;
  const range = target && activeDrag ? {...target, [activeDrag.which]:activeDrag.ms} : target;
  const guide = activeDrag ? activeDrag.snapped : lastGuide?.id === target?.id ? lastGuide?.ms : undefined;
  const visibleNeighbors = neighbors.filter(item => item.end > from && item.start < to && item.end > item.start);
  const sorted = clips.map(item => item.id === range?.id ? {...item,...range,text:draftCaption ?? item.text} : item)
    .filter(item => item.end > item.start).sort((a,b) => a.start-b.start || a.end-b.end);
  const gaps: {start:number;end:number}[] = [];
  let coveredUntil: number | undefined;
  for (const clip of sorted) {
    if (clip.kind === 'issue') continue;
    if (coveredUntil !== undefined && clip.start-coveredUntil >= 300 && clip.start > from && coveredUntil < to) {
      const start = coveredUntil, end = clip.start;
      if (!sorted.some(item => item.kind === 'issue' && item.start < end && item.end > start) &&
          !neighbors.some(item => item.saved && item.start < end && item.end > start)) gaps.push({start,end});
    }
    coveredUntil = Math.max(coveredUntil ?? 0,clip.end);
  }
  const visibleClips = sorted.filter(item => (item.kind === 'cue' || item.id === target?.id) && item.start < to && item.end > from);
  let previousClipEnd = 0;
  const hasStack = visibleClips.some(item => {
    const overlaps = item.start < previousClipEnd;
    previousClipEnd = Math.max(previousClipEnd,item.end);
    return overlaps;
  });
  const laneEnds: number[] = [];
  const ticks = Array.from({length:5},(_,index) => Math.round(from + index * width / 4));
  function bar(start: number, end: number) {
    const left = Math.max(0,percent(start)), right = Math.min(100,percent(end));
    return {left:left+'%',width:(right-left)+'%'};
  }
  useEffect(() => {
    const area = timeline.current;
    if (!viewportId || !area) return;
    const id = viewportId;
    function wheel(event: WheelEvent) {
      const keys=bindings();
      const mods=[event.ctrlKey && 'Ctrl',event.altKey && 'Alt',event.shiftKey && 'Shift'].filter(Boolean);
      const zoom=mods[0]===keys.zoom;
      if (dragRef.current || scrub.current !== null || mods.length>1 || event.metaKey ||
          document.querySelector('[role="dialog"],[role="menu"]') ||
          document.activeElement?.closest('textarea,input,select,[contenteditable=true]') ||
          (!zoom && mods[0]!==keys.pan && (mods.length || !event.deltaX))) return;
      event.preventDefault();
      const delta = (event.deltaX || event.deltaY) * (event.deltaMode === 1 ? 16 : 1);
      const limit = duration ?? to;
      const scale = zoom ? Math.exp(delta * .003) : 1;
      const span = Math.min(limit,Math.max(600,width * scale));
      const rect = timeline.current?.getBoundingClientRect();
      if (!rect) return;
      const anchor = Math.max(0,Math.min(1,(event.clientX-rect.left)/Math.max(1,rect.width)));
      const offset = zoom ? (width-span)*anchor : delta * width / Math.max(1,rect.width);
      const left = Math.round(Math.max(0,Math.min(limit-span,from+offset)));
      setViewport({id,from:left,to:Math.round(left+span)});
    }
    area.addEventListener('wheel',wheel,{passive:false});
    return () => area.removeEventListener('wheel',wheel);
  },[viewportId,from,to,width,duration]);
  const waveform = wave?.key === waveKey ? wave : waveCache.current.get(waveKey);

  useEffect(() => {
    if (!ep || !waveVersion || waveCache.current.has(waveKey)) return;
    const controller = new AbortController();
    const query = new URLSearchParams({project, episode:ep});
    request<Peaks>('waveform?' + query, undefined, controller.signal)
      .then(data => {
        if (controller.signal.aborted) return;
        const cache = waveCache.current;
        const loaded = {key:waveKey,data};
        cache.set(waveKey,loaded);
        if (cache.size > 4) cache.delete(cache.keys().next().value!);
        setWave(loaded);
      })
      .catch(() => { if (!controller.signal.aborted) setWave({key:waveKey,failed:true}); });
    return () => controller.abort();
  }, [project, ep, waveVersion, waveKey]);
  useEffect(() => {
    let mounted = true;
    void window.subtitleDesktop?.reviewMagnet?.().then(enabled => {
      if (mounted && !magnetTouched.current) setMagnet(enabled);
    }).catch(() => {});
    return () => {mounted = false;};
  }, []);
  useEffect(() => {
    if (!lastGuide) return;
    const timer = setTimeout(() => setLastGuide(undefined), 320);
    return () => clearTimeout(timer);
  }, [lastGuide]);
  useEffect(() => {
    if (!drag?.id) return;
    function altChanged(event: KeyboardEvent) {
      const current = dragRef.current;
      if (event.key === 'Alt' && current?.raw !== undefined) {
        event.preventDefault();
        moveBoundary(current,current.raw,event.type === 'keydown');
      }
    }
    window.addEventListener('keydown',altChanged);
    window.addEventListener('keyup',altChanged);
    return () => {
      window.removeEventListener('keydown',altChanged);
      window.removeEventListener('keyup',altChanged);
    };
  },[drag?.id,magnet,previousEnd,nextStart]);

  function position(ms: number) {
    const pos = percent(ms);
    if (playhead.current) {
      playhead.current.style.left = pos + '%';
      playhead.current.hidden = pos < 0 || pos > 100;
      playhead.current.dataset.edge = pos < 8 ? 'left' : pos > 92 ? 'right' : '';
    }
    if (scrubTime.current) scrubTime.current.textContent = timecode(ms);
    if (readout.current) readout.current.textContent = timecode(ms);
    seekSlider.current?.setAttribute('aria-valuenow',String(Math.max(from,Math.min(to,ms))));
    if (overlay.current) {
      const current = target && ms >= target.start && ms < target.end && draftCaption !== undefined
        ? draftCaption : captions.find(cue => !(cue.id === target?.id && draftCaption !== undefined) && cue.start <= ms && ms < cue.end)?.text ?? '';
      if (overlay.current.textContent !== current) overlay.current.textContent = current;
      overlay.current.hidden = !current;
    }
  }
  function seek(ms: number, manual = false) {
    cursor.current = Math.round(Math.max(0,Math.min(duration ?? Infinity,ms)));
    manualSeek.current = manual;
    const audio = media.current;
    if (audio && audio.readyState) audio.currentTime = cursor.current / 1000;
    position(cursor.current);
    onCursor?.(cursor.current);
  }
  function pause() { plan.current = null; media.current?.pause(); }
  function reveal(ms: number) {
    if (!continuous || !viewportId || !windowRange || !duration) return;
    const left = Math.max(0,Math.min(duration-width,Math.round(ms-width*.2)));
    if (left !== from) setViewport({id:viewportId,from:left,to:left+width});
  }
  function seekTo(ms: number) {
    seek(ms,true);
    if (cursor.current < from || cursor.current > to) reveal(cursor.current);
  }
  function play(once = false, interval?: {start:number; end:number}) {
    const audio = media.current;
    if (!audio || !mediaUrl || (!target && !continuous)) return;
    if (interval) seek(interval.start,true);
    else if (continuous && audio.ended) seek(0);
    else if (target && !continuous && (once || (!manualSeek.current && (cursor.current < target.start || cursor.current >= target.end)))) seek(target.start);
    plan.current = interval ? {end:interval.end,repeat:false} :
      !continuous && target && cursor.current >= target.start && cursor.current < target.end
        ? {repeat:!once && loop && !manualSeek.current} : null;
    void audio.play().catch(error => {
      if (audio === media.current && error.name !== 'AbortError') {
        setMediaError({key:mediaKey,message:video ? '原视频无法播放，请检查视频路径和编码。' : '无法开始试听，请检查媒体路径后重试。'});
      }
    });
  }
  function toggle() { if (media.current?.paused) play(); else {pause();onUserPause?.();} }
  function audition(start: number, end: number) {
    if (start < end) play(true,{start,end});
  }
  useLayoutEffect(() => {
    if (!continuous) return;
    pause();
    seek(resumeMs ?? 0);
  },[continuous,mediaKey]);
  useLayoutEffect(() => {
    if (continuous) return;
    pause();
    if (dragRef.current) { setDrag(undefined); dragRef.current = undefined; onBoundaryPreview(null); }
    seek(target?.start ?? 0);
    if (target && preview !== undefined && lastPreview.current !== preview) {
      lastPreview.current = preview;
      setLoop(false);
      play(true);
    }
  }, [continuous,project, ep, target?.id, preview]);
  useLayoutEffect(() => {
    position(cursor.current);
    onCursor?.(cursor.current);
  }, [mediaKey, captions, draftCaption, target?.start, target?.end, from, to]);
  useLayoutEffect(() => {
    playback.current = {toggle,pause,time:() => cursor.current,audition,seekTo};
    return () => { playback.current = null; };
  });
  useLayoutEffect(() => { if (media.current) media.current.playbackRate = rate; }, [mediaKey, rate]);
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      const audio = media.current;
      if (!audio || audio.paused) return;
      track(audio);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  });

  function track(audio: HTMLMediaElement) {
    if (audio !== media.current || audio.seeking || scrub.current !== null) return;
    const ms = Math.round(audio.currentTime * 1000);
    const active = plan.current;
    const stop = active && (active.end ?? target?.end);
    if (stop != null && !audio.paused && ms >= stop) {
      if (active?.repeat && loop && target) seek(target.start);
      else { pause(); seek(stop); }
      return;
    }
    cursor.current = ms;
    position(ms);
    onCursor?.(ms);
    if (!audio.paused && !dragRef.current && (ms < from || (ms >= to - width * .08 && to < (duration ?? to)))) reveal(ms);
  }

  useLayoutEffect(() => {
    const el = canvas.current;
    if (!el) return;
    function paint() {
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const scale = window.devicePixelRatio || 1;
      el.width = Math.round(rect.width * scale);
      el.height = Math.round(rect.height * scale);
      const ctx = el.getContext('2d');
      if (!ctx || !el.width) return;
      const style = getComputedStyle(el);
      const x = (ms:number) => (ms - from) / width * el.width;
      ctx.fillStyle = style.getPropertyValue('--wave-neighbor');
      for (const item of visibleNeighbors) {
        const left = Math.max(from,item.start), right = Math.min(to,item.end);
        ctx.fillRect(x(left),0,x(right)-x(left),el.height);
      }
      if (range && range.end > range.start) {
        ctx.fillStyle = style.getPropertyValue('--selected');
        ctx.fillRect(x(range.start),0,x(range.end)-x(range.start),el.height);
        ctx.fillStyle = style.getPropertyValue('--wave-conflict');
        const conflicts = visibleNeighbors.map(item => ({
          left:Math.max(from,range.start,item.start), right:Math.min(to,range.end,item.end),
        })).filter(overlap => overlap.right > overlap.left).sort((a,b) => a.left-b.left);
        let paintedUntil = from;
        for (const overlap of conflicts) {
          const left = Math.max(overlap.left,paintedUntil);
          if (left >= overlap.right) continue;
          ctx.fillRect(x(left),0,x(overlap.right)-x(left),el.height);
          paintedUntil = overlap.right;
        }
      }
      const peaks = waveform?.data?.peaks ?? [];
      const resolution = waveform?.data?.resolution_ms || 10;
      const bins = Math.max(1, Math.floor(rect.width / 2));
      for (let i = 0; i < bins && peaks.length; i++) {
        const ms = from + i / bins * width;
        if (ms >= peaks.length * resolution) break;
        const first = Math.floor(ms / resolution);
        const end = Math.min(peaks.length, Math.max(first+1, Math.ceil((ms + width / bins) / resolution)));
        let max = 0;
        for (let j=first;j<end;j++) max = Math.max(max, peaks[j]);
        const h = Math.max(scale, max * el.height * .92);
        ctx.fillStyle = style.getPropertyValue(range && ms >= range.start && ms <= range.end ? '--accent' : '--control');
        ctx.fillRect(i / bins * el.width, (el.height-h)/2, Math.max(scale, el.width / bins - scale), h);
      }
      position(cursor.current);
    }
    const observer = new ResizeObserver(paint);
    const theme = new MutationObserver(paint);
    observer.observe(el);
    theme.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
    paint();
    return () => { observer.disconnect(); theme.disconnect(); };
  }, [from, to, range?.start, range?.end, waveform, neighbors]);

  function point(clientX: number) {
    const rect = canvas.current?.getBoundingClientRect();
    return rect?.width ? Math.round(from + Math.max(0,Math.min(1,(clientX-rect.left)/rect.width))*width) : from;
  }
  const scrubEvents = {
    onPointerDown(event: React.PointerEvent<HTMLElement>) {
      if (event.button !== 0 || !mediaUrl || dragRef.current || scrub.current !== null) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      seekSlider.current?.focus({preventScroll:true});
      scrub.current = event.pointerId;
      if (timeline.current) timeline.current.dataset.scrubbing = 'true';
      pause();onUserPause?.();
      seek(point(event.clientX),true);
    },
    onPointerMove(event: React.PointerEvent<HTMLElement>) {
      if (scrub.current === event.pointerId) seek(point(event.clientX),true);
    },
    onPointerUp(event: React.PointerEvent<HTMLElement>) {
      if (scrub.current !== event.pointerId) return;
      seek(point(event.clientX),true);
      scrub.current = null;
      if (timeline.current) delete timeline.current.dataset.scrubbing;
    },
    onLostPointerCapture(event: React.PointerEvent<HTMLElement>) {
      if (scrub.current !== event.pointerId) return;
      scrub.current = null;
      if (timeline.current) delete timeline.current.dataset.scrubbing;
    },
  };
  function createGapDraft(gap: {start:number;end:number}, at: number) {
    if (boundaryDisabled) return;
    const short = gap.end-gap.start <= 3000;
    const start = short ? gap.start : Math.max(gap.start,Math.min(gap.end-300,at));
    addGap(start,short ? gap.end : Math.min(gap.end,start+2000));
  }
  function moveBoundary(current: BoundaryDrag, raw: number, bypass: boolean) {
    const isStart = current.which === 'start';
    const lo = isStart ? 0 : current.opposite + 1;
    const hi = isStart ? current.opposite - 1 : current.to;
    const cssWidth = canvas.current?.getBoundingClientRect().width ?? 0;
    let snapped: number | undefined;
    if (magnet && !bypass && cssWidth) {
      let distance = snapDistancePx;
      for (const at of [isStart ? previousEnd : nextStart,current.cursor]) {
        if (at === undefined || at < lo || at > hi || at < current.from || at > current.to ||
            (isStart && previousEnd !== undefined && at < previousEnd) ||
            (!isStart && nextStart !== undefined && at > nextStart)) continue;
        const px = Math.abs(at-raw)*cssWidth/(current.to-current.from);
        if (px > distance || (px === distance && snapped !== undefined)) continue;
        snapped = at; distance = px;
      }
    }
    const value = {...current,raw,snapped,ms:snapped ?? Math.max(lo,Math.min(hi,raw))};
    dragRef.current=value;setDrag(value);onBoundaryPreview(value);
  }
  const mediaProps = {
    ref:attachMedia, src:mediaUrl, preload:'auto',
    onPlay:(event: React.SyntheticEvent<HTMLMediaElement>) => { if (event.currentTarget === media.current) setPlaying(true); },
    onPause:(event: React.SyntheticEvent<HTMLMediaElement>) => { if (event.currentTarget === media.current) setPlaying(false); },
    onLoadedMetadata:(event: React.SyntheticEvent<HTMLMediaElement>) => {
      if (event.currentTarget !== media.current) return;
      setPlaying(!event.currentTarget.paused);
      if (Number.isFinite(event.currentTarget.duration)) setMetadata({key:mediaKey,duration:event.currentTarget.duration * 1000});
      seek(continuous && cursor.current >= event.currentTarget.duration*1000 ? 0 : cursor.current,manualSeek.current);
    },
    onTimeUpdate:(event: React.SyntheticEvent<HTMLMediaElement>) => track(event.currentTarget),
    onEnded:(event: React.SyntheticEvent<HTMLMediaElement>) => {
      if (event.currentTarget !== media.current) return;
      plan.current = null; setPlaying(false);
    },
    onError:(event: React.SyntheticEvent<HTMLMediaElement>) => {
      if (event.currentTarget !== media.current) return;
      setPlaying(false);onUserPause?.();
      if (mediaUrl) setMediaError({key:mediaKey,message:video ? '原视频无法播放，请检查视频路径和编码。' : '媒体无法播放，请检查素材路径。'});
    },
  };
  return <section className="review-wave" aria-label="试听与波形">
    {videoHost ? createPortal(<div className="review-video">
      <video key={mediaKey} {...mediaProps} playsInline aria-label="原视频预览"/>
      <div className="review-video-caption" ref={overlay} hidden aria-hidden="true"/>
      {mediaError?.key === mediaKey && <p className="review-video-error">{mediaError.message}</p>}
    </div>, videoHost) : <audio key={mediaKey} {...mediaProps}/>}
    <div className="wave-header">
      <div className="actions wave-heading"><AudioLines size={18}/><h2>{continuous ? '整集时间轴' : '试听波形'}</h2><span>{continuous && ep ? '第 ' + ep + ' 集' : target ? '第 ' + ep + ' 集 · ' + timecode(range!.start) + ' → ' + timecode(range!.end) : '请选择字幕或未匹配片段'}</span></div>
      <div className="actions wave-transport"><button className="primary" disabled={!mediaUrl} aria-label={playing ? '暂停试听' : '播放试听'}
        title={playing ? '暂停试听' : '播放试听'} onClick={toggle}>{playing ? <Pause size={16}/> : <Play size={16}/>}</button>
        {!continuous && <button aria-label="循环播放" aria-pressed={loop} title={loop ? '关闭循环播放' : '开启循环播放'} onClick={() => {
          if (plan.current) plan.current.repeat = !loop && plan.current.end === undefined;
          setLoop(!loop);
        }}><Repeat2 size={16}/><span>{loop ? '循环开' : '循环关'}</span></button>}
        <button type="button" aria-label="磁吸" aria-pressed={magnet} title="拖动时按住 Alt 临时关闭磁吸" onClick={() => {
          const value = !magnet;
          magnetTouched.current = true;
          setMagnet(value);
          try {localStorage.setItem(magnetSetting,value ? 'on' : 'off');} catch { /* Session preference remains usable. */ }
          void window.subtitleDesktop?.reviewMagnet?.(value).catch(() => {});
        }}><Magnet size={16}/><span>{magnet ? '磁吸开' : '磁吸关'}</span></button>
        <select aria-label="试听倍速" value={rate} onChange={event => setRate(Number(event.target.value))}>
          {[.75,1,1.25,1.5].map(value => <option key={value} value={value}>{value === 1 ? '1.0' : value}x</option>)}
        </select>
      </div>
      <span className="review-mono wave-clock" ref={readout}>{timecode(cursor.current)}</span>
    </div>
      <div className="wave-timeline" ref={timeline}>
        <div className="wave-ruler" aria-label="时间刻度" {...scrubEvents}>{ep && ticks.map((tick,index) =>
          <span key={index} style={{left:(index*25)+'%'}}>{timecode(tick)}</span>)}</div>
      <div className="wave-track">
        <canvas ref={canvas} aria-hidden="true"/>
        <div className="wave-seek" ref={seekSlider} tabIndex={mediaUrl ? 0 : -1} role="slider" aria-label="波形播放位置" aria-valuemin={from} aria-valuemax={to} aria-valuenow={Math.max(from, Math.min(to, cursor.current))}
          {...scrubEvents}/>
        {guide !== undefined && percent(guide) >= 0 && percent(guide) <= 100 &&
          <span className="wave-snap-guide" style={{left:percent(guide)+'%'}} aria-hidden="true"/>}
        {!continuous && [...visibleNeighbors].sort((a,b) => Number(b.saved)-Number(a.saved)).filter(item=>item.clickable).map(item => {
          const left = Math.max(0,percent(item.start));
          const right = Math.min(100,percent(item.end));
          return <button key={item.id+(item.saved ? '-saved' : '')} type="button" className="wave-neighbor-hit"
            style={{left:left+'%',width:(right-left)+'%'}} aria-label={'波形中查看 '+item.label+(item.saved ? ' 已保存范围' : '')}
            title={item.label+' · '+timecode(item.start)+' – '+timecode(item.end)} onClick={() => openNeighbor(item)}/>;
        })}
        {apply && target && range && (['start','end'] as const).filter(which =>
          which === activeDrag?.which || (range[which] >= from && range[which] <= to)).map(which => <button key={which} type="button"
          className={'review-handle '+which+(activeDrag?.which === which ? ' is-dragging' : '')} style={{left:Math.min(100,Math.max(0,percent(range[which])))+'%'}}
          disabled={boundaryDisabled}
          data-edge={percent(range[which]) < 2 ? 'left' : percent(range[which]) > 98 ? 'right' : undefined}
          aria-label={which==='start'?'调整波形入点':'调整波形出点'}
          onPointerDown={e => {
            if(e.button!==0)return;
            e.preventDefault();
            e.currentTarget.focus({preventScroll:true});
            e.currentTarget.setPointerCapture(e.pointerId); pause();onUserPause?.();
            setLastGuide(undefined);
            const value = {id:target.id,which,ms:range[which],original:range[which],opposite:range[which==='start'?'end':'start'],from,to,
              offset:point(e.clientX)-range[which],cursor:cursor.current};
            dragRef.current=value; setDrag(value);
          }}
          onPointerMove={e => {
            const current = dragRef.current;
            if(!current || !e.currentTarget.hasPointerCapture(e.pointerId))return;
            moveBoundary(current,point(e.clientX)-current.offset,e.altKey);
          }}
          onPointerUp={() => {
            const current = dragRef.current;
            if(current && current.ms !== current.original) apply(which,current.ms);
            if(current?.snapped !== undefined) setLastGuide({id:current.id,ms:current.snapped});
            dragRef.current=undefined;setDrag(undefined);onBoundaryPreview(null);
          }}
          onLostPointerCapture={() => {
            if (!dragRef.current) return;
            dragRef.current=undefined;setDrag(undefined);onBoundaryPreview(null);
          }}
          onClick={event => {if(event.detail===0)apply(which,cursor.current);}}>
          <span className="handle-grip" aria-hidden="true"/>
          <span className="handle-time" aria-hidden="true">{timecode(range[which])}</span>
        </button>)}
      </div>
      <div className={'subtitle-track'+(hasStack ? ' stacked' : '')} aria-label="字幕文字轨">
        {gaps.map(gap => <ReviewContextMenu key={gap.start}
          onContextMenu={event=>{gapMenuPoint.current = event.button === 2 ? point(event.clientX) : undefined;}}
          onOpenChange={open=>{if (!open) gapMenuPoint.current = undefined;}}
          items={[{label:'在此处新增字幕',disabled:boundaryDisabled,select:()=>createGapDraft(gap,gapMenuPoint.current ?? cursor.current)}]}>
          <button className="track-gap" type="button" style={bar(gap.start,gap.end)}
          disabled={boundaryDisabled} aria-label={'在 '+timecode(gap.start)+' 后的空白新增字幕'}
          title={timecode(gap.start)+' → '+timecode(gap.end)}
          onClick={event=>createGapDraft(gap,event.detail ? point(event.clientX) : cursor.current)}><Plus size={15}/></button>
        </ReviewContextMenu>)}
        {visibleClips.map(item => {
          const lane = laneEnds[0] === undefined || laneEnds[0] <= item.start ? 0 : 1;
          laneEnds[lane] = Math.max(laneEnds[lane] ?? 0,item.end);
          const title = (item.text || '空白字幕草稿')+' · '+timecode(item.start)+' → '+timecode(item.end);
          return wrapClip(item.id,<button type="button" className={'track-clip '+item.kind} style={bar(item.start,item.end)}
            data-lane={lane} aria-pressed={item.id === target?.id} aria-label={title} title={title}
            onClick={() => openClip(item)}>{item.text || '空白字幕草稿'}</button>);
        })}
        {range && [...visibleNeighbors,...visibleClips.filter(item => item.kind === 'issue' && item.id !== range.id)].map((item,index) => {
          const start = Math.max(from,range.start,item.start), end = Math.min(to,range.end,item.end);
          return start < end && <span key={index} className="track-conflict" style={bar(start,end)}/>;
        })}
      </div>
      <span ref={playhead} className="wave-playhead" aria-hidden="true">
        <span className="wave-scrub-handle" {...scrubEvents}/>
        <span className="wave-scrub-time" ref={scrubTime}/>
      </span>
      </div>
    <div className="wave-bottom">
      <span role="status">{mediaError?.key === mediaKey ? mediaError.message : waveform?.failed ? '波形读取失败，仍可试听。' :
        target && !waveform ? '正在读取波形…' : target && !waveform?.data?.peaks.length ? '尚无缓存波形，可直接试听原媒体。' : ''}
        {target && (apply ? ' 拖动抓手微调 · '+bindings().zoom+' 加滚轮缩放 · '+bindings().pan+' 加滚轮横移' : ' 点击波形定位。')}</span>
      <div className="actions">{windowRange && <button onClick={()=>setViewport(undefined)}>重置视窗</button>}
        <button disabled={!apply || boundaryDisabled} onClick={() => apply?.('start',cursor.current)}>当前位置设入点</button>
        <button disabled={!apply || boundaryDisabled} onClick={() => apply?.('end',cursor.current)}>当前位置设出点</button>{extraControls}</div>
    </div>
  </section>;
}
