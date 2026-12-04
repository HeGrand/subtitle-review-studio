import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { ChevronDown } from 'lucide-react';

export const toolTitles = {
  handoff:'AI 交接', backup:'备份项目', conflicts:'处理意见冲突', tasks:'处理审查任务',
  review:'AI 复查字幕', onset:'校准本集入点', gaps:'接上本集短空档',
  subtitle:'当前字幕操作', add:'手动补字幕',
  terms:'术语集中确认', titles:'称谓与姓名合并', maintenance:'项目维护', outside:'范围外识别记录',
};
export type Tool = keyof typeof toolTitles;

export function ToolsMenu({label, picks, disabled, onPick, extra}: {
  label: string; picks: Tool[]; disabled: boolean; onPick: (tool: Tool) => void;
  extra?: {label:string; disabled?:boolean; select:()=>void};
}) {
  return <DropdownMenu.Root>
    <DropdownMenu.Trigger asChild><button type="button" className="ghost" disabled={disabled}>
      {label}<ChevronDown size={14}/>
    </button></DropdownMenu.Trigger>
    <DropdownMenu.Portal><DropdownMenu.Content align="end" sideOffset={5} className="tools-menu">
      {extra && <DropdownMenu.Item disabled={extra.disabled} onSelect={extra.select}>{extra.label}</DropdownMenu.Item>}
      {picks.map(tool=><DropdownMenu.Item key={tool} onSelect={()=>onPick(tool)}>{toolTitles[tool]}</DropdownMenu.Item>)}
    </DropdownMenu.Content></DropdownMenu.Portal>
  </DropdownMenu.Root>;
}
