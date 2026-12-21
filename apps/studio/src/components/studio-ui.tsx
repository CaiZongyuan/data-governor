import { locale, t } from '@data-governor/ui/locale';
import type { ReactNode } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Icon } from './icons';

export function PageHeading({ title, description, actions }: { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return <div className="page-heading">
    <div><h1>{title}</h1>{description && <p>{description}</p>}</div>
    {actions && <div className="actions">{actions}</div>}
  </div>;
}

export function Panel({ title, description, action, children }: {
  title: string; description?: string; action?: ReactNode; children: ReactNode;
}) {
  return <Card className="studio-panel">
    <CardHeader>
      <div><CardTitle><h2>{title}</h2></CardTitle>{description && <CardDescription>{description}</CardDescription>}</div>
      {action}
    </CardHeader>
    <CardContent>{children}</CardContent>
  </Card>;
}

export function EmptyState({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
  return <Empty>
    <EmptyHeader><EmptyTitle>{title}</EmptyTitle>{description && <EmptyDescription>{description}</EmptyDescription>}</EmptyHeader>
    {action && <EmptyContent>{action}</EmptyContent>}
  </Empty>;
}

export function ErrorNotice({ error, action }: { error: unknown; action?: ReactNode }) {
  if (!error) return null;
  return <Alert role="alert" variant="destructive" className="error-notice">
    <AlertDescription>{error instanceof Error ? error.message : String(error)}</AlertDescription>
    {action}
  </Alert>;
}

export function DataTable({ columns, rows, rowKeys }: { columns: ReactNode[]; rows: ReactNode[][]; rowKeys?: string[] }) {
  return <Table>
    <TableHeader><TableRow>{columns.map((column, index) => <TableHead scope="col" key={index}>{column}</TableHead>)}</TableRow></TableHeader>
    <TableBody>{rows.map((row, index) => <TableRow key={rowKeys?.[index] ?? index}>
      {row.map((cell, column) => <TableCell key={column}>{cell}</TableCell>)}
    </TableRow>)}</TableBody>
  </Table>;
}

export function Busy({ children = t('正在加载…') }: { children?: ReactNode }) {
  return <p role="status" className="loading"><Icon name="rotate-ccw" />{children}</p>;
}

export const formatNumber = (value: number) => value.toLocaleString(locale);
export const formatDate = (value: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
