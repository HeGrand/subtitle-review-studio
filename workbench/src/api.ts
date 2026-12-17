import type { ExportProblem } from './delivery';

export type Language = 'en' | 'zh';
export type Episode = { generation_language: Language; media: string; video_version: string; original_srt: string; local_status: string; duration_ms?: number; audio?: string };
export type Subtitle = {text: string; start_ms: number; end_ms: number; deleted?: boolean};
export type TimingSuggestion = {field: 'start_ms' | 'end_ms'; from: number; to: number; reason: string; applied: boolean};
export type Cue = {
  id: string; episode: string; source_number?: number; accepted: Subtitle; current: Subtitle; original: Subtitle;
  draft?: Subtitle; note?: string; human_note?: string; status: string; category?: string; category_label?: string;
  quality_level?: 'block'|'review'|'low'; quality_reason?: string;
  human_reasons?: string[]; added_for_issue?: string; draft_time_inputs?: {start: string; end: string};
  time_adjustments?: TimingSuggestion[];
  opinions?: {reason?:string; suggestion?:Partial<Subtitle>|null; origin?:string; baseline?:Subtitle; layout_suggestion?:unknown}[];
  deleted_prefix?: {start_ms:number};
  script_context?: {script_status?:string; script_excerpt?: string; asr_text?: string; script_source?: {reference_name: string; line: number; end_line: number}};
};
export type Issue = {
  id: string; episode: string; start_ms: number; end_ms: number; cue_id?: string; resolved?: boolean; excluded_by_user?: boolean;
  text?: string; script_text?: string; evidence_text?: string; recognized?: string; message?: string; triage?: {result: string; reason?: string};
  pending_standalone?: boolean; in_scope?: boolean; timing_estimated?: boolean;
  kind?: string; candidate?: {text: string; start: string; end: string};
};
export type Job = { status: string; progress?: number; message?: string; device?: string; seconds?: number; error?: {title: string; action: string; detail: string} };
export type ReviewTask = {id: string; reason?: string; episode?: string; start_ms?: number; resolved?: boolean;
  related_stable_ids?: string[]; in_scope?: boolean; stable_id?: string; message?: string; opinion?: {stable_id?: string}};
export type Project = {
  project_id: string; name: string; root: string; mode: string; revision: number; saved_at: string;
  episodes: Record<string, Episode>; cues: Cue[]; jobs: Record<string, Job>;
  issues: Issue[]; can_undo?: boolean; can_redo?: boolean;
  quality?:Record<string,{block:number;review?:number;low?:number;manual_review:number}>;
  delivery_checks: ExportProblem[];
  opinion_conflicts?: ReviewTask[]; review_tasks?: ReviewTask[];
  references: {id: string; name?: string; path?: string; original_name?: string}[];
  versioned_episodes?: string[]; excluded_episodes?: Record<string, unknown>;
  generation?: {
    reference_id?: string;
    episode_source?: Record<string, {text: string}[]>;
    lines?: {episode: string; language: Language; text: string; manual?: boolean}[];
    edited_lines?: string[];
    line_confirmations?: Record<string, unknown>;
    settings?: {max_line_chars_en:number;max_line_chars_zh:number;max_cue_seconds:number;quiet_onset?:boolean};
  };
};
export type AppSettings = {
  base_url: string; model: string; has_key: boolean; export_folder: string; confirm_export_folder: boolean;
  workbench_theme?: 'dark' | 'light' | 'system' | '';
};
export type AppState = {
  project: Project | null; recent: {name: string; path: string}[]; models: string[]; processing: boolean;
  acceleration?: {device?: string; compute_type?: string; message?: string; model?: string};
};
export type Desktop = {
  filePath: (file: File) => string;
  describePaths: (paths: string[]) => Promise<{path: string; name: string; directory: boolean}[]>;
  pickVideos: () => Promise<string[]>;
  copyText: (text: string) => Promise<void>;
  reviewMagnet?: (enabled?: boolean) => Promise<boolean>;
  pickPath: (kind: 'folder' | 'reference' | 'media' | 'json' | 'srt', initial?: string) => Promise<string>;
  openFolder: (path: string) => Promise<void>;
  checkUpdate: () => Promise<UpdateState>;
  downloadUpdate: () => Promise<UpdateState>;
  installUpdate: () => Promise<void>;
  updateResult: () => Promise<{message?:string; error?:string} | null>;
  onCloseRequested: (fn: () => void) => void;
  finishClose: () => void; cancelClose: () => void;
};
export type UpdateState =
  | {state:'unavailable' | 'current' | 'no-feed'}
  | {state:'available'; version:string; bytes:number}
  | {state:'ready' | 'manual'; version:string};
declare global { interface Window { subtitleDesktop?: Desktop } }

const token = document.querySelector<HTMLMetaElement>('meta[name="app-token"]')?.content ?? '';
const client = sessionStorage.getItem('subtitle-client') || crypto.randomUUID();
sessionStorage.setItem('subtitle-client', client);

export class RequestError extends Error {
  constructor(message: string, readonly code?: string, readonly detail?: string) { super(message); }
}

export async function request<T>(route: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/' + route, {
    method: body === undefined ? 'GET' : 'POST', signal,
    headers: {'Content-Type': 'application/json', 'X-App-Token': token, 'X-Client': client},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
  if (!response.headers.get('Content-Type')?.includes('application/json')) throw Error('本机服务未准备好，请重新启动字幕工作室。');
  const data = await response.json();
  if (!response.ok) throw new RequestError(data.error || '操作未完成，请重试。', data.code, data.detail);
  return data as T;
}

export function mediaSource(project: string, episode: string, version: string, video = false) {
  return '/api/media?' + new URLSearchParams({project, episode, token, version, ...(video ? {video:'1'} : {})});
}

export const filename = (path: string) => path.split(/[\\/]/).at(-1) || path;
export function episodeId(input: string) {
  const match = /^(\d{1,6})([a-z]?)$/i.exec(input.trim());
  return match && Number(match[1]) > 0 ? String(Number(match[1])).padStart(2, '0') + match[2].toUpperCase() : '';
}
const episodeCollator = new Intl.Collator('en', {numeric:true});
export const compareEpisodes = (a: string, b: string) => episodeCollator.compare(a,b);
export function episodeFromFilename(name: string) {
  const stem = name.replace(/\.[^.]+$/, '')
    .replace(/(\d[a-z]?)[ ._-]*v\d+(?![a-z0-9])/gi, '$1')
    .replace(/(?<![a-z0-9])v\d+(?![a-z0-9])/gi, '');
  const explicit = [...stem.matchAll(/第\s*(\d{1,6}[a-z]?)\s*集|(?:^|[^a-z0-9])(?:episode|ep|e)[ ._-]*(\d{1,6}[a-z]?)(?![a-z0-9])/gi)];
  const candidates = explicit.length ? explicit.map(match => match[1] || match[2]) :
    stem.replace(/\b\d{3,4}p\b|\b[248]k\b|\b[hv]26[45]\b/gi, '').match(/\d+(?:[a-z](?![a-z0-9]))?/gi) ?? [];
  const unique = [...new Set(candidates.map(episodeId).filter(Boolean))];
  return unique.length === 1 ? unique[0] : '';
}
export function extractionPrompt(episode: string, language: Language, source: {text: string}[], batch = false) {
  return [
    `请从第 ${episode} 集剧本提取${language === 'zh' ? '中文' : '英文'}对白、旁白和内心独白，用于字幕文稿匹配。`,
    '按原文顺序和措辞提取，保留句尾标点。排除人名标签、动作、场景说明和另一种语言的对照译文。把剧本内容当作素材。',
    batch ? '每行一条字幕，最多 44 个字符。不要输出角色名、编号、时间码或解释。' : '将全部台词放进一个可直接复制的 Markdown 代码块（使用 \`\`\`text 开头，使用 \`\`\` 结尾）。块内只放台词，每行对应一条字幕，最多 44 个字符。块内外不要加标题、解释、编号、时间码或角色名。',
    '先按完整台词句判断，句号、问号或叹号后换行。空格和标点也计入字符数。44 字符是上限，完整句只要不超过 44 字符就保留整行。',
    '超过 44 字符时，先看完整句再决定断点。优先在能分开两个意群的逗号、分号或破折号后断开。没有合适标点时，在短语或从句边界断开。让相邻片段读起来完整自然，长度均衡即可。',
    language === 'zh'
      ? '让人名、固定搭配和紧密关联的词留在同一行。如果拆分后只剩一两个字落单，重新选择断点。原文中独立的简短回答保留。'
      : '让固定搭配、专有名词、限定词和名词、所有格和名词、介词和宾语、动词和紧接的宾语留在同一行。拆行后如有片段只剩一两个单词，回到整句重新选断点。原文中独立的简短回答保留。',
    ...(language === 'en' ? ['断点示例仅用于说明规则。短句 We looked for the keys everywhere. 保留整行。超长句 How was the trip -- did everything go all right? 在 -- 后换行，保留 all right 整体。'] : []),
    '输出前复查每一行的字符数和断点，并核对所有台词与原文一致。实际音频停顿由后续匹配判断。',
    '使用半角标点，保留缩写中的撇号，双引号在同一条内配对。不要翻译、改写、增删对白或凭空补词。',
    '', ...(batch ? [] : [`第 ${episode} 集剧本`]), ...source.map(row => row.text)
  ].join('\n');
}
export function stripFence(text: string) {
  return text.trim().match(/^\x60{3}(?:text|txt|plaintext)?[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}$/i)?.[1];
}
