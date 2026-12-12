import { useEffect, useRef } from 'react';

export function DataField() {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const element = canvas.current;
    const hero = element?.parentElement;
    const context = element?.getContext('2d');
    if (!element || !hero || !context) return;

    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    let frame = 0;
    let offset = 0;
    let target = 0;
    const render = () => {
      frame = 0;
      const width = element.clientWidth;
      const height = element.clientHeight;
      if (!width || !height) return;
      offset += (target - offset) * 0.12;
      const ratio = Math.min(devicePixelRatio, 2);
      if (element.width !== Math.round(width * ratio) || element.height !== Math.round(height * ratio)) {
        element.width = Math.round(width * ratio);
        element.height = Math.round(height * ratio);
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      context.fillStyle = '#1e6af1';
      const interval = width < 600 ? 6 : 8;
      for (let column = 0; column <= width; column += interval) {
        const position = column / width;
        const edge = Math.abs(position * 2 - 1);
        for (let row = 0; row < 34; row++) {
          const depth = row / 34;
          const phase = position * 11 + depth * 3 + offset;
          const wave = Math.sin(phase) * .12 + Math.cos(phase * 1.8) * .055;
          const top = height * (1.13 - edge * .68 + wave + depth * .46);
          context.globalAlpha = (.18 + .57 * edge) * (1 - depth);
          context.fillRect(column, top, 2, 2);
        }
      }
      if (Math.abs(target - offset) > .002) frame = requestAnimationFrame(render);
    };
    const move = (event: PointerEvent) => {
      if (reducedMotion.matches || event.pointerType === 'touch') return;
      target = event.clientX / window.innerWidth - .5;
      if (!frame) frame = requestAnimationFrame(render);
    };
    const observe = new ResizeObserver(() => {
      if (!frame) frame = requestAnimationFrame(render);
    });
    observe.observe(element);
    hero.addEventListener('pointermove', move);
    return () => {
      observe.disconnect();
      hero.removeEventListener('pointermove', move);
      cancelAnimationFrame(frame);
    };
  }, []);
  return <canvas className="data-field" ref={canvas} aria-hidden="true" />;
}
