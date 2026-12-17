import {useState} from 'react';

const defaults={play:'Space',back:'ArrowLeft',forward:'ArrowRight',pass:'Enter',pan:'Alt',zoom:'Ctrl'};
const names={play:'播放暂停',back:'上一帧',forward:'下一帧',pass:'连续听改通过',pan:'横移',zoom:'缩放'};
const keys=Object.keys(defaults) as (keyof typeof defaults)[];
const options=(k:keyof typeof defaults)=> k==='pan'||k==='zoom' ? ['Ctrl','Alt','Shift'] :
 ['Space','ArrowLeft','ArrowRight','Enter','J','K','L','P','F','G','N'];
const valid=(v:typeof defaults)=>v && keys.every(k=>options(k).includes(v[k])) && new Set(keys.map(k=>v[k])).size===keys.length;
const storage='studio.review.keys.1';
export function bindings():typeof defaults {
  try {const value=JSON.parse(localStorage.getItem(storage)||'null');if(valid(value)) return value;}catch { /* invalid local settings */ }
  return defaults;
}
export function Bindings(){
  const [draft,set]=useState(bindings);
  const [message,notify]=useState('');
  function save(value:typeof defaults){
    set(value);
    if(!valid(value)){notify('快捷键冲突，请为每项选择不同按键。仍使用上次配置。');return;}
    localStorage.setItem(storage,JSON.stringify(value));notify('已保存到本机。');
  }
  return <details><summary>自定义快捷键</summary>
    <p>逐帧与滚轮设置用于审片。选择后立即生效。</p>
    <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:8}}>
    {keys.map(k=><label key={k}>{names[k]}{k==='pan'||k==='zoom'?' + 滚轮':''}
      <select aria-label={names[k]} value={draft[k]} onChange={e=>save({...draft,[k]:e.target.value})}>
        {options(k).map(x=><option key={x}>{x}</option>)}
      </select></label>)}</div>
    <button type="button" onClick={()=>save(defaults)}>恢复默认快捷键</button>
    <p role="status">{message}</p>
  </details>
}
