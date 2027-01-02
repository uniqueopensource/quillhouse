import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { keep, t } from './lib.ts';

const normal = 274, min = 200;
const maxWidth = () => Math.max(min, Math.min(480, Math.floor(document.documentElement.clientWidth / 2)));
const clamp = (value: number, max: number) => Math.max(min, Math.min(max, Math.round(value)));

export function SidebarFrame({ showing, children }: { showing: boolean; children: ComponentChildren }) {
  const [preferred, setPreferred] = useState(() => {
    const saved = keep.get<unknown>('sidebar-width', normal);
    return typeof saved === 'number' && Number.isFinite(saved) ? saved : normal;
  });
  const [max, setMax] = useState(maxWidth);
  const [preview, setPreview] = useState<number | null>(null);
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  const width = clamp(preview ?? preferred, max);
  useEffect(() => {
    // Constrain the layout on a narrower screen without overwriting the preference.
    const resize = () => { setMax(maxWidth()); drag.current = null; setPreview(null); };
    addEventListener('resize', resize);
    return () => removeEventListener('resize', resize);
  }, []);
  const save = (value: number) => {
    const next = clamp(value, max);
    setPreferred(next);
    keep.set('sidebar-width', next);
  };
  const cancel = (id: number) => {
    if (drag.current?.id === id) { drag.current = null; setPreview(null); }
  };
  return (
    <nav id="page-sidebar" class={`side ${showing ? 'showing' : ''}`} aria-label={t('Pages')} style={{ '--sidebar-width': `${width}px` }}>
      {children}
      <div class="sidebar-edge" role="separator" tabIndex={0} aria-orientation="vertical" aria-controls="page-sidebar"
        aria-label={t('Sidebar width')} aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} aria-valuetext={t('{0} pixels', width)}
        title={t('Drag or use the arrow keys to resize. Double-click or press Enter to reset.')}
        onPointerDown={(e) => {
          if (!e.isPrimary || e.button !== 0 || drag.current) return;
          e.preventDefault();
          e.currentTarget.focus();
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { id: e.pointerId, x: e.clientX, width };
        }}
        onPointerMove={(e) => {
          const start = drag.current;
          if (start?.id === e.pointerId) setPreview(start.width + e.clientX - start.x);
        }}
        onPointerUp={(e) => {
          const start = drag.current;
          if (start?.id !== e.pointerId) return;
          if (e.clientX !== start.x) save(start.width + e.clientX - start.x);
          cancel(e.pointerId);
        }}
        onPointerCancel={(e) => cancel(e.pointerId)} onLostPointerCapture={(e) => cancel(e.pointerId)}
        onDblClick={() => save(normal)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') save(width - 16);
          else if (e.key === 'ArrowRight') save(width + 16);
          else if (e.key === 'Home') save(min);
          else if (e.key === 'End') save(max);
          else if (e.key === 'Enter') save(normal);
          else return;
          e.preventDefault();
        }} />
    </nav>
  );
}
