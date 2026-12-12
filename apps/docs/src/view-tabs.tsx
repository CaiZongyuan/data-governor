import { Tabs, TabsList, TabsContent, TabsTrigger } from '@data-governor/ui/tabs';
import type { ReactNode } from 'react';
import { Icon, type IconName } from '@data-governor/ui/icon';

export function ViewTabs({ label, items, initial }: {
  label: string;
  items: readonly { id: string; label: string; icon?: IconName; content: ReactNode }[];
  initial: string;
}) {
  return (
    <Tabs className="dg-tabs" defaultValue={initial}>
      <TabsList variant="line" className="dg-tabs-list" aria-label={label} onKeyDown={event => {
        if (event.key === 'Enter') event.stopPropagation();
      }}>
        {items.map((item) => <TabsTrigger key={item.id} value={item.id}>{item.icon && <Icon name={item.icon} />}{item.label}</TabsTrigger>)}
      </TabsList>
      {items.map((item) => <TabsContent key={item.id} value={item.id}>{item.content}</TabsContent>)}
    </Tabs>
  );
}
