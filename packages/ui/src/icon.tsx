import type { SVGProps } from 'react';
import { kubaiLine } from './kubai-line.ts';

export type IconName = keyof typeof kubaiLine;

export function Icon({ name, ...props }: SVGProps<SVGSVGElement> & { name: IconName }) {
  return <svg {...props} className={props.className ?? 'icon'} aria-hidden="true" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    {kubaiLine[name].map(path => <path key={path} d={path} />)}
  </svg>;
}
