import type { CSSProperties } from 'react';
import {
  Activity, AlignHorizontalDistributeCenter, AppWindow, ArrowDown, ArrowLeft, ArrowRight, Bell, Blocks, Bold, BookOpen,
  Bot, CalendarClock, ChartNoAxesColumn, Check, ChevronDown, ChevronLeft, ChevronRight, CircleQuestionMark, Clock,
  Coins, Copy, CornerDownRight, CornerLeftUp, Database, DoorOpen, Download, Ellipsis, ExternalLink, Eye, Factory, FileText,
  FlaskConical, Folder, Frame, GitBranch, Globe, Hand, Hash, History, Image, IndentDecrease, IndentIncrease, Info,
  Italic, KeyRound, Layers, LayoutGrid, LayoutTemplate, Link, List, ListChecks, ListOrdered, ListTodo, LogIn, LogOut,
  Maximize, Maximize2, Menu, MessageSquare, Mic, Minimize2, Minus, Moon, MousePointer2, MoveUpRight, Network,
  NotebookText, Orbit, PanelLeft, Pause, Pencil, Play, Plug, Plus, Power, Redo2, RefreshCw, RemoveFormatting, Rows3,
  ScrollText, Search, Send, Server, Share2, ShieldCheck, SlidersHorizontal, Spline, Square, StickyNote, Strikethrough,
  Sun, Terminal, TextQuote, Trash2, TriangleAlert, Type, Underline, Undo2, Upload, UserCheck, Users, Workflow, Wrench,
  X, Zap, ZoomIn,
} from 'lucide-react';

/** Every icon in the app, from Lucide (ISC licence). One name per meaning: add a name here rather than drawing a new path. */
const ICONS = {
  // Actions
  undo: Undo2, redo: Redo2, minus: Minus, plus: Plus, check: Check, close: X,
  search: Search, zoom: ZoomIn, fit: Maximize, expand: Maximize2, collapse: Minimize2, refresh: RefreshCw,
  copy: Copy, trash: Trash2, download: Download, upload: Upload, share: Share2, external: ExternalLink, more: Ellipsis,
  play: Play, pause: Pause, power: Power, send: Send, mic: Mic,
  // Direction
  arrow: ArrowRight, back: ArrowLeft, down: ArrowDown, up: CornerLeftUp, child: CornerDownRight, chevronDown: ChevronDown,
  chevronLeft: ChevronLeft, chevronRight: ChevronRight, menu: Menu, sidebar: PanelLeft,
  // Status and time
  info: Info, help: CircleQuestionMark, alert: TriangleAlert, activity: Activity, clock: Clock, calendar: CalendarClock,
  history: History, usage: ChartNoAxesColumn, coins: Coins, bell: Bell, eye: Eye, sun: Sun,
  moon: Moon,
  // Things in the workspace
  agent: Bot, crew: Users, network: Network, workflow: Workflow, git: GitBranch, tool: Wrench,
  skill: ScrollText, database: Database, approval: UserCheck, input: LogIn, output: LogOut, plug: Plug,
  globe: Globe, server: Server, key: KeyRound, shield: ShieldCheck, test: FlaskConical, settings: ListChecks,
  sliders: SlidersHorizontal, tower: Factory, planet: Orbit,
  // Places and views
  grid: LayoutGrid, list: List, focus: Square, canvas: Frame, template: LayoutTemplate, arrange: AlignHorizontalDistributeCenter,
  terminal: Terminal, message: MessageSquare, hash: Hash, folder: Folder, file: FileText, book: BookOpen,
  notebook: NotebookText, image: Image, preview: AppWindow, link: Link,
  // Canvas tools and diagram blocks
  cursor: MousePointer2, hand: Hand, note: StickyNote, text: Type, square: Square, edit: Pencil,
  diagonal: MoveUpRight, connect: Spline, blocks: Blocks, gateway: DoorOpen, cache: Zap, queue: Rows3,
  layers: Layers,
  // Text formatting
  bold: Bold, italic: Italic, underline: Underline, strike: Strikethrough, bullets: List, numbers: ListOrdered,
  checklist: ListTodo, outdent: IndentDecrease, indent: IndentIncrease, quote: TextQuote, clear: RemoveFormatting,
} as const;

export type IconName = keyof typeof ICONS;

/** Line weight in screen pixels, the same at every icon size. */
const STROKE_PX = 1.5;

interface IconProps {
  readonly name: IconName;
  readonly size?: number;
  readonly className?: string;
  readonly style?: CSSProperties;
}

export function Icon({ name, size = 18, className, style }: IconProps) {
  const Glyph = ICONS[name];
  return <Glyph size={size} strokeWidth={STROKE_PX} absoluteStrokeWidth className={className} style={style} aria-hidden="true" />;
}
