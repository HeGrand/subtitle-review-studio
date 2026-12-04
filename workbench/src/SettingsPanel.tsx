import { useEffect, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import { version } from '../package.json';
import { filename, request } from './api';
import type { AppSettings, AppState } from './api';

const desktop = window.subtitleDesktop;
const shortcuts = [
  ['Space', '试听 / 暂停'], ['↑ / ↓', '切换字幕'], ['← / →', '微调当前边界'],
  ['时间框内 ↑ / ↓', '延后 / 提前 0.05 秒'],
  ['Ctrl+S', '保存草稿'], ['Ctrl+B', '拆分当前字幕'], ['Del', '删除当前字幕或草稿'],
  ['Ctrl+Enter', '通过当前字幕或采纳片段'], ['Ctrl+Z / Ctrl+Y', '撤销 / 重做'],
];

function connectionMessage(error: unknown) {
  const detail = error instanceof Error ? error.message : '';
  const status = Number(detail.match(/HTTP (\d+)/)?.[1]);
  if (status === 401 || status === 403) return '接口拒绝访问。请检查已保存的密钥和模型权限。';
  if (status === 404) return '找不到接口或模型。请检查地址和模型名称。';
  if (status === 429) return '请求被限流或额度不足。请检查服务额度，稍后重试。';
  if (status >= 500) return 'AI 服务暂时不可用，请稍后重试。';
  if (/密钥/.test(detail)) return detail;
  return '连接失败。请检查网络、已保存的地址和模型名称，再重试。';
}

export function SettingsPanel({state, theme, modelPath, locked, busy, run, onSave}: {
  state: AppState; theme: string; modelPath: string; locked: boolean; busy: boolean;
  run: (action: () => Promise<unknown>) => Promise<boolean>;
  onSave: (config: AppSettings, localModel: string) => void;
}) {
  const [saved, setSaved] = useState<AppSettings>();
  const [draft, setDraft] = useState<AppSettings>();
  const [key, setKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [localModel, setLocalModel] = useState(modelPath);
  const [loading, setLoading] = useState(true);
  const [loadingError, setLoadingError] = useState(false);
  const [test, setTest] = useState<{status:'pending'|'success'|'error'; message:string}>();

  useEffect(() => {
    const controller = new AbortController();
    void request<AppSettings>('ai-config',undefined,controller.signal).then(config => {
      setSaved(config);
      setDraft({...config,workbench_theme:config.workbench_theme || (theme === 'light' || theme === 'system' ? theme : 'dark')});
    }).catch(() => { if (!controller.signal.aborted) setLoadingError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  },[]);

  if (loading) return <p role="status">正在读取设置…</p>;
  if (!draft || !saved || loadingError) return <p className="error" role="alert">无法读取设置。请关闭此窗口后重试。</p>;
  const disabled = busy || test?.status === 'pending';
  const addressChanged = draft.base_url.trim().replace(/\/+$/,'') !== saved.base_url;
  const aiChanged = addressChanged || draft.model.trim() !== saved.model || Boolean(key) || clearKey;
  const acceleration = state.acceleration;
  function patch(next: Partial<AppSettings>) {setDraft(current=>current && {...current,...next});}
  async function testConnection() {
    setTest({status:'pending',message:'正在测试已保存的接口…'});
    try {
      await request('ai-config-test',{});
      setTest({status:'success',message:'连接成功，模型已返回测试文字。'});
    } catch (error) {
      setTest({status:'error',message:connectionMessage(error)});
    }
  }

  return <form className="workbench-settings" onSubmit={event => {
    event.preventDefault();
    if (disabled) return;
    void run(async () => {
      const {result} = await request<{result:AppSettings}>('ai-config-save',{
        base_url:draft.base_url, model:draft.model, api_key:clearKey ? '' : key, clear_key:clearKey,
        export_folder:draft.export_folder, confirm_export_folder:draft.confirm_export_folder, workbench_theme:draft.workbench_theme,
      });
      setKey('');
      onSave(result,localModel);
    });
  }}>
    <fieldset disabled={disabled}>
      <legend>字幕导出</legend>
      <label>默认导出目录<div className="settings-path"><input aria-label="默认导出目录" value={draft.export_folder}
        onChange={event=>patch({export_folder:event.target.value})}/>
        <button type="button" disabled={!desktop} onClick={() => void run(async()=>{
          const folder = await desktop?.pickPath('folder',draft.export_folder);
          if (folder) patch({export_folder:folder});
        })}><FolderOpen size={16}/>选择文件夹</button></div></label>
      <label className="check-label"><input type="checkbox" checked={draft.confirm_export_folder}
        onChange={event=>patch({confirm_export_folder:event.target.checked})}/>导出 SRT 前确认目录</label>
      <p>目录留空时，点击导出会打开文件夹选择窗口。</p>
    </fieldset>
    <fieldset disabled={disabled}>
      <legend>AI 接口</legend>
      <label>API 地址<input value={draft.base_url} placeholder="https://服务地址/v1" spellCheck={false}
        onChange={event=>patch({base_url:event.target.value})}/></label>
      <label>模型名称<input value={draft.model} spellCheck={false} onChange={event=>patch({model:event.target.value})}/></label>
      <label>API Key<input type="password" autoComplete="new-password" value={key} disabled={clearKey}
        placeholder={saved.has_key && !addressChanged ? '已保存，留空保留原密钥' : '本地无密钥服务可留空'}
        onChange={event=>setKey(event.target.value)}/></label>
      {addressChanged && saved.has_key && <p>接口地址变更后，请填写适用于新地址的密钥。</p>}
      <label className="check-label"><input type="checkbox" checked={clearKey} disabled={!saved.has_key && !key}
        onChange={event=>{setClearKey(event.target.checked); if(event.target.checked) setKey('');}}/>清除已保存的密钥</label>
      <div className="actions"><button type="button" disabled={!saved.base_url || !saved.model || aiChanged}
        onClick={()=>void testConnection()}>{test?.status === 'pending' ? '正在测试…' : '测试已保存的接口'}</button>
        {aiChanged && <small>保存修改后即可测试。</small>}</div>
      {test && !aiChanged && <p className={test.status === 'error' ? 'error' : undefined} role="status">{test.message}</p>}
    </fieldset>
    <fieldset disabled={disabled}>
      <legend>外观与工作台</legend>
      <label>主题<select value={draft.workbench_theme}
        onChange={event=>patch({workbench_theme:event.target.value as AppSettings['workbench_theme']})}>
        <option value="dark">深色</option><option value="light">浅色</option><option value="system">跟随系统</option>
      </select></label>
      <p>识别设备 · {acceleration?.device === 'cuda' ? 'NVIDIA GPU' : acceleration?.device === 'cpu' ? 'CPU' : '首次识别时自动检测'}
        {acceleration?.compute_type ? ' · ' + acceleration.compute_type : ''}</p>
      {acceleration?.message && <small>{acceleration.message}</small>}
      <label>识别资源<select value={localModel} disabled={locked} onChange={event=>setLocalModel(event.target.value)}>
        <option value="">自动选择识别资源</option>
        {[...new Set([...state.models,...(localModel ? [localModel] : [])])].map(item =>
          <option key={item} value={item}>{item.split(/[\\/]/).find(part=>part.startsWith('models--'))?.split('--').at(-1) ?? filename(item)} · {filename(item).slice(0,12)}</option>)}
      </select></label>
      <button type="button" disabled={locked || !desktop} onClick={()=>void run(async()=>{
        const folder = await desktop?.pickPath('folder',localModel);
        if (folder) setLocalModel(folder);
      })}>选择本地模型目录</button>
      <details><summary>听改快捷键</summary><p>编辑文字、时间或使用输入法组字时，Delete 和空格交给输入框。</p><dl className="shortcut-list">
        {shortcuts.map(([shortcut,action])=><div key={shortcut}><dt><kbd>{shortcut}</kbd></dt><dd>{action}</dd></div>)}
      </dl></details>
      <small>字幕工作室 v{version}</small>
    </fieldset>
    <div className="settings-footer"><button type="submit" className="primary" disabled={disabled}>{busy ? '正在保存…' : '保存设置'}</button></div>
  </form>;
}
