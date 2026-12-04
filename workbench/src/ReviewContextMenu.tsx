import * as ContextMenu from '@radix-ui/react-context-menu';
import type { MouseEventHandler, ReactElement } from 'react';

type Item = {label:string; shortcut?:string; disabled?:boolean; danger?:boolean; select:()=>void};

export function ReviewContextMenu({children, items, onOpenChange, onContextMenu}: {
  children:ReactElement; items:(Item | null)[]; onOpenChange?:(open:boolean)=>void;
  onContextMenu?:MouseEventHandler;
}) {
  return <ContextMenu.Root modal={false} onOpenChange={onOpenChange}>
    <ContextMenu.Trigger asChild onContextMenu={onContextMenu}>{children}</ContextMenu.Trigger>
    <ContextMenu.Portal><ContextMenu.Content className="tools-menu review-context-menu" collisionPadding={8}>
      {items.map((item,index) => item ? <ContextMenu.Item key={item.label} disabled={item.disabled} data-danger={item.danger}
        onSelect={item.select}><span>{item.label}</span>{item.shortcut && <kbd>{item.shortcut}</kbd>}</ContextMenu.Item>
        : <ContextMenu.Separator key={index} className="context-separator"/>)}
    </ContextMenu.Content></ContextMenu.Portal>
  </ContextMenu.Root>;
}
