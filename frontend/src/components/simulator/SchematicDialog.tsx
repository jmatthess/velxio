import { useEffect, useId, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { boardDisplayName, type BoardInstance } from '../../types/board';
import type { Wire } from '../../types/wire';
import type { Component } from '../../store/useSimulatorStore';
import type { ComponentRegistry } from '../../services/ComponentRegistry';
import { isBreadboard } from '../../utils/breadboardNets';
import { isJunction } from '../../utils/junction';
import { schematicNets } from './schematicNets';
import { routeSchematic, type SchematicPort } from './routeSchematic';
import './SchematicDialog.css';

type Symbol = { pins: [string, string]; path: string };
const resistor: Symbol = { pins: ['1', '2'], path: 'M70 0h24v-6h40v12H94V0m40 0h24' };
const ledPath = 'M70 0h36m0-8 16 8-16 8zM122-8v16m0-8h36M114-13l9-9m-5 0h5v5m0 4 9-9m-5 0h5v5';
const led: Symbol = { pins: ['A', 'C'], path: ledPath };
const switchSymbol: Symbol = {
  pins: ['SW1', 'SW2'],
  path: 'M70 0h34m20 0h34m-54 0 18-12m-18 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0m16 0a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
};
const illuminated = [switchSymbol, { pins: ['LED+', 'LED-'], path: ledPath }] satisfies Symbol[];
const symbolSets: Record<string, Symbol[]> = {
  led: [led],
  resistor: [resistor],
  'illuminated-pushbutton-16mm': illuminated,
  'illuminated-pushbutton-mini-power': illuminated,
};

interface Props {
  boards: BoardInstance[];
  components: Component[];
  wires: Wire[];
  registry: ComponentRegistry;
  onClose: () => void;
  saveSchematic?: (svg: string) => void;
}

const MARGIN = 24;
const CARD_WIDTH = 200;
const COLUMN_GAP = 104;
const TITLE_HEIGHT = 50;
const ROW_HEIGHT = 32;
const TOP = 104;
const BOTTOM_GAP = 34;
const PIN_ORDER = new Intl.Collator('en', { numeric: true });
const SVG_NS = 'http://www.w3.org/2000/svg';

function partSymbolSet(metadataId: string, nets: ReadonlyMap<string, string>) {
  const symbols = metadataId.startsWith('resistor-') ? [resistor] : symbolSets[metadataId];
  if (
    symbols &&
    [...nets.keys()].every((pin) => symbols.some((symbol) => symbol.pins.includes(pin)))
  ) {
    return symbols;
  }
  return [];
}

function wrapTitle(title: string): string[] {
  return title.match(/.{1,32}(?:\s|$)|.{1,32}/g)?.map((line) => line.trim()) ?? [];
}

function layoutSchematic({
  boards,
  components,
  wires,
  registry,
}: Omit<Props, 'onClose' | 'saveSchematic'>) {
  const nets = schematicNets(boards, components, wires);
  const boardNets = new Set(boards.flatMap((board) => [...(nets.get(board.id)?.values() ?? [])]));
  const entries = [
    ...boards.map((board) => ({
      id: board.id,
      title: boardDisplayName(board),
      type: '',
      value: '',
    })),
    ...components
      .filter((part) => !isJunction(part.metadataId) && !isBreadboard(part.metadataId))
      .map((part) => {
        const metadata = registry.getById(part.metadataId);
        const raw = part.properties.value ?? metadata?.defaultValues?.value;
        const value = typeof raw === 'number' || typeof raw === 'string' ? String(raw) : '';
        const title = metadata?.name ?? part.metadataId;
        return { id: part.id, title, type: part.metadataId, value };
      }),
  ];
  const prepared = entries.map((entry) => {
    const pins = nets.get(entry.id) ?? new Map<string, string>();
    let symbols = partSymbolSet(entry.type, pins);
    if (
      symbols[0] === resistor &&
      boardNets.has(pins.get('2') ?? '') &&
      !boardNets.has(pins.get('1') ?? '')
    ) {
      symbols = [{ ...resistor, pins: ['2', '1'] }];
    }
    const rows = [...pins.keys()].sort(PIN_ORDER.compare);
    const title = wrapTitle(entry.title);
    const headerHeight = TITLE_HEIGHT + Math.max(title.length - 1, 0) * 17;
    const height = headerHeight + (symbols.length || rows.length || 1) * ROW_HEIGHT + 10;
    return { ...entry, title, headerHeight, height, pins, symbols, rows };
  });
  const isResistor = (part: (typeof prepared)[number]) => part.symbols[0]?.path === resistor.path;
  const modules = prepared.filter((part) => part.type && !isResistor(part));
  const resistors = prepared.filter(isResistor);
  const hasMiddleColumn = resistors.length > 0 && modules.length > 0;
  const xAt = (column: number) => 56 + column * (CARD_WIDTH + COLUMN_GAP);
  const positions = new Map<string, { x: number; y: number }>();
  const stack = (parts: typeof prepared, x: number) => {
    let y = TOP;
    for (const part of parts) {
      positions.set(part.id, { x, y });
      y += part.height + BOTTOM_GAP;
    }
  };
  stack(
    prepared.filter((part) => !part.type),
    xAt(0),
  );
  stack(modules, xAt(hasMiddleColumn ? 2 : 1));
  const moduleY = new Map<string, number>();
  for (const part of modules) {
    const y = positions.get(part.id)!.y;
    for (const net of part.pins.values()) if (!moduleY.has(net)) moduleY.set(net, y);
  }
  const targetY = (part: (typeof prepared)[number]) => {
    const nets = [...part.pins.values()].filter((net) => !net.endsWith(' · GND'));
    return Math.min(...nets.map((net) => moduleY.get(net) ?? Infinity));
  };
  let resistorY = TOP;
  for (const part of resistors.sort((a, b) => targetY(a) - targetY(b))) {
    const target = targetY(part);
    const y = Number.isFinite(target) ? Math.max(target, resistorY) : resistorY;
    positions.set(part.id, { x: xAt(1), y });
    resistorY = y + part.height + BOTTOM_GAP;
  }
  const cards = prepared.map((part) => {
    const { x, y } = positions.get(part.id)!;
    const rowY = (index: number) => y + part.headerHeight + 19 + index * ROW_HEIGHT;
    const ports = new Map<string, SchematicPort>();
    if (part.symbols.length) {
      part.symbols.forEach(({ pins: [left, right] }, index) => {
        ports.set(left, { x, y: rowY(index), side: -1, net: part.pins.get(left) });
        ports.set(right, { x: x + CARD_WIDTH, y: rowY(index), side: 1, net: part.pins.get(right) });
      });
    } else {
      const side = part.type ? -1 : 1;
      part.rows.forEach((pin, index) =>
        ports.set(pin, {
          x: side < 0 ? x : x + CARD_WIDTH,
          y: rowY(index),
          side,
          net: part.pins.get(pin),
        }),
      );
    }
    return { ...part, x, y, ports };
  });
  const routes = routeSchematic(
    cards.flatMap((card) => [...card.ports.values()]),
    cards.map(({ x, y, height }) => ({ x, y, h: height, w: CARD_WIDTH })),
  );
  return {
    cards,
    ...routes,
    width: Math.max(
      500,
      ...cards.map((card) => card.x + CARD_WIDTH + 66),
      ...routes.segments.flatMap(({ a, b }) => [a.x + 30, b.x + 30]),
    ),
    height: Math.max(
      128,
      ...cards.map((card) => card.y + card.height + MARGIN),
      ...routes.segments.flatMap(({ a, b }) => [a.y + 24, b.y + 24]),
    ),
  };
}

function Port({
  port,
  fallback,
  multipleGrounds,
}: {
  port: SchematicPort;
  fallback: Set<string>;
  multipleGrounds: boolean;
}) {
  if (!port.net) return <circle cx={port.x} cy={port.y} r="2.4" stroke="#182639" fill="#fff" />;
  const ground = port.net.endsWith(' · GND');
  if (!ground && !fallback.has(port.net)) return null;
  const { x, y, side } = port;
  const end = x + 13 * side;
  if (ground)
    return (
      <g stroke="#182639" fill="none">
        <path d={`M${x} ${y}H${end}v9m-6 0h12m-10 3h8m-6 3h4`} />
        {multipleGrounds && (
          <text x={end} y={y + 25} textAnchor="middle" stroke="none" fill="#182639" fontSize="9">
            {port.net}
          </text>
        )}
      </g>
    );
  return (
    <g>
      <path d={`M${x} ${y}H${end}`} stroke="#182639" />
      <text x={end + side * 2} y={y - 4} textAnchor={side === 1 ? 'start' : 'end'} fontSize="9">
        {port.net.split(' · ')[0]}
      </text>
    </g>
  );
}

export function SchematicDialog({
  boards,
  components,
  wires,
  registry,
  onClose,
  saveSchematic,
}: Props) {
  const { t } = useTranslation();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const { cards, width, height, segments, crossings, joins, fallback } = useMemo(
    () => layoutSchematic({ boards, components, wires, registry }),
    [boards, components, wires, registry],
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  const exportSvg = () => {
    if (!svgRef.current) return;
    const svg = new XMLSerializer().serializeToString(svgRef.current);
    if (saveSchematic) {
      saveSchematic(svg);
      return;
    }
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'velxio-schematic.svg';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const heading = t('editor.canvas.schematic', 'Schematic');
  const legend = t(
    'editor.schematic.legend',
    'Dots mark junctions. Gaps mark crossings. Matching net labels connect separate runs.',
  );
  const multipleGrounds =
    new Set(
      cards.flatMap((card) => [...card.pins.values()].filter((net) => net.endsWith(' · GND'))),
    ).size > 1;
  const scope = t(
    'editor.schematic.scope',
    'Project wiring only. Connected pins are shown on module blocks.',
  );
  const noWires = t('editor.schematic.noConnections', 'No connected pins');
  return (
    <dialog
      className="schematic-dialog"
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={onClose}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header className="schematic-dialog-header">
        <h2 id={titleId}>{heading}</h2>
        <button
          type="button"
          className="canvas-serial-btn"
          onClick={exportSvg}
          disabled={!cards.length}
        >
          {t('editor.schematic.export', 'Export SVG')}
        </button>
        <button type="button" className="canvas-serial-btn" onClick={onClose}>
          {t('editor.schematic.close', 'Close')}
        </button>
      </header>
      <div className="schematic-sheet" role="region" aria-label={heading} tabIndex={0}>
        <svg
          ref={svgRef}
          xmlns={SVG_NS}
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={heading}
          fontFamily="system-ui, sans-serif"
          fontSize="12"
          fill="#182639"
        >
          <title>{heading}</title>
          <desc>
            {legend} {scope}
          </desc>
          <rect width={width} height={height} fill="#fff" />
          <text x={MARGIN} y="30" fontSize="20" fontWeight="700">
            {heading}
          </text>
          <text x={MARGIN} y="51">
            {legend}
          </text>
          <text x={MARGIN} y="68">
            {scope}
          </text>
          <g fill="none" stroke="#182639" strokeWidth="1.2" data-schematic-wires="">
            {segments.map(({ a, b, net }, index) => (
              <line key={index} x1={a.x} y1={a.y} x2={b.x} y2={b.y} data-net={net}>
                <title>{net}</title>
              </line>
            ))}
          </g>
          {crossings.map(({ x, y }) => (
            <g key={`${x},${y}`} data-schematic-crossing="">
              <rect x={x - 3} y={y - 3} width="6" height="6" fill="#fff" />
              <path d={`M${x} ${y - 4}v8`} stroke="#182639" strokeWidth="1.2" />
            </g>
          ))}
          {joins.map(({ x, y }) => (
            <circle key={`${x},${y}`} cx={x} cy={y} r="2.5" data-schematic-junction="" />
          ))}
          {cards.map((card) => (
            <g key={card.id}>
              <g transform={`translate(${card.x} ${card.y})`}>
                <title>{card.id}</title>
                {!card.symbols.length && (
                  <rect width={CARD_WIDTH} height={card.height} fill="#fff" stroke="#182639" />
                )}
                {card.symbols.length > 1 && (
                  <rect
                    width={CARD_WIDTH}
                    height={card.height}
                    fill="#fff"
                    stroke="#8794a4"
                    strokeDasharray="4 3"
                  />
                )}
                {card.title.map((line, index) => (
                  <text key={index} x="10" y={19 + index * 17} fontWeight="700">
                    {line}
                  </text>
                ))}
                <text x="10" y={card.headerHeight - 12} fill="#394d63">
                  {card.id.length > 22 ? `${card.id.slice(0, 19)}…` : card.id}
                </text>
                {card.value && (
                  <text x={CARD_WIDTH - 10} y={card.headerHeight - 12} textAnchor="end">
                    {card.value.slice(0, 11)}
                    {card.symbols[0]?.path === resistor.path && !card.value.includes('Ω')
                      ? ' Ω'
                      : ''}
                  </text>
                )}
                {!card.symbols.length && (
                  <path d={`M0 ${card.headerHeight}h${CARD_WIDTH}`} stroke="#8794a4" />
                )}
                {card.symbols.map(({ pins: [from, to], path }, index) => (
                  <g
                    key={from}
                    transform={`translate(0 ${card.headerHeight + 19 + index * ROW_HEIGHT})`}
                  >
                    <path
                      d={`${path} M0 0h70m88 0h${CARD_WIDTH - 158}`}
                      fill="none"
                      stroke="#182639"
                      strokeWidth="1.2"
                    />
                    <text x="52" y="-5" textAnchor="end" fontSize="9">
                      {from}
                    </text>
                    <text x="156" y="-5" fontSize="9">
                      {to}
                    </text>
                  </g>
                ))}
                {!card.symbols.length &&
                  card.rows.map((pin, index) => (
                    <g
                      key={pin}
                      transform={`translate(0 ${card.headerHeight + 19 + index * ROW_HEIGHT})`}
                    >
                      <title>{pin}</title>
                      <text
                        x={card.type ? 15 : CARD_WIDTH - 15}
                        y="4"
                        textAnchor={card.type ? 'start' : 'end'}
                      >
                        {pin.length > 22 ? `${pin.slice(0, 19)}…` : pin}
                      </text>
                    </g>
                  ))}
                {!card.symbols.length && !card.rows.length && (
                  <text x="10" y={card.headerHeight + 22}>
                    {noWires}
                  </text>
                )}
              </g>
              {[...card.ports].map(([pin, port]) => (
                <Port key={pin} port={port} fallback={fallback} multipleGrounds={multipleGrounds} />
              ))}
            </g>
          ))}
        </svg>
      </div>
    </dialog>
  );
}
