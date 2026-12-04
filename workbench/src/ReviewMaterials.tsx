import { useState } from 'react';
import { compareEpisodes, episodeId, request } from './api';
import type { Project } from './api';

const desktop = window.subtitleDesktop;
type Pair = {episode:string; media:string; srt:string};
type Scan = {pairs:{episode:string; media:string[]; srt:string[]; warnings:string[]}[]; unassigned:{path:string}[]};
type Mutate = <T = unknown>(route: string, body: object) => Promise<T>;

export function ReviewMaterials({project,locked,models,model,processing,mutate,run}: {
  project:Project; locked:boolean; models:string[]; model:string; processing:boolean; mutate:Mutate;
  run:(action:()=>Promise<unknown>)=>Promise<boolean>;
}) {
  const [mediaFolder,setMediaFolder] = useState('');
  const [srtFolder,setSrtFolder] = useState('');
  const [scan,setScan] = useState<Scan>();
  const [rows,setRows] = useState<Pair[]>([]);
  const [manual,setManual] = useState<Pair>({episode:'',media:'',srt:''});
  const [message,setMessage] = useState('');
  const [legacyFolder,setLegacyFolder] = useState('');
  const [legacyProgress,setLegacyProgress] = useState('');
  const episodes = Object.keys(project.episodes).sort(compareEpisodes);
  async function importPairs(pairs: Pair[]) {
    const result = await mutate<{error?:string;episode?:string}[]>('pairs',{pairs});
    setMessage(result.map(row=>row.error || '已导入第 '+row.episode+' 集').join('；'));
  }
  return <section className="tool-panel" aria-label="已有字幕项目素材">
    <details open><summary>批量配对视频与 SRT</summary>
      <div className="actions">
        <button disabled={locked || !desktop} onClick={()=>void run(async()=>{
          const path = await desktop?.pickPath('folder',mediaFolder); if(path)setMediaFolder(path);
        })}>视频目录{mediaFolder && ' · '+mediaFolder}</button>
        <button disabled={locked || !desktop} onClick={()=>void run(async()=>{
          const path = await desktop?.pickPath('folder',srtFolder); if(path)setSrtFolder(path);
        })}>SRT 目录{srtFolder && ' · '+srtFolder}</button>
        <button disabled={locked || !srtFolder} onClick={()=>void run(async()=>{
          const found = await request<Scan>('scan',{media_dir:mediaFolder,srt_dir:srtFolder});
          setScan(found);setRows(found.pairs.map(row=>({episode:row.episode,
            srt:row.srt.length===1 ? row.srt[0] : '',media:row.media.length===1 ? row.media[0] : ''})));
        })}>扫描配对</button>
      </div>
      {scan?.pairs.map((item,index)=><div key={item.episode} className="tool-result">
        <strong>第 {item.episode} 集</strong>
        {(['media','srt'] as const).map(kind=><label key={kind}>{kind === 'media' ? '视频' : '字幕'}
          <select value={rows[index]?.[kind] ?? ''} onChange={event=>{
            const value=event.target.value;setRows(previous=>previous.map((row,i)=>i===index ? {...row,[kind]:value} : row));
          }}><option value="">未选择</option>{item[kind].map(path=><option key={path}>{path}</option>)}</select>
        </label>)}
        {!!item.warnings.length && <p>{item.warnings.join('；')}</p>}
      </div>)}
      {!!scan?.unassigned.length && <p>请逐集指定无法识别集号的文件 · {scan.unassigned.map(item=>item.path).join('、')}</p>}
      {!!rows.length && <button disabled={locked || !rows.some(row=>row.srt)} onClick={()=>void run(()=>importPairs(rows.filter(row=>row.srt)))}>导入已选择配对</button>}
    </details>
    {!episodes.length && <details><summary>导入旧审核进度</summary>
      <p>导入前会校验旧字幕和进度文件。旧项目目录保持原样。</p>
      <div className="actions">
        <button disabled={locked || !desktop} onClick={()=>void run(async()=>{
          const folder=await desktop?.pickPath('folder',legacyFolder); if(folder)setLegacyFolder(folder);
        })}>{legacyFolder || '选择旧项目目录'}</button>
        <button disabled={locked || !desktop} onClick={()=>void run(async()=>{
          const file=await desktop?.pickPath('json',legacyProgress); if(file)setLegacyProgress(file);
        })}>{legacyProgress || '选择旧进度 JSON'}</button>
        <button disabled={locked || !legacyFolder || !legacyProgress} onClick={()=>void run(async()=>{
          const result = await mutate<{episodes:number;cues:number}>('legacy',{folder:legacyFolder,progress:legacyProgress});
          setMessage('已导入 '+result.episodes+' 集、'+result.cues+' 条字幕。');
        })}>校验并导入</button>
      </div>
    </details>}
    <details><summary>逐集指定视频和字幕</summary>
      <label>集数<input value={manual.episode} onChange={event=>setManual({...manual,episode:event.target.value})}/></label>
      <div className="actions">
        {(['srt','media'] as const).map(kind=><button key={kind} disabled={locked || !desktop} onClick={()=>void run(async()=>{
          const path = await desktop?.pickPath(kind,manual[kind]); if(path)setManual({...manual,[kind]:path});
        })}>{manual[kind] || (kind==='srt' ? '选择 SRT' : '选择视频（可稍后关联）')}</button>)}
        <button disabled={locked || !episodeId(manual.episode) || !manual.srt} onClick={()=>void run(()=>importPairs([manual]))}>导入此集</button>
      </div>
    </details>
    <details><summary>审查依据</summary>
      <div className="actions">{Object.entries({script:'剧本',names:'人物名表',terms:'术语表'}).map(([kind,label])=>
        <button key={kind} disabled={locked || !desktop} onClick={()=>void run(async()=>{
          const path=await desktop?.pickPath('reference');if(path)await mutate('reference',{kind,path});
        })}>导入{label}</button>)}</div>
      <ul>{project.references.map(row=><li key={row.id}>{row.name || row.original_name || row.path}</li>)}</ul>
    </details>
    <div className="actions">
      <button disabled={locked || !episodes.length} onClick={()=>void run(()=>mutate('process',{episodes,model:model || models[0] || ''}))}>初查全部集数</button>
      {processing && <button onClick={()=>void run(()=>request('pause',{}))}>暂停初查</button>}
    </div>
    {episodes.map(episode=><div className="actions" key={episode}>
      <span>第 {episode} 集 · {project.jobs[episode]?.message || project.episodes[episode].local_status || '等待初查'}</span>
      <button disabled={locked || !desktop} onClick={()=>void run(async()=>{
        const path=await desktop?.pickPath('media',project.episodes[episode].media);
        if(path)await mutate('relink',{episode,path});
      })}>重新定位媒体</button>
    </div>)}
    {message && <p role="status">{message}</p>}
  </section>;
}
