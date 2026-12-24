import { useEffect, useState, type ReactNode } from "react";
import { Popover } from "./Popover.tsx";
import { PRESETS, THEME_PRESETS, presetById, type CanvasSpec } from "../canvas/presets.ts";
import type { TileSpec } from "../compiler/spec.ts";
import { boundsOf, reorderLayers } from "../canvas/geometry.ts";
import { applyBestLayout, pinnedContent } from "../canvas/layouts.ts";
import { arrangeForPurpose } from "../suggest/arrangement.ts";
import type { Model } from "../semantic/model.ts";

const ARRANGEMENTS = [
  { id: "auto", label: "Tidy up", description: "Align the current charts and keep their sections together." },
  { id: "story", label: "Tell a story", description: "A spacious walkthrough: headline numbers, large charts, and room for commentary." },
  { id: "executive", label: "Build an executive dashboard", description: "Headline numbers first, one leading trend, then compact supporting charts." },
] as const;

function CanvasDimension({ label, value, onChange }: { label: string; value: number; onChange: (value: number) => void }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = (input: string) => {
    const numeric = Number(input);
    const next = input.trim() && Number.isFinite(numeric) ? Math.min(4000, Math.max(320, Math.round(numeric))) : value;
    setDraft(String(next)); if (next !== value) onChange(next);
  };
  return <input aria-label={label} type="number" value={draft} min={320} max={4000} step={1}
    onChange={event => setDraft(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); commit(event.currentTarget.value); } }}
    onBlur={event => commit(event.currentTarget.value)} />;
}

export function EditBar({ canvas, model, onCanvas, zoom, onZoom, onFit, selected, tiles, onTiles, onCompose, beautify, onSettings, onRedesign, aiAvailable = false }: {
  onRedesign: () => void;
  model: Model;
  canvas: CanvasSpec; onCanvas: (c: CanvasSpec) => void;
  zoom: number; onZoom: (z: number) => void; onFit: () => void;
  selected: string[]; tiles: TileSpec[]; onTiles: (t: TileSpec[]) => void;
  onCompose: (t: TileSpec[], c: CanvasSpec) => void;
  onSettings: () => void;
  aiAvailable?: boolean;
  /** Dashboard-level Beautify's own trigger button + popover (see
   *  DashboardBeautify.tsx) -- rendered as a slot rather than built here so
   *  its state/logic stays in one place, but still lands inside this same
   *  toolbar row next to Smart Arrange, which is where it visually belongs. */
  beautify?: ReactNode;
}) {
  const sel = tiles.filter((t) => selected.includes(t.id));
  const many = sel.length > 1;
  const [arrangement, setArrangement] = useState<"auto" | "story" | "executive">("auto");

  const patch = (fn: (t: TileSpec) => TileSpec) =>
    onTiles(tiles.map((t) => (selected.includes(t.id) ? fn(t) : t)));

  const align = (how: "left" | "hcenter" | "right" | "top" | "vcenter" | "bottom") => {
    if (!many) return;
    const b = boundsOf(sel.map((t) => t.layout));
    patch((t) => {
      const l = { ...t.layout };
      if (how === "left") l.x = b.x;
      if (how === "right") l.x = b.x + b.w - l.w;
      if (how === "hcenter") l.x = b.x + (b.w - l.w) / 2;
      if (how === "top") l.y = b.y;
      if (how === "bottom") l.y = b.y + b.h - l.h;
      if (how === "vcenter") l.y = b.y + (b.h - l.h) / 2;
      return { ...t, layout: { ...l, x: Math.round(l.x), y: Math.round(l.y) } };
    });
  };

  const distribute = (axis: "x" | "y") => {
    if (sel.length < 3) return;
    const sorted = [...sel].sort((a, b) => a.layout[axis] - b.layout[axis]);
    const first = sorted[0].layout[axis];
    const lastT = sorted[sorted.length - 1];
    const last = lastT.layout[axis];
    const step = (last - first) / (sorted.length - 1);
    const pos = new Map(sorted.map((t, i) => [t.id, Math.round(first + step * i)]));
    onTiles(tiles.map((t) => (pos.has(t.id)
      ? { ...t, layout: { ...t.layout, [axis]: pos.get(t.id)! } } : t)));
  };

  const layer = (dir: "front" | "back") => {
    onTiles(reorderLayers(tiles, selected, dir));
  };

  /** Picks the best-fitting named layout for the current tile set (Exec
   *  Summary if there's a real headline + support-chart mix, Grid otherwise)
   *  and packs into it. Grows the canvas if that needs more vertical room
   *  than it has -- never shrinks a preset/custom height that already fits. */
  const proposal = arrangement === "auto" ? applyBestLayout(tiles, canvas.width, model)
    : { name: arrangement, tiles: arrangeForPurpose(tiles, model, canvas.width, arrangement) };
  const intent = ARRANGEMENTS.find(option => option.id === arrangement)!;
  const addedSections = proposal.tiles.filter(t => t.kind === "heading" && !tiles.some(before => before.id === t.id)).length;
  const changedTiles = proposal.tiles.filter(t => {
    const before = tiles.find(b => b.id === t.id);
    return !before || JSON.stringify(t.layout) !== JSON.stringify(before.layout);
  }).length;
  const protectedCount = pinnedContent(tiles).length;
  const changesLayout = changedTiles > 0;
  const bottom = Math.max(100, ...proposal.tiles.map(t => t.layout.y + t.layout.h)) + 24;
  const applyComposition = () => onCompose(proposal.tiles, { ...canvas, height: Math.max(canvas.height, Math.round(bottom)) });

  return (
    <div className="editbar">
      <Popover label="Canvas settings" trigger={<>Canvas <span aria-hidden="true">⌄</span></>}>
        {(close) => <div className="canvas-settings">
          <h4>Canvas settings</h4>
          <label className="ctl"><span>Size</span>
            <select aria-label="Canvas size" value={canvas.preset} onChange={(e) => {
              const p = presetById(e.target.value);
              if (p) onCanvas({ ...canvas, preset: p.id, width: p.width, height: p.height });
              else onCanvas({ ...canvas, preset: "custom" });
            }}>
              {["Screen", "Print"].map((g) => <optgroup key={g} label={g}>
                {PRESETS.filter((p) => p.group === g).map((p) => <option key={p.id} value={p.id}>{p.label} — {p.hint}</option>)}
              </optgroup>)}
              <option value="custom">Custom…</option>
            </select>
          </label>
          {canvas.preset === "custom" && <div className="pair">
            <label className="ctl"><span>Width</span><CanvasDimension label="Canvas width" value={canvas.width}
              onChange={width => onCanvas({ ...canvas, width })} /></label>
            <span aria-hidden="true">×</span>
            <label className="ctl"><span>Height</span><CanvasDimension label="Canvas height" value={canvas.height}
              onChange={height => onCanvas({ ...canvas, height })} /></label>
          </div>}
          <label className="ctl"><span>Theme</span>
            <select aria-label="Canvas theme" value={canvas.theme ?? "broadside"} onChange={(e) => onCanvas({ ...canvas, theme: e.target.value as any })}>
              {THEME_PRESETS.map((t) => <option key={t.id} value={t.id}>{t.label}{t.hint ? ` — ${t.hint}` : ""}</option>)}
            </select>
          </label>
          <div className="settings-row">
            <label><input type="checkbox" checked={canvas.snap} onChange={(e) => onCanvas({ ...canvas, snap: e.target.checked })} /> Snap to grid</label>
            <select aria-label="Grid spacing" value={canvas.grid} disabled={!canvas.snap}
              onChange={(e) => onCanvas({ ...canvas, grid: +e.target.value })}>
              {[4, 8, 12, 16, 24].map((g) => <option key={g} value={g}>{g}px</option>)}
            </select>
          </div>
          <p>{canvas.width} × {canvas.height} px</p>
          <button className="chart-settings-link" onClick={() => { close(); onSettings(); }}>Chart tools & notifications <span aria-hidden="true">→</span></button>
        </div>}
      </Popover>
      <div className="zoom-control">
        <select aria-label="Canvas zoom" value={String(zoom)} onChange={(e) => onZoom(+e.target.value)}>
          {[0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5].map((z) => <option key={z} value={z}>{Math.round(z * 100)}%</option>)}
          {![0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5].includes(zoom) && <option value={zoom}>{Math.round(zoom * 100)}%</option>}
        </select>
        <button className="tgl" onClick={onFit} title="Zoom so the whole canvas fits">Fit</button>
      </div>
      <span className="sep" />
      <Popover label="Smart arrange" trigger="Arrange & Layout" className="arrange-popover">
        {(close) => <div className="arrange-preview">
          <div className="arrange-preview-scroll">
          <div className="eyebrow">COMPOSITION PREVIEW</div>
          <h3>What should this layout do?</h3>
          {aiAvailable && (
            <button className="ai-arrange-option" onClick={() => { close(); onRedesign(); }}><span className="eyebrow">Powered by AI</span><b>Reimagine with AI</b><span>See a better version with improved charts, comparisons, and storytelling. Preview, then apply.</span><strong>Explore the possibilities →</strong></button>
          )}
          <div className="arrangement-options" role="group" aria-label="Arrangement purpose">{ARRANGEMENTS.map(option => <button key={option.id} aria-label={option.label} aria-pressed={arrangement === option.id} onClick={() => setArrangement(option.id)}><b>{option.label}</b><span>{option.description}</span></button>)}</div>
          <p><b>{intent.label}</b>{addedSections > 0 ? ` · Adds ${addedSections} section headings.` : " · Keeps your existing sections."} Your notes and pinned sections stay intact.</p>
          {!tiles.length && <p>Add charts to the canvas, then choose how they should read together.</p>}
          {tiles.length > 0 && <p role="status">{changesLayout
            ? `${changedTiles} ${changedTiles === 1 ? "tile will move or resize" : "tiles will move or resize"}.${protectedCount ? ` ${protectedCount} ${protectedCount === 1 ? "tile stays" : "tiles stay"} in place because of pins.` : ""}`
            : protectedCount === tiles.length ? "All content is held in place by pins. Unpin a tile or section to rearrange it."
            : "This layout already fits. Choose another arrangement to explore a different presentation."}</p>}
          <svg viewBox={`0 0 ${canvas.width} ${bottom}`} role="img" aria-label="Proposed dashboard layout">
            {proposal.tiles.map(t => <g key={t.id}><title>{t.title ?? t.text ?? t.metrics.join(", ")}</title><rect x={t.layout.x} y={t.layout.y} width={t.layout.w} height={t.layout.h} rx={8}
              fill={t.pinned ? "var(--ink-3)" : t.kind === "heading" ? "var(--accent)" : "var(--surface-3, #dce5de)"} />{t.kind !== "heading" && <text x={t.layout.x + 12} y={t.layout.y + 28} fontSize="20" fill="var(--ink)">{(t.title ?? t.text ?? t.metrics.join(", ")).slice(0, Math.max(8, Math.floor(t.layout.w / 13)))}</text>}</g>)}
          </svg>
          </div>
          <footer className="arrange-preview-actions"><div className="story-actions"><button className="primary" disabled={!changesLayout} onClick={() => { applyComposition(); close(); }}>Apply layout</button><button onClick={close}>Keep current</button></div>
          <small>One undo restores the entire previous layout.</small></footer>
        </div>}
      </Popover>

      {/* The numbered step in the mode bar is the same action; this copy shows only where that bar's steps are hidden (narrow screens). */}
      {tiles.length > 0 && <button className="primary improve-compact" aria-label="Improve with AI" onClick={onRedesign}>Improve</button>}
      {beautify}
      <span className="spacer" />
      {sel.length > 0 && <div className="selection-tools">
      <span className="selinfo">{sel.length} selected</span>
      <button className="tgl" onClick={() => patch(t => ({ ...t, pinned: !sel.every(t => t.pinned) }))}>{sel.every(t => t.pinned) ? "Unpin" : "Pin position"}</button>
      {many && <div className="group">
        {([["left","Align left","M3 3v14M6 6h11v3H6zM6 12h7v3H6z"],
           ["hcenter","Align centre","M10 3v14M5 6h10v3H5zM7 12h6v3H7z"],
           ["right","Align right","M17 3v14M3 6h11v3H3zM7 12h7v3H7z"],
           ["top","Align top","M3 3h14M6 6h3v11H6zM12 6h3v7h-3z"],
           ["vcenter","Align middle","M3 10h14M6 5h3v10H6zM12 7h3v6h-3z"],
           ["bottom","Align bottom","M3 17h14M6 3h3v11H6zM12 7h3v7h-3z"]] as const)
          .map(([k, title, d]) => (
            <button key={k} title={title} onClick={() => align(k as any)}>
              <svg viewBox="0 0 20 20" width="14" height="14" fill="currentColor"><path d={d} /></svg>
            </button>
          ))}
        <button title="Distribute horizontally" onClick={() => distribute("x")}
                disabled={sel.length < 3}>⇹</button>
        <button title="Distribute vertically" onClick={() => distribute("y")}
                disabled={sel.length < 3}>⇳</button>
      </div>}

      <div className="group">
        <button title="Bring to front" onClick={() => layer("front")}>⬆︎</button>
        <button title="Send to back" onClick={() => layer("back")}>⬇︎</button>
      </div>

      </div>}
    </div>
  );
}
