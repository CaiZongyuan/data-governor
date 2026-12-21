import { t } from '@data-governor/ui/locale';
import { useLayoutEffect, useRef, useState } from 'react';

interface PreviewMeasurement {
  width: number;
  controls: number;
  milliseconds: number;
  contrast?: number;
  视觉: string[];
  交互: string[];
  性能: string[];
}

function luminance(color: string) {
  const components = color.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
  if (!components) return;
  const [red, green, blue] = components.slice(1).map(value => {
    const ratio = Number(value) / 255;
    return ratio <= 0.04045 ? ratio / 12.92 : ((ratio + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(element: HTMLElement) {
  const foreground = luminance(getComputedStyle(element).color);
  if (foreground === undefined) return;
  for (let ancestor: HTMLElement | null = element; ancestor; ancestor = ancestor.parentElement) {
    const background = luminance(getComputedStyle(ancestor).backgroundColor);
    if (background !== undefined) return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
  }
}

function measure(root: HTMLElement, milliseconds: number): PreviewMeasurement {
  const bounds = root.getBoundingClientRect();
  const measurement: PreviewMeasurement = { width: Math.round(bounds.width), milliseconds, controls: 0, 视觉: [], 交互: [], 性能: [] };
  if (!bounds.width || root.scrollWidth > root.clientWidth + 1 || bounds.left < -1 || bounds.right > document.documentElement.clientWidth + 1) {
    measurement.视觉.push(t('页面宽度 {0} px 超出可用范围，请减少并排列数或缩短长文本。', measurement.width));
  }
  for (const block of root.querySelectorAll<HTMLElement>('[data-component]')) {
    const name = `${block.querySelector('h3')?.textContent} (${block.dataset.component})`;
    const rect = block.getBoundingClientRect();
    if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1 || block.scrollWidth > block.clientWidth + 1) {
      measurement.视觉.push(t('{0} · 内容溢出，请增加组件宽度。', name));
    }
    for (const action of block.querySelectorAll<HTMLElement>('button, a, summary, iframe, input, select, textarea')) {
      if (!action.getClientRects().length || action.matches(':disabled')) continue;
      measurement.controls++;
      const label = action.getAttribute('aria-label') || action.getAttribute('title') || action.textContent;
      if (!label?.trim() || action.tabIndex < 0) {
        measurement.交互.push(t('{0} · 请为 {1} 提供可访问名称并支持键盘聚焦。', name, action.tagName.toLowerCase()));
        break;
      }
    }
    for (const text of block.querySelectorAll<HTMLElement>('h3, p, small, button, th, td, summary, strong')) {
      if (!text.textContent?.trim() || !text.getClientRects().length || text.matches(':disabled')) continue;
      const ratio = contrast(text);
      if (ratio === undefined) continue;
      measurement.contrast = Math.min(measurement.contrast ?? ratio, ratio);
      if (ratio < 4.5) {
        measurement.视觉.push(t('{0} · 文字对比度 {1}:1，请改用达到 4.5:1 的文字颜色。', name, ratio.toFixed(2)));
        break;
      }
    }
  }
  if (milliseconds > 500) measurement.性能.push(t('预览绘制 {0} 毫秒，超过 500 毫秒目标。请减少每页组件或缩小证据范围后复检。', milliseconds));
  return measurement;
}

export function usePreviewMeasurement(started?: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [sample, setSample] = useState<{ started: number; result: PreviewMeasurement }>();
  useLayoutEffect(() => {
    const root = ref.current;
    if (started === undefined || !root) return;
    let frame: number;
    let observer: ResizeObserver | undefined;
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const elapsed = Math.round(performance.now() - started);
        observer = new ResizeObserver(() => setSample({ started, result: measure(root, elapsed) }));
        observer.observe(root);
      });
    });
    return () => { cancelAnimationFrame(frame); observer?.disconnect(); };
  }, [started]);
  return { ref, measurement: sample?.started === started ? sample?.result : undefined };
}
