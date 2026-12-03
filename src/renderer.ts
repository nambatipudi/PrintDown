import MarkdownIt from 'markdown-it';
import vscodeKatex from '@vscode/markdown-it-katex';
import DOMPurify from 'dompurify';
import { Graph, ModelXmlSerializer } from '@maxgraph/core';
// CodeMirror imports
import { EditorState, Compartment } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { search, searchKeymap } from '@codemirror/search';

// Declare the APIs exposed by preload script
declare global {
  interface Window {
    webUtils: {
      getPathForFile: (file: File) => string;
    };
    filePicker: {
      pickFile: () => Promise<string[] | null>;
    };
    markdownMerge: {
      pickFiles: () => Promise<string[]>;
      pickDestination: (defaultFileName: string) => Promise<{ canceled: boolean; filePath?: string }>;
    };
    fileSystem: {
      readFile: (filePath: string) => Promise<{ success: boolean; content?: string; error?: string }>;
      writeFile: (filePath: string, content: string) => Promise<{ success: boolean; error?: string }>;
    };
    fileAccess: {
      claimDroppedFile: (filePath: string) => Promise<boolean>;
    };
    session: {
      save: (sessionData: any) => Promise<any>;
    };
    printExport: {
      exportPDF: (filePath: string, themeData?: any, pageSettings?: any, automaticOutput?: boolean) => Promise<string | null>;
      exportEPUB: (filePath: string, payload: any, automaticOutput?: boolean) => Promise<string | null>;
      fetchEPUBImage: (filePath: string, source: string) => Promise<{
        success: boolean;
        base64?: string;
        mediaType?: string;
        error?: string;
      }>;
    };
    headlessConversion: {
      onStart: (callback: (filePath: string) => void) => void;
      complete: (success: boolean, error?: string) => Promise<void>;
    };
    menuEvents: {
      onMenuOpen: (callback: () => void) => void;
      onMenuExportPDF: (callback: () => void) => void;
      onMenuConvertFolderToPDF: (callback: (filePaths: string[]) => void) => void;
      onMenuExportEPUB: (callback: () => void) => void;
      onMenuConvertFileToEPUB: (callback: (filePath: string) => void) => void;
      onMenuConvertFolderToEPUB: (callback: (filePaths: string[]) => void) => void;
      onMenuMergeMarkdown: (callback: () => void) => void;
      onMenuCopyDebugLogs: (callback: () => void) => void;
      onRestoreSession: (callback: (event: any, session: any) => void) => void;
      onOpenFileFromSystem: (callback: (event: any, filePath: string) => void) => void;
      onMenuFontIncrease: (callback: () => void) => void;
      onMenuFontDecrease: (callback: () => void) => void;
      onMenuFontReset: (callback: () => void) => void;
      onMenuThemeChange: (callback: (event: any, theme: string) => void) => void;
      onMenuToggleTOC: (callback: () => void) => void;
      onMenuSave: (callback: () => void) => void;
    };
    menuState: {
      setFileActionsEnabled: (enabled: boolean) => Promise<void>;
    };
      themeAPI: {
        setCurrentTheme: (themeName: string) => Promise<void>;
      };
    clipboard: {
      writeText: (text: string) => void;
    };
    protocolDirs: {
      allow: (dirPath: string) => Promise<void>;
      disallow: (dirPath: string) => Promise<void>;
      allowFiles: (documentPath: string, filePaths: string[]) => Promise<string[]>;
      disallowFiles: (documentPath: string) => Promise<void>;
    };
    fileWatch: {
      watchFile: (filePath: string) => Promise<{ success: boolean; error?: string }>;
      unwatchFile: (filePath: string) => Promise<{ success: boolean; error?: string }>;
      getFileStats: (filePath: string) => Promise<{ success: boolean; mtime?: number; size?: number; error?: string }>;
      onFileChanged: (callback: (filePath: string) => void) => void;
    };
    appVersion: () => Promise<string>;
    MathJax: any;
    mermaid: any;
    Diagram: any;
  }
}

interface Tab {
  filePath: string;
  content: string;
  title: string;
  isRendered?: boolean; // Track if tab has been rendered
  tocItems?: TOCItem[]; // Table of contents items
  isDirty?: boolean; // Track unsaved changes
  lastModified?: number; // Track when file was last loaded/saved (mtime)
}

interface TOCItem {
  id: string;
  text: string;
  level: number;
  element?: HTMLElement;
}

const tabs: Tab[] = [];
let activeTabIndex = -1;
let sessionRestored = false; // Flag to prevent multiple session restorations
let isEditMode = false;
let editorElement: HTMLTextAreaElement | null = null;
let cmView: EditorView | null = null; // CodeMirror instance
let editableCompartment = new Compartment(); // For toggling editable state
let editToggleButton: HTMLButtonElement | null = null;
let refreshButton: HTMLButtonElement | null = null;
let renderDebounceHandle: number | null = null;
const RENDER_DEBOUNCE_MS = 250;
const SESSION_SAVE_DEBOUNCE_MS = 1500;
let sessionSaveHandle: number | null = null;
let currentThemeBaseFontSize = '16px';
let renderGeneration = 0;

type PageSizePreset = 'A4' | 'A3' | 'Letter' | 'Legal' | 'Custom';

interface PageSettings {
  size: PageSizePreset;
  customWidthMm: number;
  customHeightMm: number;
  orientation: 'portrait' | 'landscape';
  marginsMm: { top: number; bottom: number; left: number; right: number };
  pageView: boolean;
}

const defaultPageSettings: PageSettings = {
  size: 'A4',
  customWidthMm: 210,
  customHeightMm: 297,
  orientation: 'portrait',
  marginsMm: { top: 15, bottom: 15, left: 12, right: 12 },
  pageView: false,
};


function normalizeSvgCodeFences(md: string): string {
  // Some generated documents wrap SVG in triple-backtick fences, which makes
  // markdown-it render it as code instead of HTML. If a fenced block is pure
  // SVG markup, unwrap it so the SVG renders normally.
  const fencedBlockRegex = /(^|\n)[ \t]*```(?:svg|xml|html)?[^\n]*\n([\s\S]*?)\n[ \t]*```(?=\n|$)/gi;
  return md.replace(fencedBlockRegex, (fullMatch, prefix, body) => {
    const trimmed = body.trim();
    if (/^<svg\b[\s\S]*<\/svg>$/i.test(trimmed)) {
      return `${prefix}${trimmed}`;
    }
    return fullMatch;
  });
}

function normalizeDocumentHtmlAndSvg(md: string): string {
  let normalized = md;

  // Markdown files are fragments. Document-level wrappers can confuse block parsing
  // and make the rest of the document render as a single malformed HTML block.
  normalized = normalized
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<\/?html[^>]*>/gi, '')
    .replace(/<\/?head[^>]*>/gi, '')
    .replace(/<\/?body[^>]*>/gi, '');

  // Ensure inline SVG explicitly declares the SVG namespace.
  normalized = normalized.replace(
    /<svg(?![^>]*\bxmlns\s*=\s*['"]http:\/\/www\.w3\.org\/2000\/svg['"])([^>]*)>/gi,
    '<svg xmlns="http://www.w3.org/2000/svg"$1>'
  );

  // If an SVG opening tag is left unclosed, markdown-it may treat everything after
  // it as raw HTML, which looks like a truncated document. Close unmatched SVG tags.
  const openSvgCount = (normalized.match(/<svg\b[^>]*>/gi) || []).length;
  const closeSvgCount = (normalized.match(/<\/svg>/gi) || []).length;
  const missingClosers = openSvgCount - closeSvgCount;
  if (missingClosers > 0) {
    normalized += `\n${'</svg>\n'.repeat(missingClosers)}`;
  }

  return normalized;
}

// Initialize markdown-it with VS Code-compatible math parsing via @vscode/markdown-it-katex.
// The plugin handles tokenization; we override its KaTeX renderers below to emit
// MathJax carrier delimiters instead.
const md = new MarkdownIt({
  html: true,
  breaks: true,
  linkify: true,
  typographer: true
}).use(vscodeKatex, {
  enableFencedBlocks: true,
});

// Override KaTeX renderer rules — emit MathJax carrier delimiters instead of KaTeX HTML.
const escapeTex = (tex: string) => md.utils.escapeHtml(tex);

const renderInlineMath = (tokens: any[], idx: number) => {
  return `\\(${escapeTex(tokens[idx].content)}\\)`;
};

const renderDisplayMath = (tokens: any[], idx: number) => {
  return `<div class="math-display">\\[${escapeTex(tokens[idx].content)}\\]</div>\n`;
};

md.renderer.rules.math_inline = renderInlineMath;
md.renderer.rules.math_inline_block = renderDisplayMath;
md.renderer.rules.math_block = renderDisplayMath;
md.renderer.rules.math_inline_bare_block = renderDisplayMath;

// Override fence renderer only for ```math blocks; delegate everything else to the original.
const originalFence = md.renderer.rules.fence!;
md.renderer.rules.fence = (tokens: any[], idx: number, options: any, env: any, self: any) => {
  if (tokens[idx].info.trim().toLowerCase() === 'math') {
    return renderDisplayMath(tokens, idx);
  }
  return originalFence(tokens, idx, options, env, self);
};

const markdownSanitizerConfig = {
  ADD_TAGS: ['mjx-container', 'mjx-math', 'mjx-mrow', 'mjx-mo', 'mjx-mi', 'mjx-mn',
             'mjx-msup', 'mjx-msub', 'mjx-msubsup', 'mjx-mfrac', 'mjx-sqrt',
             'mjx-mtext', 'mjx-mspace', 'mjx-merror', 'mjx-semantics',
             'math', 'mrow', 'mi', 'mo', 'mn', 'msup', 'msub', 'msubsup',
             'mfrac', 'msqrt', 'mtext', 'mspace', 'semantics', 'annotation',
             'foreignObject', 'svg', 'defs', 'marker', 'polygon', 'polyline', 'ellipse',
             'line', 'path', 'g', 'text', 'tspan', 'use'],
  ADD_ATTR: ['jax', 'display', 'style', 'class', 'id', 'data-original-src',
             'xmlns', 'xmlns:xlink', 'viewBox', 'preserveAspectRatio', 'focusable',
             'aria-hidden', 'role', 'tabindex', 'href', 'xlink:href',
             'data-drawio-xml', 'data-drawio-content', 'data-drawio-rendered',
             'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'rx', 'ry', 'r', 'd',
             'width', 'height', 'points', 'fill', 'fill-opacity', 'stroke', 'stroke-width',
             'stroke-dasharray', 'text-anchor', 'font-size', 'font-weight', 'font-family', 'marker-end',
             'markerWidth', 'markerHeight', 'refX', 'refY', 'orient',
             'checked', 'disabled', 'type'],
  // Local images are served through the printdown:// protocol, which DOMPurify
  // would otherwise strip along with the rest of its default URI allowlist.
  ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|printdown):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
  FORCE_BODY: false,
};

function sanitizeRenderedHtml(html: string): string {
  return DOMPurify.sanitize(html, markdownSanitizerConfig);
}

// Simple YAML frontmatter extractor for MathJax macros
function extractFrontmatter(markdown: string) {
  if (!markdown.startsWith('---')) return { body: markdown, macros: {} as Record<string, string> };
  const end = markdown.indexOf('\n---', 3);
  if (end === -1) return { body: markdown, macros: {} as Record<string, string> };
  const front = markdown.slice(3, end).trim(); // between the --- markers
  const bodyStart = markdown.indexOf('\n', end + 4);
  const body = bodyStart === -1 ? '' : markdown.slice(bodyStart + 1);
  const macros: Record<string, string> = {};
  let inMacros = false;
  front.split('\n').forEach(line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (/^macros\s*:\s*$/i.test(trimmed)) {
      inMacros = true;
      return;
    }
    if (!inMacros) return;
    const match = trimmed.match(/^([A-Za-z][A-Za-z0-9]*)\s*:\s*(.+)$/);
    if (match) {
      const [, name, value] = match;
      macros[name] = value;
    }
  });

  return { body, macros };
}

function applyMathJaxMacros(macros: Record<string, string>) {
  if (!macros || Object.keys(macros).length === 0) return;
  const mj = (window as any).MathJax;
  const texConfig = mj?.config?.tex;
  if (!texConfig) return;
  texConfig.macros = { ...(texConfig.macros || {}), ...macros };
  // Refresh MathJax so new macros are honored
  if (mj.texReset) mj.texReset();
  if (mj.typesetClear) mj.typesetClear();
}


// Declare MathJax window object
declare global {
  interface Window {
    MathJax: any;
  }
}

// Track current theme
let currentThemeName: keyof typeof themes = 'dark';

// Theme definitions
const themes = {
  dark: {
    body: '#1e1e1e',
    content: '#1e1e1e',
    text: '#d4d4d4',
    heading: '#4ec9b0',
    link: '#4fc3f7',
    codeBg: '#2d2d30',
    codeText: '#ce9178',
    quoteBg: 'rgba(255, 255, 255, 0.03)',
    quoteBorder: '#4fc3f7',
    quoteText: '#b0b0b0',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    codeFontFamily: '"Consolas", "Monaco", "Courier New", monospace',
    fontSize: '16px',
    lineHeight: '1.6'
  },
  light: {
    body: '#ffffff',
    content: '#ffffff',
    text: '#24292e',
    heading: '#0366d6',
    link: '#0366d6',
    codeBg: '#f6f8fa',
    codeText: '#d73a49',
    quoteBg: '#f6f8fa',
    quoteBorder: '#0366d6',
    quoteText: '#6a737d',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    codeFontFamily: '"Consolas", "Monaco", "Courier New", monospace',
    fontSize: '16px',
    lineHeight: '1.6'
  },
  sepia: {
    body: '#f4ecd8',
    content: '#f4ecd8',
    text: '#5b4636',
    heading: '#8b6914',
    link: '#aa6708',
    codeBg: '#e8dcc0',
    codeText: '#aa6708',
    quoteBg: '#e8dcc0',
    quoteBorder: '#aa6708',
    quoteText: '#7d6c56',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    codeFontFamily: '"Consolas", "Monaco", "Courier New", monospace',
    fontSize: '16px',
    lineHeight: '1.6'
  },
  nord: {
    body: '#2e3440',
    content: '#2e3440',
    text: '#d8dee9',
    heading: '#88c0d0',
    link: '#81a1c1',
    codeBg: '#3b4252',
    codeText: '#a3be8c',
    quoteBg: '#3b4252',
    quoteBorder: '#88c0d0',
    quoteText: '#d8dee9',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    codeFontFamily: '"Consolas", "Monaco", "Courier New", monospace',
    fontSize: '16px',
    lineHeight: '1.6'
  },
  dracula: {
    body: '#282a36',
    content: '#282a36',
    text: '#f8f8f2',
    heading: '#ff79c6',
    link: '#8be9fd',
    codeBg: '#44475a',
    codeText: '#50fa7b',
    quoteBg: '#44475a',
    quoteBorder: '#bd93f9',
    quoteText: '#f8f8f2',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    codeFontFamily: '"Consolas", "Monaco", "Courier New", monospace',
    fontSize: '16px',
    lineHeight: '1.6'
  },
  'solarized-light': {
    body: '#fdf6e3',
    content: '#fdf6e3',
    text: '#657b83',
    heading: '#268bd2',
    link: '#2aa198',
    codeBg: '#eee8d5',
    codeText: '#cb4b16',
    quoteBg: '#eee8d5',
    quoteBorder: '#268bd2',
    quoteText: '#93a1a1',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    codeFontFamily: '"Consolas", "Monaco", "Courier New", monospace',
    fontSize: '16px',
    lineHeight: '1.6'
  },
  github: {
    body: '#ffffff',
    content: '#ffffff',
    text: '#24292f',
    heading: '#1f2328',
    link: '#0969da',
    codeBg: '#f6f8fa',
    codeText: '#cf222e',
    quoteBg: '#f6f8fa',
    quoteBorder: '#d0d7de',
    quoteText: '#57606a',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    codeFontFamily: '"Consolas", "Monaco", "Courier New", monospace',
    fontSize: '16px',
    lineHeight: '1.6'
  },
  monokai: {
    body: '#272822',
    content: '#272822',
    text: '#f8f8f2',
    heading: '#f92672',
    link: '#66d9ef',
    codeBg: '#3e3d32',
    codeText: '#a6e22e',
    quoteBg: '#3e3d32',
    quoteBorder: '#f92672',
    quoteText: '#f8f8f2',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    codeFontFamily: '"Consolas", "Monaco", "Courier New", monospace',
    fontSize: '16px',
    lineHeight: '1.6'
  },
  literary: {
    body: '#f9f7f4',
    content: '#f9f7f4',
    text: '#2c2416',
    heading: '#8b4513',
    link: '#c65d2b',
    codeBg: '#f0ebe3',
    codeText: '#8b4513',
    quoteBg: '#f0ebe3',
    quoteBorder: '#c65d2b',
    quoteText: '#5d4e37',
    fontFamily: '"Times New Roman", "Georgia", "Garamond", "Book Antiqua", serif',
    codeFontFamily: '"Consolas", "Monaco", "SF Mono", "Menlo", "Courier New", monospace',
    fontSize: '18px',
    lineHeight: '1.8'
  },
  terminal: {
    body: '#0c0c0c',
    content: '#0c0c0c',
    text: '#00ff00',
    heading: '#00ff00',
    link: '#00ffff',
    codeBg: '#1a1a1a',
    codeText: '#00ff00',
    quoteBg: '#1a1a1a',
    quoteBorder: '#00ff00',
    quoteText: '#00cc00',
    fontFamily: '"Consolas", "SF Mono", "Monaco", "Menlo", "Liberation Mono", "Courier New", monospace',
    codeFontFamily: '"Consolas", "SF Mono", "Monaco", "Menlo", "Liberation Mono", monospace',
    fontSize: '15px',
    lineHeight: '1.5'
  },
  oceanic: {
    body: '#1b2b34',
    content: '#1b2b34',
    text: '#cdd3de',
    heading: '#6699cc',
    link: '#5fb3b3',
    codeBg: '#343d46',
    codeText: '#99c794',
    quoteBg: '#343d46',
    quoteBorder: '#5fb3b3',
    quoteText: '#a7adba',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Roboto", "Helvetica Neue", Arial, sans-serif',
    codeFontFamily: '"Consolas", "SF Mono", "Monaco", "Menlo", monospace',
    fontSize: '16px',
    lineHeight: '1.7'
  },
  newspaper: {
    body: '#ffffff',
    content: '#ffffff',
    text: '#1a1a1a',
    heading: '#000000',
    link: '#0051a5',
    codeBg: '#f5f5f5',
    codeText: '#d32f2f',
    quoteBg: '#f5f5f5',
    quoteBorder: '#cccccc',
    quoteText: '#555555',
    fontFamily: '"Georgia", "Times New Roman", "Book Antiqua", serif',
    codeFontFamily: '"Courier New", monospace',
    fontSize: '17px',
    lineHeight: '1.75'
  },
  cyberpunk: {
    body: '#0a0e27',
    content: '#0a0e27',
    text: '#e0d9ff',
    heading: '#ff00ff',
    link: '#00ffff',
    codeBg: '#1a1f3a',
    codeText: '#ff00ff',
    quoteBg: '#1a1f3a',
    quoteBorder: '#ff00ff',
    quoteText: '#c9b3ff',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Roboto", "Helvetica Neue", Arial, sans-serif',
    codeFontFamily: '"Consolas", "SF Mono", "Monaco", "Menlo", monospace',
    fontSize: '16px',
    lineHeight: '1.6'
  },
  forest: {
    body: '#1a2e1a',
    content: '#1a2e1a',
    text: '#d4e7d4',
    heading: '#8bc34a',
    link: '#4caf50',
    codeBg: '#2d4a2d',
    codeText: '#aed581',
    quoteBg: '#2d4a2d',
    quoteBorder: '#8bc34a',
    quoteText: '#c5e1a5',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Roboto", "Helvetica Neue", Arial, sans-serif',
    codeFontFamily: '"Consolas", "SF Mono", "Monaco", "Menlo", monospace',
    fontSize: '16px',
    lineHeight: '1.65'
  },
  minimal: {
    body: '#fafafa',
    content: '#fafafa',
    text: '#333333',
    heading: '#111111',
    link: '#666666',
    codeBg: '#eeeeee',
    codeText: '#333333',
    quoteBg: '#f5f5f5',
    quoteBorder: '#dddddd',
    quoteText: '#666666',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Roboto", "Helvetica Neue", Arial, sans-serif',
    codeFontFamily: '"Consolas", "SF Mono", "Monaco", "Menlo", monospace',
    fontSize: '15px',
    lineHeight: '1.6'
  },
  academic: {
    body: '#f8f8f8',
    content: '#f8f8f8',
    text: '#1a1a1a',
    heading: '#1a237e',
    link: '#3949ab',
    codeBg: '#eeeeee',
    codeText: '#c62828',
    quoteBg: '#e8eaf6',
    quoteBorder: '#3f51b5',
    quoteText: '#1a237e',
    fontFamily: '"Georgia", "Times New Roman", "Book Antiqua", serif',
    codeFontFamily: '"Consolas", "SF Mono", "Monaco", "Menlo", monospace',
    fontSize: '17px',
    lineHeight: '1.8'
  },
  // Modern palettes use a restrained neutral surface plus one high-chroma accent.
  // Text colors are selected for readable contrast against their corresponding surface.
  'modern-slate': {
    body: '#0f172a',
    content: '#111c32',
    text: '#e2e8f0',
    heading: '#93c5fd',
    link: '#67e8f9',
    codeBg: '#1e293b',
    codeText: '#bfdbfe',
    quoteBg: '#172554',
    quoteBorder: '#60a5fa',
    quoteText: '#dbeafe',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    codeFontFamily: '"SF Mono", "Menlo", "Consolas", monospace',
    fontSize: '16px',
    lineHeight: '1.7'
  },
  'modern-sage': {
    body: '#eef3ee',
    content: '#fbfdfb',
    text: '#1f2933',
    heading: '#245c4a',
    link: '#0f766e',
    codeBg: '#e6efe8',
    codeText: '#166534',
    quoteBg: '#edf7f0',
    quoteBorder: '#3b8c6e',
    quoteText: '#285943',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    codeFontFamily: '"SF Mono", "Menlo", "Consolas", monospace',
    fontSize: '16px',
    lineHeight: '1.7'
  },
  'modern-rose': {
    body: '#24151d',
    content: '#321b28',
    text: '#ffe4ed',
    heading: '#fda4af',
    link: '#f9a8d4',
    codeBg: '#4a2636',
    codeText: '#fecdd3',
    quoteBg: '#452238',
    quoteBorder: '#fb7185',
    quoteText: '#ffe4e6',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    codeFontFamily: '"SF Mono", "Menlo", "Consolas", monospace',
    fontSize: '16px',
    lineHeight: '1.7'
  },
  // Retro palettes borrow from phosphor terminals, warm print inks, and 8-bit displays.
  'retro-amber': {
    body: '#17130d',
    content: '#241d12',
    text: '#f6e7c1',
    heading: '#f2b84b',
    link: '#ffcf70',
    codeBg: '#352918',
    codeText: '#ffd98a',
    quoteBg: '#302315',
    quoteBorder: '#d99024',
    quoteText: '#f2d79f',
    fontFamily: '"Courier New", "IBM Plex Mono", monospace',
    codeFontFamily: '"Courier New", "IBM Plex Mono", monospace',
    fontSize: '15px',
    lineHeight: '1.65'
  },
  'retro-sunset': {
    body: '#f7e5d1',
    content: '#fff8ef',
    text: '#3a2430',
    heading: '#c2415a',
    link: '#b45309',
    codeBg: '#fce1c3',
    codeText: '#9a3412',
    quoteBg: '#f8d9c8',
    quoteBorder: '#d85c70',
    quoteText: '#6b3142',
    fontFamily: '"Georgia", "Trebuchet MS", serif',
    codeFontFamily: '"Courier New", monospace',
    fontSize: '17px',
    lineHeight: '1.75'
  },
  'retro-pixel': {
    body: '#101820',
    content: '#16242b',
    text: '#d9f0e8',
    heading: '#ff6b6b',
    link: '#4dd0e1',
    codeBg: '#243b43',
    codeText: '#a7f3d0',
    quoteBg: '#1d333b',
    quoteBorder: '#f59e0b',
    quoteText: '#c7e8df',
    fontFamily: '"Trebuchet MS", "Arial", sans-serif',
    codeFontFamily: '"Courier New", monospace',
    fontSize: '16px',
    lineHeight: '1.65'
  },
  'print-classic': {
    body: '#ffffff',
    content: '#ffffff',
    text: '#1a1a1a',
    heading: '#8b4513',
    link: '#2c5aa0',
    codeBg: '#f9f6f2',
    codeText: '#a0522d',
    quoteBg: '#f5f2ed',
    quoteBorder: '#8b7355',
    quoteText: '#4a4a4a',
    fontFamily: '"Georgia", "Times New Roman", "Garamond", serif',
    codeFontFamily: '"Courier New", "Courier", monospace',
    fontSize: '12pt',
    lineHeight: '1.5'
  },
  'print-modern': {
    body: '#ffffff',
    content: '#ffffff',
    text: '#2a2a2a',
    heading: '#0066cc',
    link: '#0052a3',
    codeBg: '#f0f4f8',
    codeText: '#0077b6',
    quoteBg: '#e8f4f8',
    quoteBorder: '#4a9bd1',
    quoteText: '#1a5490',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif',
    codeFontFamily: '"SF Mono", "Menlo", "Consolas", "Monaco", monospace',
    fontSize: '11pt',
    lineHeight: '1.6'
  },
  'print-elegant': {
    body: '#fefefe',
    content: '#fefefe',
    text: '#2d2d2d',
    heading: '#5f3dc4',
    link: '#6741d9',
    codeBg: '#f8f5fb',
    codeText: '#7950f2',
    quoteBg: '#f3f0ff',
    quoteBorder: '#9775fa',
    quoteText: '#5f3dc4',
    fontFamily: '"Palatino Linotype", "Book Antiqua", Palatino, serif',
    codeFontFamily: '"Courier New", Courier, monospace',
    fontSize: '12pt',
    lineHeight: '1.7'
  },
  'print-technical': {
    body: '#ffffff',
    content: '#ffffff',
    text: '#1a1a1a',
    heading: '#2f7c31',
    link: '#1b5e20',
    codeBg: '#f1f8f4',
    codeText: '#2e7d32',
    quoteBg: '#e8f5e9',
    quoteBorder: '#66bb6a',
    quoteText: '#2e7d32',
    fontFamily: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    codeFontFamily: '"Consolas", "Monaco", "Courier New", monospace',
    fontSize: '11pt',
    lineHeight: '1.5'
  },
  'print-report': {
    body: '#ffffff',
    content: '#ffffff',
    text: '#212121',
    heading: '#b8860b',
    link: '#9a7e0a',
    codeBg: '#fffef5',
    codeText: '#b8860b',
    quoteBg: '#fff9e6',
    quoteBorder: '#daa520',
    quoteText: '#855d00',
    fontFamily: '"Calibri", "Trebuchet MS", sans-serif',
    codeFontFamily: '"Courier New", Courier, monospace',
    fontSize: '11pt',
    lineHeight: '1.6'
  },
  'print-minimalist': {
    body: '#ffffff',
    content: '#ffffff',
    text: '#333333',
    heading: '#c92a2a',
    link: '#e03131',
    codeBg: '#fff5f5',
    codeText: '#c92a2a',
    quoteBg: '#ffe3e3',
    quoteBorder: '#fa5252',
    quoteText: '#c92a2a',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    codeFontFamily: '"SF Mono", "Menlo", "Consolas", monospace',
    fontSize: '11pt',
    lineHeight: '1.55'
  }
};

function isValidThemeName(themeName: string | null | undefined): themeName is keyof typeof themes {
  return !!themeName && themeName in themes;
}

function resolveInitialTheme(preferredTheme?: string | null): keyof typeof themes {
  if (isValidThemeName(preferredTheme)) {
    return preferredTheme;
  }

  const savedTheme = localStorage.getItem('selectedTheme');
  if (isValidThemeName(savedTheme)) {
    return savedTheme;
  }

  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  return prefersDark ? 'dark' : 'light';
}

function initializeTheme(preferredTheme?: string | null) {
  const themeToApply = resolveInitialTheme(preferredTheme);
  applyTheme(themeToApply);
}

function applyActiveTheme() {
  applyTheme(currentThemeName);
}

function applyTheme(themeName: keyof typeof themes) {
  currentThemeName = themeName; // Track current theme
  window.themeAPI.setCurrentTheme(themeName); // Notify main process
  const theme = themes[themeName];
  
  // Only apply theme to the content area, not the whole app
  const content = document.getElementById('content')!;
  content.style.backgroundColor = theme.content;
  
  const mdContent = document.getElementById('markdown-content')!;
  // If page view is active, sync markdown-content background inline so it always matches
  if (loadPageSettings().pageView) {
    mdContent.style.backgroundColor = theme.content;
  }
  mdContent.style.color = theme.text;
  mdContent.style.fontFamily = theme.fontFamily;
  mdContent.style.lineHeight = theme.lineHeight;
  currentThemeBaseFontSize = theme.fontSize || '16px';
  updateContentFontSize();
  
  // Apply theme via CSS custom properties
  document.documentElement.style.setProperty('--theme-body', theme.body);
  document.documentElement.style.setProperty('--theme-content', theme.content);
  document.documentElement.style.setProperty('--theme-text', theme.text);
  document.documentElement.style.setProperty('--theme-heading', theme.heading);
  document.documentElement.style.setProperty('--theme-link', theme.link);
  document.documentElement.style.setProperty('--theme-code-bg', theme.codeBg);
  document.documentElement.style.setProperty('--theme-code-text', theme.codeText);
  document.documentElement.style.setProperty('--theme-quote-bg', theme.quoteBg);
  document.documentElement.style.setProperty('--theme-quote-border', theme.quoteBorder);
  document.documentElement.style.setProperty('--theme-quote-text', theme.quoteText);
  document.documentElement.style.setProperty('--page-paper-bg', theme.content);
  
  // Update all themed elements
  const headings = mdContent.querySelectorAll('h1, h2, h3, h4, h5, h6');
  headings.forEach(h => (h as HTMLElement).style.color = theme.heading);
  
  const links = mdContent.querySelectorAll('a');
  links.forEach(a => (a as HTMLElement).style.color = theme.link);
  
  const codes = mdContent.querySelectorAll('code');
  codes.forEach(c => {
    const code = c as HTMLElement;
    code.style.fontFamily = theme.codeFontFamily;
    if (!code.parentElement?.matches('pre')) {
      code.style.backgroundColor = theme.codeBg;
      code.style.color = theme.codeText;
    }
  });
  
  const pres = mdContent.querySelectorAll('pre');
  pres.forEach(p => {
    const pre = p as HTMLElement;
    pre.style.backgroundColor = theme.codeBg;
    pre.style.fontFamily = theme.codeFontFamily;
  });
  
  const quotes = mdContent.querySelectorAll('blockquote');
  quotes.forEach(q => {
    const quote = q as HTMLElement;
    quote.style.backgroundColor = theme.quoteBg;
    quote.style.borderColor = theme.quoteBorder;
    quote.style.color = theme.quoteText;
  });
  
  // Reinitialize Mermaid with appropriate theme
  const isDarkTheme = [
    'dark', 'nord', 'dracula', 'monokai', 'terminal', 'oceanic', 'cyberpunk', 'forest',
    'modern-slate', 'modern-rose', 'retro-amber', 'retro-pixel'
  ].includes(themeName);
  initMermaid(isDarkTheme, themeName, theme);
  
  // Save theme preference
  localStorage.setItem('selectedTheme', themeName);
}

// Mermaid diagram counter
let mermaidCounter = 0;

// Draw.io diagram counter
let drawioCounter = 0;

// Initialize Mermaid
function initMermaid(isDarkTheme: boolean = true, themeName: string = 'default', theme?: any) {
  if (window.mermaid) {
    // Create custom theme variables based on current PrintDown theme
    const themeVariables = theme ? {
      primaryColor: theme.heading,
      primaryTextColor: theme.text,
      primaryBorderColor: theme.quoteBorder,
      lineColor: theme.link,
      secondaryColor: theme.codeBg,
      tertiaryColor: theme.quoteBg,
      background: theme.body,
      mainBkg: theme.body,
      secondBkg: theme.codeBg,
      tertiaryBkg: theme.quoteBg,
      textColor: theme.text,
      fontSize: '16px',
      fontFamily: theme.fontFamily
    } : undefined;

    window.mermaid.initialize({
      startOnLoad: false,
      theme: themeVariables ? 'base' : (isDarkTheme ? 'dark' : 'default'),
      themeVariables: themeVariables,
      securityLevel: 'loose',
      fontFamily: theme?.fontFamily || '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
    });
  }
}

// Page settings helpers
function loadPageSettings(): PageSettings {
  try {
    const raw = localStorage.getItem('pageSettings');
    if (!raw) return { ...defaultPageSettings };
    const parsed = JSON.parse(raw);
    return { ...defaultPageSettings, ...parsed, marginsMm: { ...defaultPageSettings.marginsMm, ...(parsed.marginsMm || {}) } };
  } catch {
    return { ...defaultPageSettings };
  }
}

function savePageSettings(settings: PageSettings) {
  localStorage.setItem('pageSettings', JSON.stringify(settings));
}

function mmToIn(mm: number) {
  return mm / 25.4;
}

const pagePresetDimensionsMm: Record<Exclude<PageSizePreset, 'Custom'>, { w: number; h: number }> = {
  A4: { w: 210, h: 297 },
  A3: { w: 297, h: 420 },
  Letter: { w: 216, h: 279 },
  Legal: { w: 216, h: 356 },
};

function pageDimensionsMm(settings: PageSettings) {
  const { w, h } = settings.size === 'Custom'
    ? { w: settings.customWidthMm, h: settings.customHeightMm }
    : pagePresetDimensionsMm[settings.size];
  return settings.orientation === 'portrait' ? { w, h } : { w: h, h: w };
}

function pageSettingsToInches(ps: PageSettings) {
  const { w, h } = pageDimensionsMm(ps);
  return {
    widthIn: mmToIn(w),
    heightIn: mmToIn(h),
    marginsIn: {
      top: mmToIn(ps.marginsMm.top),
      bottom: mmToIn(ps.marginsMm.bottom),
      left: mmToIn(ps.marginsMm.left),
      right: mmToIn(ps.marginsMm.right),
    },
  };
}

function applyPageView(settings: PageSettings) {
  const content = document.getElementById('markdown-content');
  const viewerPane = document.getElementById('content');
  if (!content) return;
  if (!settings.pageView) {
    viewerPane?.classList.remove('page-view-active');
    content.classList.remove('page-view');
    content.style.maxWidth = '';
    content.style.padding = '';
    content.style.position = '';
    content.style.backgroundColor = ''; // Let applyTheme inline style control it again
    clearPageGuides();
    clearPageBreakMarkers();
    return;
  }
  const { w, h } = pageDimensionsMm(settings);
  const dpi = 96;
  const widthPx = mmToIn(w) * dpi;
  const paddingTop = mmToIn(settings.marginsMm.top) * dpi;
  const paddingBottom = mmToIn(settings.marginsMm.bottom) * dpi;
  const paddingLeft = mmToIn(settings.marginsMm.left) * dpi;
  const paddingRight = mmToIn(settings.marginsMm.right) * dpi;
  // Determine paper background: use inline style already set by applyTheme, or CSS variable, or fallback
  const paperBg = (viewerPane as HTMLElement | null)?.style.backgroundColor
    || getComputedStyle(document.documentElement).getPropertyValue('--page-paper-bg').trim()
    || '#ffffff';
  if (viewerPane) {
    viewerPane.style.backgroundColor = '#161719';
  }
  content.style.backgroundColor = paperBg;
  viewerPane?.classList.add('page-view-active');
  content.classList.add('page-view');
  content.style.position = 'relative';
  content.style.maxWidth = `${widthPx}px`;
  content.style.marginLeft = 'auto';
  content.style.marginRight = 'auto';
  content.style.padding = `${paddingTop}px ${paddingRight}px ${paddingBottom}px ${paddingLeft}px`;
  renderPageGuides(settings, content, widthPx, paddingTop, paddingBottom);
  computePageBreaks(settings);
}

function clearPageGuides() {
  const content = document.getElementById('markdown-content');
  if (!content) return;
  content.querySelectorAll('.page-guide').forEach(el => el.remove());
}

function clearPageBreakMarkers() {
  const content = document.getElementById('markdown-content');
  if (!content) return;
  content.querySelectorAll('.page-break-before').forEach(el => el.classList.remove('page-break-before'));
}

function renderPageGuides(settings: PageSettings, content: HTMLElement, pageWidthPx: number, paddingTopPx: number, paddingBottomPx: number) {
  clearPageGuides();
  const dpi = 96;
  const { h: hMm } = pageDimensionsMm(settings);
  const pageHeightPx = mmToIn(hMm) * dpi;
  const usableHeightPx = pageHeightPx - paddingTopPx - paddingBottomPx;
  if (usableHeightPx <= 0) return;
  const total = content.scrollHeight;
  let y = usableHeightPx + paddingTopPx;
  let pageNum = 1;
  while (y < total) {
    const line = document.createElement('div');
    line.className = 'page-guide';
    line.style.top = `${y}px`;
    line.textContent = `${pageNum + 1}`;
    line.setAttribute('data-page-break', String(pageNum + 1));
    content.appendChild(line);
    y += usableHeightPx;
    pageNum += 1;
  }
}

function computePageBreaks(settings: PageSettings) {
  const content = document.getElementById('markdown-content');
  if (!content) return;
  clearPageBreakMarkers();
  const { h: hMm } = pageDimensionsMm(settings);
  const dpi = 96;
  const pageHeightPx = mmToIn(hMm) * dpi;
  const paddingTopPx = mmToIn(settings.marginsMm.top) * dpi;
  const paddingBottomPx = mmToIn(settings.marginsMm.bottom) * dpi;
  const usableHeightPx = pageHeightPx - paddingTopPx - paddingBottomPx;
  if (usableHeightPx <= 0) return;

  const blocks = Array.from(content.querySelectorAll<HTMLElement>(
    'h1, h2, h3, h4, h5, h6, p, ul, ol, pre, blockquote, table, img, svg, mjx-container, .mermaid-diagram, .uml-sequence-diagram, .resizable-mermaid, .resizable-image'
  ));

  const isQuestionHeading = (el: HTMLElement) => /^H[1-6]$/.test(el.tagName) && /^\d+\.$/.test((el.textContent || '').trim());

  const findQuestionHeadingIndex = (startIndex: number) => {
    for (let index = startIndex; index >= 0; index -= 1) {
      if (isQuestionHeading(blocks[index])) return index;
    }
    return -1;
  };

  const contentRect = content.getBoundingClientRect();
  let currentLimit = paddingTopPx + usableHeightPx;

  for (let index = 0; index < blocks.length; index += 1) {
    const el = blocks[index];
    const rect = el.getBoundingClientRect();
    const top = rect.top - contentRect.top;
    const bottom = rect.bottom - contentRect.top;
    if (bottom > currentLimit) {
      let breakTarget = el;
      let breakTop = top;

      const questionHeadingIndex = findQuestionHeadingIndex(index);
      if (questionHeadingIndex >= 0) {
        const questionHeading = blocks[questionHeadingIndex];
        const nextQuestionIndex = blocks.findIndex((candidate, candidateIndex) => candidateIndex > questionHeadingIndex && isQuestionHeading(candidate));
        const questionEndIndex = nextQuestionIndex >= 0 ? nextQuestionIndex - 1 : blocks.length - 1;
        const questionTop = questionHeading.getBoundingClientRect().top - contentRect.top;
        const questionBottom = blocks[questionEndIndex].getBoundingClientRect().bottom - contentRect.top;
        const questionHeight = questionBottom - questionTop;

        if (questionHeadingIndex < index && questionHeight <= usableHeightPx) {
          breakTarget = questionHeading;
          breakTop = questionTop;
        }
      }

      breakTarget.classList.add('page-break-before');
      currentLimit = breakTop + usableHeightPx;
    }
  }
}

function setupPageSettingsUI() {
  const btn = document.getElementById('page-settings-btn');
  const modal = document.getElementById('page-settings-modal');
  if (!btn || !modal) return;
  const closeBtn = document.getElementById('page-settings-close');
  const cancelBtn = document.getElementById('page-settings-cancel');
  const saveBtn = document.getElementById('page-settings-save');
  const pageSizeSelect = document.getElementById('page-size-select') as HTMLSelectElement;
  const customRow = document.getElementById('custom-size-row');
  const customW = document.getElementById('custom-width') as HTMLInputElement;
  const customH = document.getElementById('custom-height') as HTMLInputElement;
  const orientSelect = document.getElementById('orientation-select') as HTMLSelectElement;
  const mTop = document.getElementById('margin-top') as HTMLInputElement;
  const mBottom = document.getElementById('margin-bottom') as HTMLInputElement;
  const mLeft = document.getElementById('margin-left') as HTMLInputElement;
  const mRight = document.getElementById('margin-right') as HTMLInputElement;
  const pageViewToggle = document.getElementById('page-view-toggle') as HTMLInputElement;

  const refreshCustomVisibility = () => {
    if (pageSizeSelect.value === 'Custom') {
      customRow?.classList.remove('hidden');
    } else {
      customRow?.classList.add('hidden');
    }
  };

  const loadUI = () => {
    const s = loadPageSettings();
    pageSizeSelect.value = s.size;
    customW.value = String(s.customWidthMm);
    customH.value = String(s.customHeightMm);
    orientSelect.value = s.orientation;
    mTop.value = String(s.marginsMm.top);
    mBottom.value = String(s.marginsMm.bottom);
    mLeft.value = String(s.marginsMm.left);
    mRight.value = String(s.marginsMm.right);
    pageViewToggle.checked = s.pageView;
    refreshCustomVisibility();
  };

  const closeModal = () => modal.classList.add('hidden');
  const openModal = () => {
    loadUI();
    modal.classList.remove('hidden');
  };

  btn.addEventListener('click', openModal);
  closeBtn?.addEventListener('click', closeModal);
  cancelBtn?.addEventListener('click', closeModal);
  pageSizeSelect.addEventListener('change', refreshCustomVisibility);
  // Apply page view immediately when checkbox is toggled (preview before saving)
  pageViewToggle.addEventListener('change', () => {
    const ps = { ...loadPageSettings(), pageView: pageViewToggle.checked };
    applyPageView(ps);
  });
  document.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
      closeModal();
      e.preventDefault();
    }
  });

  saveBtn?.addEventListener('click', () => {
    const settings: PageSettings = {
      ...defaultPageSettings,
      size: pageSizeSelect.value as PageSizePreset,
      customWidthMm: parseFloat(customW.value) || defaultPageSettings.customWidthMm,
      customHeightMm: parseFloat(customH.value) || defaultPageSettings.customHeightMm,
      orientation: orientSelect.value as 'portrait' | 'landscape',
      marginsMm: {
        top: parseFloat(mTop.value) || defaultPageSettings.marginsMm.top,
        bottom: parseFloat(mBottom.value) || defaultPageSettings.marginsMm.bottom,
        left: parseFloat(mLeft.value) || defaultPageSettings.marginsMm.left,
        right: parseFloat(mRight.value) || defaultPageSettings.marginsMm.right,
      },
      pageView: pageViewToggle.checked,
    };
    savePageSettings(settings);
    applyPageView(settings);
    closeModal();
    showStatus('Page settings saved', 'success');
  });

  // Apply on load
  applyPageView(loadPageSettings());
}

// Debounced helper for resize-driven pagination
let resizeTimer: number | null = null;
function scheduleReflow() {
  if (resizeTimer) window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    resizeTimer = null;
    const ps = loadPageSettings();
    if (ps.pageView) {
      applyPageView(ps);
    }
  }, 150);
}
// Process Mermaid diagrams
async function processMermaidDiagrams(container: HTMLElement) {
  if (!window.mermaid) {
    return;
  }

  const validateMermaid = (code: string): string | null => {
    try {
      window.mermaid.parse(code);
      return null;
    } catch (err: any) {
      const loc = err?.hash?.loc;
      const where = loc ? ` (line ${loc.first_line})` : '';
      return `Mermaid parse error${where}: ${err?.message || err}`;
    }
  };

  const checkDanglingArrows = (code: string) => {
    const lines = code.split('\n');
    return lines
      .map((line, idx) => ({ line: line.trim(), idx }))
      .filter(({ line }) => {
        if (!line) return false;
        if (/^(note\s+(left|right|over)|title|box|end|participant|actor)\b/i.test(line)) return false;
        return /^[^:\n]+[-.]+>\s*$/i.test(line);
      })
      .map(({ idx }) => idx + 1);
  };

  // Find unprocessed mermaid code blocks
  const mermaidBlocks = container.querySelectorAll('code.language-mermaid:not([data-mermaid-processed])');
  
  for (const block of Array.from(mermaidBlocks)) {
    const pre = block.parentElement;
    if (!pre || pre.tagName !== 'PRE') {
      continue;
    }
    
    // Get the diagram code
    const code = block.textContent || '';
    
    // Create a container for the diagram
    const diagramId = `mermaid-diagram-${mermaidCounter++}`;
    const diagramDiv = document.createElement('div');
    diagramDiv.className = 'mermaid-diagram';
    diagramDiv.id = diagramId;
    (block as HTMLElement).setAttribute('data-mermaid-processed', 'true');

    const dangling = checkDanglingArrows(code);
    if (dangling.length > 0) {
      diagramDiv.textContent = `Error rendering diagram: Line(s) ${dangling.join(', ')} are missing a target actor`;
      diagramDiv.setAttribute('data-mermaid-error', 'true');
      pre.replaceWith(diagramDiv);
      continue;
    }

    const parseError = validateMermaid(code);
    if (parseError) {
      diagramDiv.textContent = parseError;
      diagramDiv.setAttribute('data-mermaid-error', 'true');
      pre.replaceWith(diagramDiv);
      continue;
    }

    diagramDiv.textContent = code;
    
    // Replace the code block with the diagram container
    pre.replaceWith(diagramDiv);
  }
  
  // Render all diagrams
  try {
    await window.mermaid.run({
      querySelector: '.mermaid-diagram:not([data-mermaid-error])'
    });
  } catch (err) {
    console.error('[MERMAID] Mermaid rendering error:', err);
    console.error('[MERMAID] Error details:', JSON.stringify(err, null, 2));
  }
}

// Process UML sequence diagrams
// We map `uml-sequence-diagram` fences into Mermaid sequence diagrams for a single renderer path.
// A light pre-parse check surfaces the most common authoring error (dangling arrows).
async function processUMLSequenceDiagrams(container: HTMLElement) {
  if (!window.mermaid) {
    return;
  }

  const validateMermaid = (code: string): string | null => {
    try {
      window.mermaid.parse(code);
      return null;
    } catch (err: any) {
      const loc = err?.hash?.loc;
      const where = loc ? ` (line ${loc.first_line})` : '';
      return `Mermaid parse error${where}: ${err?.message || err}`;
    }
  };

  const umlBlocks = container.querySelectorAll('code.language-uml-sequence-diagram:not([data-uml-processed])');

  for (const block of Array.from(umlBlocks)) {
    const pre = block.parentElement;
    if (!pre || pre.tagName !== 'PRE') {
      continue;
    }

    const code = (block.textContent || '').trimEnd();
    const lines = code.split('\n');

    // Detect lines with an arrow but no target actor (e.g., "Alice-->")
    const danglingArrowLines = lines
      .map((line, idx) => ({ line, idx }))
      .filter(({ line }) => {
        const trimmed = line.trim();
        if (!trimmed) return false;
        // Skip note/title/box keywords that intentionally lack arrows
        if (/^(note\s+(left|right|over)|title|box|end|participant|actor)\b/i.test(trimmed)) return false;
        return /^[^:\n]+[-.]+>\s*$/i.test(trimmed);
      });

    // Create a container for the diagram
    const diagramId = `mermaid-diagram-${mermaidCounter++}`;
    const diagramDiv = document.createElement('div');
    diagramDiv.className = 'mermaid-diagram';
    diagramDiv.id = diagramId;

    (block as HTMLElement).setAttribute('data-uml-processed', 'true');

    if (danglingArrowLines.length > 0) {
      const msg = danglingArrowLines
        .map(({ idx }) => `Line ${idx + 1}: message is missing a target actor`)
        .join('\n');
      diagramDiv.textContent = `Error rendering diagram: ${msg}`;
      pre.replaceWith(diagramDiv);
      continue;
    }

    // Convert to Mermaid sequenceDiagram syntax if the author didn't include the directive
    const mermaidCode = /^sequenceDiagram\b/.test(code) ? code : `sequenceDiagram\n${code}`;
    const parseError = validateMermaid(mermaidCode);
    if (parseError) {
      diagramDiv.textContent = parseError;
      diagramDiv.setAttribute('data-mermaid-error', 'true');
      pre.replaceWith(diagramDiv);
      continue;
    }

    diagramDiv.textContent = mermaidCode;
    pre.replaceWith(diagramDiv);
  }

  // Render all diagrams (Mermaid and converted UML)
  try {
    await window.mermaid.run({ querySelector: '.mermaid-diagram:not([data-mermaid-error])' });
  } catch (err) {
    console.error('[UML→MERMAID] Rendering error:', err);
    console.error('[UML→MERMAID] Error details:', JSON.stringify(err, null, 2));
  }
}

// Process Draw.io diagrams (XML-based)
// Parses mxGraphModel XML and renders as SVG
async function processDrawioDiagrams(container: HTMLElement) {
  // Find all XML code blocks containing draw.io diagrams
  const xmlBlocks = container.querySelectorAll('code.language-xml:not([data-drawio-processed])');
  
  for (const block of Array.from(xmlBlocks)) {
    const pre = block.parentElement;
    if (!pre || pre.tagName !== 'PRE') {
      continue;
    }
    
    // Get the XML content
    const xmlContent = block.textContent || '';
    
    // Check if this is a draw.io diagram (must contain mxGraphModel)
    if (!xmlContent.toLowerCase().includes('<mxgraphmodel')) {
      (block as HTMLElement).setAttribute('data-drawio-processed', 'true');
      continue;
    }
    
    (block as HTMLElement).setAttribute('data-drawio-processed', 'true');
    
    // Create a container for the draw.io diagram
    const diagramId = `drawio-diagram-${drawioCounter++}`;
    const diagramDiv = document.createElement('div');
    diagramDiv.className = 'drawio-diagram';
    diagramDiv.id = diagramId;
    diagramDiv.setAttribute('data-drawio-xml', 'true');
    
    // Store the XML in a data attribute for later access/export
    diagramDiv.setAttribute('data-drawio-content', xmlContent);
    
    // Create SVG container
    const svgContainer = document.createElement('div');
    svgContainer.className = 'drawio-svg-container';
    svgContainer.id = `${diagramId}-svg`;
    diagramDiv.appendChild(svgContainer);
    
    // Replace the code block with the diagram container
    pre.replaceWith(diagramDiv);
  }
  
  // Render all draw.io diagrams
  const diagrams = container.querySelectorAll('[data-drawio-xml]:not([data-drawio-rendered])');
  for (const diagram of Array.from(diagrams)) {
    try {
      const xmlContent = (diagram as HTMLElement).getAttribute('data-drawio-content');
      if (!xmlContent) continue;
      
      (diagram as HTMLElement).setAttribute('data-drawio-rendered', 'true');
      const svgContainer = (diagram as HTMLElement).querySelector('.drawio-svg-container') as HTMLElement;
      if (!svgContainer) continue;
      
      // Parse and render the draw.io diagram using diagrams.net engine first
      const rendered = await renderDrawioDiagramToSVG(xmlContent);
      if (rendered) {
        svgContainer.appendChild(rendered);
      } else {
        svgContainer.textContent = 'Error rendering diagram';
        svgContainer.style.color = '#f44747';
      }
    } catch (err) {
      console.error('[DRAWIO] Error processing diagram:', err);
      const svgContainer = (diagram as HTMLElement).querySelector('.drawio-svg-container') as HTMLElement;
      if (svgContainer) {
        svgContainer.textContent = 'Error rendering diagram';
        svgContainer.style.color = '#f44747';
      }
    }
  }
}

// Renders a draw.io mxGraphModel XML diagram using @maxgraph/core (the actively maintained
// mxGraph fork that draw.io is built on) for accurate shape, text, and edge rendering.
async function renderDrawioDiagramToSVG(xmlContent: string): Promise<SVGElement | null> {
  // Off-screen container — must be in the DOM for @maxgraph/core to render correctly
  const container = document.createElement('div');
  container.style.cssText = 'position:fixed;left:-99999px;top:0;width:4000px;height:4000px;overflow:visible;pointer-events:none;';
  document.body.appendChild(container);

  let graph: Graph | null = null;
  try {
    graph = new Graph(container);
    graph.setEnabled(false);
    // draw.io uses htmlLabels=true globally — enables foreignObject rendering so text wraps
    graph.htmlLabels = true;

    const serializer = new ModelXmlSerializer(graph.getDataModel());
    serializer.import(xmlContent);

    // One tick for any async rendering tasks to settle
    await new Promise<void>(resolve => setTimeout(resolve, 0));

    const bounds = graph.getGraphBounds();
    const svgEl = container.querySelector('svg') as SVGElement | null;
    if (!svgEl) return null;

    const pad = 20;
    const vw = Math.ceil(bounds.width + pad * 2);
    const vh = Math.ceil(bounds.height + pad * 2);

    const clone = svgEl.cloneNode(true) as SVGElement;
    clone.setAttribute('width', String(vw));
    clone.setAttribute('height', String(vh));
    clone.setAttribute('viewBox', `${bounds.x - pad} ${bounds.y - pad} ${vw} ${vh}`);
    clone.style.cssText = 'max-width:100%;display:block;';

    return clone;
  } catch (err) {
    console.error('[draw.io] maxgraph render error:', err);
    return null;
  } finally {
    try { if (graph) graph.destroy(); } catch (_) {}
    if (container.parentNode) container.parentNode.removeChild(container);
  }
}
function initializeEditor() {
  const container = document.getElementById('editor-container');
  if (!container) {
    return;
  }
  if (cmView) {
    refreshEditorFromTab();
    return;
  }
  
  // Custom theme following CodeMirror styling best practices
  const customTheme = EditorView.theme({
    "&": {
      height: "100%",
      backgroundColor: "#1e1e1e",
      fontSize: "14px",
      color: "#d4d4d4"
    },
    "&.cm-focused": {
      outline: "none"
    },
    ".cm-scroller": {
      overflow: "auto"
    },
    ".cm-content": {
      padding: "12px"
    },
    ".cm-line": {
      padding: "0",
      lineHeight: "1.6"
    },
    ".cm-gutters": {
      backgroundColor: "#1e1e1e",
      color: "#858585",
      border: "none"
    },
    ".cm-activeLineGutter": {
      backgroundColor: "#2d2d30"
    }
  });
  
  const initialDoc = activeTabIndex >= 0 ? tabs[activeTabIndex].content : '';
  const onUpdate = EditorView.updateListener.of(v => {
    if (v.docChanged && activeTabIndex >= 0 && isEditMode) {
      const tab = tabs[activeTabIndex];
      tab.content = v.state.doc.toString();
      tab.isDirty = true;
      updateTabUI();
      schedulePreviewRender();
      scheduleSessionSave();
    }
  });
  const state = EditorState.create({
    doc: initialDoc,
    extensions: [
      customTheme,
      markdown(), 
      history(), 
      search(),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]), 
      onUpdate,
      editableCompartment.of(EditorView.editable.of(false))
    ]
  });
  cmView = new EditorView({ state, parent: container });
  
  // Immediately reset scroll position to prevent blank space at top
  try {
    cmView.scrollDOM.scrollTop = 0;
  } catch {}
  
  // Force CodeMirror to recalculate layout after insertion into DOM
  requestAnimationFrame(() => {
    try {
      if (cmView) {
        // Trigger a measure/layout pass
        cmView.requestMeasure();
        // Reset scroll again after measure
        cmView.scrollDOM.scrollTop = 0;
        cmView.scrollDOM.scrollLeft = 0;
        // Force viewport to start at line 0
        cmView.dispatch({
          effects: EditorView.scrollIntoView(0, { y: "start", yMargin: 0 })
        });
      }
    } catch (e) {
      // Layout measure failed, continue
    }
  });
}

function refreshEditorFromTab(skipContentUpdate = false) {
  if (!cmView) return;
  const tab = tabs[activeTabIndex];
  if (!tab) {
    if (cmView.state.doc.length > 0) {
      cmView.dispatch({ changes: { from: 0, to: cmView.state.doc.length, insert: '' } });
    }
    cmView.dispatch({
      effects: editableCompartment.reconfigure(EditorView.editable.of(isEditMode))
    });
    cmView.dom.classList.toggle('cm-readonly', !isEditMode);
    try { cmView.scrollDOM.scrollTop = 0; } catch {}
    return;
  }
  if (!skipContentUpdate) {
    const current = cmView.state.doc.toString();
    if (current !== tab.content) {
      cmView.dispatch({ changes: { from: 0, to: cmView.state.doc.length, insert: tab.content } });
    }
    // Reset scroll to top when loading a new tab's content to prevent large blank offset
    try { cmView.scrollDOM.scrollTop = 0; } catch {}
  }
  // Update editable state based on isEditMode
  cmView.dispatch({
    effects: editableCompartment.reconfigure(EditorView.editable.of(isEditMode))
  });
  cmView.dom.classList.toggle('cm-readonly', !isEditMode);
}

function clearActiveDocumentView() {
  renderGeneration++;
  activeTabIndex = -1;

  const contentDiv = document.getElementById('markdown-content');
  const contentPane = document.getElementById('content');
  const emptyState = document.querySelector('.empty-state') as HTMLElement | null;
  const tocContent = document.getElementById('toc-content');

  clearPageGuides();
  clearPageBreakMarkers();

  if (contentDiv) {
    contentDiv.innerHTML = '';
    contentDiv.style.display = 'none';
    contentDiv.style.backgroundColor = '';
    contentDiv.classList.remove('page-view');
  }

  if (contentPane) {
    contentPane.classList.remove('page-view-active');
  }

  if (emptyState) {
    emptyState.style.display = 'flex';
  }

  if (tocContent) {
    tocContent.innerHTML = '<div class="toc-empty">No document open</div>';
  }

  refreshEditorFromTab();
}

// Ensure editor focuses after async rendering/layout settles
function focusEditorDeferred() {
  if (!cmView || !isEditMode) return;
  try { cmView.focus(); } catch {}
  setTimeout(() => { try { cmView?.focus(); } catch {} }, 0);
  requestAnimationFrame(() => { try { cmView?.focus(); } catch {} });
}

// Enforce editable state if it was lost (diagnostic + recovery)
function enforceEditable() {
  if (!cmView) return;
  const current = cmView.state.facet(EditorView.editable);
  // Always reassert compartment to current desired mode
  cmView.dispatch({ effects: editableCompartment.reconfigure(EditorView.editable.of(isEditMode)) });
  cmView.dom.classList.toggle('cm-readonly', !isEditMode);
  if (isEditMode && !current) {
    // Small doc no-op change can sometimes wake CM after facet flip
    cmView.dispatch({ changes: [] });
  }
  // Ensure editor pane is visible when edit mode is enabled
  if (isEditMode) {
    const editorPane = document.getElementById('editor-pane');
    const splitter = document.getElementById('splitter');
    if (editorPane && splitter) {
      editorPane.style.display = 'flex';
      splitter.style.display = 'block';
    }
  }
}

function setEditMode(enabled: boolean) {
  const splitContainer = document.getElementById('split-container');
  const editorPane = document.getElementById('editor-pane');
  const splitter = document.getElementById('splitter');
  if (!splitContainer || !editorPane || !splitter) {
    return;
  }

  isEditMode = enabled;
  splitContainer.classList.toggle('split-view', enabled);
  splitContainer.classList.toggle('view-only', !enabled);

  if (enabled) {
    // Make pane visible before creating CodeMirror so measurements are correct
    editorPane.style.display = 'flex';
    splitter.style.display = 'block';
    if (!cmView) {
      initializeEditor();
    }
  } else {
    editorPane.style.display = 'none';
    splitter.style.display = 'none';
  }
  editToggleButton?.classList.toggle('active', enabled);
  editToggleButton?.setAttribute('aria-pressed', String(enabled));

  if (cmView) {
    refreshEditorFromTab();
    // Force a re-measure & reset scroll after layout changes
    requestAnimationFrame(() => {
      try { if (cmView) cmView.scrollDOM.scrollTop = 0; } catch {}
    });
  }
}

function schedulePreviewRender() {
  if (renderDebounceHandle) {
    window.clearTimeout(renderDebounceHandle);
  }
  renderDebounceHandle = window.setTimeout(() => {
    renderDebounceHandle = null;
    if (activeTabIndex >= 0) {
      renderTab(activeTabIndex, { skipEditorUpdate: true }).catch(error => {
        console.error('[EDITOR] Failed to re-render preview:', error);
      });
    }
  }, RENDER_DEBOUNCE_MS);
}
function scheduleSessionSave() {
  if (sessionSaveHandle) {
    window.clearTimeout(sessionSaveHandle);
  }
  const indicator = document.getElementById('status-indicator');
  if (indicator) {
    indicator.textContent = 'Saving…';
    indicator.className = 'saving';
  }
  sessionSaveHandle = window.setTimeout(() => {
    sessionSaveHandle = null;
    saveSession();
    showStatus('Session saved', 'success');
  }, SESSION_SAVE_DEBOUNCE_MS);
}


interface RenderOptions {
  skipEditorUpdate?: boolean;
  onProgress?: (stage: string) => void;
}

function isCurrentRender(renderId: number, index: number, tab: Tab): boolean {
  return renderId === renderGeneration && tabs[index] === tab && activeTabIndex === index;
}

async function renderTab(index: number, options: RenderOptions = {}) {
  const renderId = ++renderGeneration;
  const previousActiveTabIndex = activeTabIndex;
  activeTabIndex = index;
  const tab = tabs[index];
  
  if (!tab) return;

  const contentDiv = document.getElementById('markdown-content')!;
  const emptyState = document.querySelector('.empty-state') as HTMLElement;
  if (index !== previousActiveTabIndex) {
    document.getElementById('content')?.scrollTo({ top: 0, left: 0 });
  }
  
  // Extract frontmatter macros (optional) and strip it from the rendered body
  const { body: markdownBodyRaw, macros } = extractFrontmatter(tab.content);
  const markdownBody = normalizeDocumentHtmlAndSvg(
    normalizeSvgCodeFences(markdownBodyRaw)
  );
  applyMathJaxMacros(macros);

  // Process markdown with markdown-it (no manual math extraction needed!)
  let html = md.render(markdownBody);

  // Convert GitHub-style task list items to HTML checkboxes
  html = html.replace(/<li>\[\s*[xX]\s*\]\s*/g, '<li><input type="checkbox" checked disabled> ');
  html = html.replace(/<li>\[\s*\]\s*/g, '<li><input type="checkbox" disabled> ');
  // Sanitize before parsing into an intermediate DOM for image rewriting. A detached
  // DOM can still load images and dispatch event attributes before final insertion.
  html = sanitizeRenderedHtml(html);

  // SAFE image path rewriting using DOM (preserve absolute, file://, UNC, drive-letter paths)
  if (tab.filePath) {
    try {
      const pathParts = tab.filePath.split(/[/\\]/);
      pathParts.pop();
      const baseDir = pathParts.join('/');
      const temp = document.createElement('div');
      temp.innerHTML = html;
      const imgs = Array.from(temp.querySelectorAll('img')) as HTMLImageElement[];
      const localImagePaths = new Set<string>();
      imgs.forEach(img => {
        const originalSrc = img.getAttribute('src') || '';
        if (!originalSrc
          || /^(https?:|data:|printdown:|file:\/\/)/i.test(originalSrc)
          || /^\\\\/.test(originalSrc)
          || /^[A-Za-z]:[\\/]/.test(originalSrc)
          || originalSrc.startsWith('/')) {
          return;
        }
        const sourcePath = originalSrc.split(/[?#]/, 1)[0];
        localImagePaths.add(`${baseDir}/${sourcePath}`);
      });
      if (localImagePaths.size > 0) {
        await window.protocolDirs.allowFiles(tab.filePath, [...localImagePaths]);
      }
      imgs.forEach(img => {
        const originalSrc = img.getAttribute('src') || '';
        if (!originalSrc) return;
        if (/^(https?:|data:|printdown:|file:\/\/)/i.test(originalSrc)) return; // already absolute/protocol
        if (/^\\\\/.test(originalSrc)) return; // UNC path
        if (/^[A-Za-z]:[\\/]/.test(originalSrc)) return; // Windows absolute
        if (originalSrc.startsWith('/')) return; // Unix absolute
        let cleaned = originalSrc.replace(/^\.\//, '').replace(/^\.\\/, '');
        const joined = `${baseDir}/${cleaned}`;
        const normalized = joined.replace(/\\/g, '/').replace(/\/+/g, '/');
        const pathWithLeadingSlash = normalized.startsWith('/') ? normalized : `/${normalized}`;
        // A fixed host keeps the absolute path in the URL pathname. Without it,
        // Chromium treats the first path segment as a hostname and lowercases it.
        const protocolUrl = `printdown://local${pathWithLeadingSlash}`;
        img.setAttribute('src', protocolUrl);
        img.setAttribute('data-original-src', originalSrc);
      });
      html = temp.innerHTML;
    } catch (err) {
      console.error('[IMAGE] DOM rewrite error:', err);
    }
  }

  // Image authorization is asynchronous. A newer render may have completed
  // while this one was waiting, so never let stale HTML replace its preview.
  if (!isCurrentRender(renderId, index, tab)) return;
  
  // Set the HTML — sanitize to prevent XSS from malicious markdown files.
  // ADD_TAGS/ADD_ATTR allow MathJax (mjx-*), Mermaid (svg, foreignObject), and Draw.io (svg, defs, marker) to survive.
  contentDiv.innerHTML = sanitizeRenderedHtml(html);
  // Tag raw markdown SVGs before MathJax runs so our responsive SVG CSS
  // does not accidentally target MathJax's own internal SVG output.
  contentDiv.querySelectorAll('svg').forEach(svg => {
    svg.classList.add('raw-markdown-svg');
  });
  if (!isCurrentRender(renderId, index, tab)) return;
  applyActiveTheme();
  const psInitial = loadPageSettings();
  applyPageView(psInitial);
  // Enhance images with per-image resizing controls before further processing
  setupResizableImages(contentDiv);
  
  // No-op delay previously used for protocol tests has been removed
  contentDiv.style.display = 'block';
  emptyState.style.display = 'none';

  // Process diagrams and math on every render (tabs rebuild the DOM each time)
  // Process Mermaid diagrams first
  options.onProgress?.('Rendering Mermaid diagrams…');
  await processMermaidDiagrams(contentDiv);
  if (!isCurrentRender(renderId, index, tab)) return;
  setupResizableMermaidDiagrams(contentDiv);

  // Process UML sequence diagrams (converted to Mermaid under the hood)
  options.onProgress?.('Rendering UML diagrams…');
  await processUMLSequenceDiagrams(contentDiv);
  if (!isCurrentRender(renderId, index, tab)) return;

  // Process Draw.io diagrams
  options.onProgress?.('Rendering Draw.io diagrams…');
  await processDrawioDiagrams(contentDiv);
  if (!isCurrentRender(renderId, index, tab)) return;

  // Typeset math with MathJax
  options.onProgress?.('Typesetting math…');
  if (window.MathJax && window.MathJax.typesetPromise) {
    try {
      await window.MathJax.typesetPromise([contentDiv]);        // Give MathJax a bit more time to complete DOM updates
      await new Promise(resolve => setTimeout(resolve, 100));
    } catch (err) {
      console.error('[MATHJAX] MathJax typeset error:', err);
      console.error('[MATHJAX] Error details:', JSON.stringify(err, null, 2));
    }
  }
  if (!isCurrentRender(renderId, index, tab)) return;
  
  // Apply page view after all asynchronous rendering has settled.
  const pageSettings = loadPageSettings();
  if (pageSettings.pageView) {
    applyPageView(pageSettings);
  }
  
  // Reapply the active theme after async rendering adds/replaces content.
  applyActiveTheme();

  updateTabUI();
  if (!options.skipEditorUpdate) {
    scheduleSessionSave();
  }
  refreshEditorFromTab(options.skipEditorUpdate);
  
  // Generate and update TOC for the active tab
  generateTOC();
}

// Function to wait for all content rendering to complete
// This ensures MathJax, Mermaid, and UML diagrams are fully rendered
async function waitForRenderingComplete(): Promise<void> {
  // Wait for MathJax rendering
  if (window.MathJax && window.MathJax.typesetPromise) {
    try {
      await window.MathJax.typesetPromise();
    } catch (err) {
      // MathJax error handled elsewhere
    }
  }
  
  // Wait for Mermaid diagrams (only unrendered ones that don't already contain SVG output)
  if (window.mermaid) {
    try {
      const pendingMermaid = document.querySelectorAll('.mermaid-diagram:not([data-mermaid-error]):not([data-processed])');
      if (pendingMermaid.length > 0) {
        await window.mermaid.run({ nodes: pendingMermaid });
      }
    } catch (err) {
      // Mermaid error handled elsewhere
    }
  }
  
  // Wait for Draw.io diagrams to render (SVG-based, synchronous but give rendering time)
  const drawioElements = document.querySelectorAll('.drawio-svg-container');
  if (drawioElements.length > 0) {
    // SVG rendering is synchronous, but give a moment for DOM updates
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  
  // Give a moment for any final DOM updates. Use setTimeout instead of
  // requestAnimationFrame because rAF is throttled (or never fires) when the
  // window is hidden, minimized, or covered by a modal — which is exactly the
  // state during folder/file conversion.
  await new Promise(resolve => setTimeout(resolve, 50));
}

// Expose the completion hook used by the main-process PDF export path.
(window as any).waitForRenderingComplete = waitForRenderingComplete;

// Generate Table of Contents from headings
function generateTOC() {
  const contentDiv = document.getElementById('markdown-content');
  const tocContent = document.getElementById('toc-content');
  
  if (!contentDiv || !tocContent || activeTabIndex < 0) {
    showEmptyTOC();
    return;
  }

  const tab = tabs[activeTabIndex];
  if (!tab) {
    showEmptyTOC();
    return;
  }

  // Find all headings in the rendered content
  const headings = contentDiv.querySelectorAll('h1, h2, h3, h4, h5, h6');
  
  if (headings.length === 0) {
    showEmptyTOC();
    return;
  }

  // Generate TOC items
  const tocItems: TOCItem[] = [];
  headings.forEach((heading, index) => {
    const level = parseInt(heading.tagName.charAt(1)); // Extract number from h1, h2, etc.
    const text = heading.textContent?.trim() || `Heading ${index + 1}`;
    const id = `toc-heading-${index}`;
    
    // Add ID to heading for navigation
    heading.id = id;
    
    tocItems.push({
      id,
      text,
      level,
      element: heading as HTMLElement
    });
  });

  // Store TOC items in tab
  tab.tocItems = tocItems;

  // Render TOC
  renderTOC(tocItems);
}

// Render TOC items in sidebar
function renderTOC(tocItems: TOCItem[]) {
  const tocContent = document.getElementById('toc-content');
  if (!tocContent) return;

  // Clear existing content
  tocContent.innerHTML = '';

  // Create TOC items
  tocItems.forEach(item => {
    const tocItem = document.createElement('div');
    tocItem.className = `toc-item level-${item.level}`;
    tocItem.textContent = item.text;
    tocItem.title = item.text;
    
    // Add click handler for smooth scrolling
    tocItem.addEventListener('click', () => {
      scrollToHeading(item.id);
      setActiveTOCItem(item.id);
    });
    
    tocContent.appendChild(tocItem);
  });
}

// Show empty TOC state
function showEmptyTOC() {
  const tocContent = document.getElementById('toc-content');
  if (!tocContent) return;
  
  tocContent.innerHTML = '<div class="toc-empty">No headings found</div>';
}

// Scroll to heading with smooth animation
function scrollToHeading(headingId: string) {
  const heading = document.getElementById(headingId);
  const contentDiv = document.getElementById('content');
  
  if (!heading || !contentDiv) return;
  
  // Calculate position relative to content div
  const headingRect = heading.getBoundingClientRect();
  const contentRect = contentDiv.getBoundingClientRect();
  const offset = headingRect.top - contentRect.top + contentDiv.scrollTop - 20; // 20px padding
  
  contentDiv.scrollTo({
    top: offset,
    behavior: 'smooth'
  });
}

// Set active TOC item
function setActiveTOCItem(activeId: string) {
  const tocItems = document.querySelectorAll('.toc-item');
  tocItems.forEach((item, index) => {
    item.classList.remove('active');
    if (tabs[activeTabIndex]?.tocItems?.[index]?.id === activeId) {
      item.classList.add('active');
    }
  });
}

// Toggle TOC sidebar
function toggleTOC() {
  const sidebar = document.getElementById('toc-sidebar');
  if (!sidebar) {
    console.error('[TOC] Sidebar element not found!');
    return;
  }
  
  sidebar.classList.toggle('open');
  
  // Save TOC state
  const isOpen = sidebar.classList.contains('open');
  document.getElementById('toc-toggle')?.setAttribute('aria-expanded', String(isOpen));
  localStorage.setItem('tocOpen', isOpen.toString());
}

// Initialize TOC toggle handlers
function initializeTOC() {
  const tocToggle = document.getElementById('toc-toggle');
  const tocClose = document.getElementById('toc-close');
  const tocSidebar = document.getElementById('toc-sidebar');
  
  if (tocToggle) {
    // Check if we already have a click handler by checking for a data attribute
    if (tocToggle.hasAttribute('data-toc-initialized')) {
      return;
    }
    
    // Single click event listener with a more specific handler
    const clickHandler = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      toggleTOC();
    };
    
    tocToggle.addEventListener('click', clickHandler);
    // Mark as initialized
    tocToggle.setAttribute('data-toc-initialized', 'true');
  } else {
    console.error('[TOC] Toggle button not found!');
  }
  
  if (tocClose) {
    tocClose.addEventListener('click', () => {
      if (tocSidebar) {
        tocSidebar.classList.remove('open');
        tocToggle?.setAttribute('aria-expanded', 'false');
        localStorage.setItem('tocOpen', 'false');
      }
    });
  }
  
  // Restore TOC state
  const savedTOCState = localStorage.getItem('tocOpen');
  if (savedTOCState === 'true' && tocSidebar) {
    tocSidebar.classList.add('open');
    tocToggle?.setAttribute('aria-expanded', 'true');
  }
  
  // Auto-update active TOC item on scroll
  const contentDiv = document.getElementById('content');
  if (contentDiv) {
    let scrollTimeout: number;
    contentDiv.addEventListener('scroll', () => {
      clearTimeout(scrollTimeout);
      scrollTimeout = window.setTimeout(() => {
        updateActiveTOCOnScroll();
      }, 150); // Debounce scroll events
    });
  }
}

// Update active TOC item based on scroll position
function updateActiveTOCOnScroll() {
  if (activeTabIndex < 0 || !tabs[activeTabIndex]?.tocItems) return;
  
  const contentDiv = document.getElementById('content');
  if (!contentDiv) return;
  
  const tocItems = tabs[activeTabIndex].tocItems!;
  const contentRect = contentDiv.getBoundingClientRect();
  let closestItem: TOCItem | null = null;
  let closestDistance = Infinity;
  
  // Find the heading that's closest to the top of the viewport
  for (const item of tocItems) {
    if (!item.element) continue;
    
    const headingRect = item.element.getBoundingClientRect();
    const distance = Math.abs(headingRect.top - contentRect.top);
    
    if (distance < closestDistance && headingRect.top <= contentRect.top + 100) {
      closestDistance = distance;
      closestItem = item;
    }
  }
  
  if (closestItem) {
    setActiveTOCItem(closestItem.id);
  }
}

// Add per-image resizing with aspect ratio preserved, persisted by src
function setupResizableImages(container: HTMLElement) {
  const imgs = Array.from(container.querySelectorAll('img')) as HTMLImageElement[];
  imgs.forEach((img) => {
    // Skip if already wrapped
    if (img.parentElement && img.parentElement.classList.contains('resizable-image')) return;

    const wrapper = document.createElement('div');
    wrapper.className = 'resizable-image';

    // Create unique key based on src
    const sizeKey = `imageSize:${img.src}`;
    const posKey = `imagePos:${img.src}`;

    // Determine initial width percent (saved or image natural percent)
    const containerEl = container as HTMLElement;
    const containerWidth = containerEl.clientWidth || 1;

    // Use saved percent if available
    const savedSize = localStorage.getItem(sizeKey);
    let percent = savedSize ? parseFloat(savedSize) : Math.min(100, Math.round((img.clientWidth / containerWidth) * 100));
    if (!isFinite(percent) || percent <= 0) percent = 100;

    // Use saved position if available
    const savedPos = localStorage.getItem(posKey);
    let position = savedPos || 'center'; // 'left', 'center', 'right'

    // Move the image into wrapper
    img.replaceWith(wrapper);
    wrapper.appendChild(img);
    wrapper.style.width = `${percent}%`;
    
    // Apply horizontal position
    if (position === 'left') {
      wrapper.style.marginLeft = '0';
      wrapper.style.marginRight = 'auto';
    } else if (position === 'right') {
      wrapper.style.marginLeft = 'auto';
      wrapper.style.marginRight = '0';
    } else {
      wrapper.style.marginLeft = 'auto';
      wrapper.style.marginRight = 'auto';
    }
    
    (wrapper as any)._imgSizeKey = sizeKey;
    (wrapper as any)._imgPosKey = posKey;
    (wrapper as any)._position = position;

    // Add drag handle for positioning
    const dragHandle = document.createElement('div');
    dragHandle.className = 'drag-handle';
    dragHandle.innerHTML = '⋮⋮';
    dragHandle.title = 'Drag to reposition horizontally (Left/Center/Right)';
    wrapper.appendChild(dragHandle);

    // Add resize handle
    const handle = document.createElement('div');
    handle.className = 'resize-handle';
    wrapper.appendChild(handle);

    let isResizing = false;
    let isDragging = false;
    let startX = 0;
    let startWidthPx = 0;

    const onMouseMove = (e: MouseEvent) => {
      if (isResizing) {
        const dx = e.clientX - startX;
        const newWidthPx = Math.max(50, startWidthPx + dx);
        const parentWidth = containerEl.clientWidth || 1;
        let newPercent = (newWidthPx / parentWidth) * 100;
        newPercent = Math.max(20, Math.min(150, newPercent)); // 20%–150%
        wrapper.style.width = `${newPercent}%`;
      } else if (isDragging) {
        const containerRect = containerEl.getBoundingClientRect();
        const mousePercent = ((e.clientX - containerRect.left) / containerRect.width) * 100;
        
        // Determine position based on mouse location percentage
        if (mousePercent < 33) {
          wrapper.style.marginLeft = '0';
          wrapper.style.marginRight = 'auto';
          (wrapper as any)._position = 'left';
        } else if (mousePercent > 66) {
          wrapper.style.marginLeft = 'auto';
          wrapper.style.marginRight = '0';
          (wrapper as any)._position = 'right';
        } else {
          wrapper.style.marginLeft = 'auto';
          wrapper.style.marginRight = 'auto';
          (wrapper as any)._position = 'center';
        }
      }
    };
    
    const onMouseUp = () => {
      if (isResizing) {
        isResizing = false;
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        // Persist size
        const parentWidth = containerEl.clientWidth || 1;
        const widthPx = wrapper.getBoundingClientRect().width;
        const savePercent = Math.max(1, Math.min(500, (widthPx / parentWidth) * 100));
        localStorage.setItem(sizeKey, savePercent.toFixed(2));
      } else if (isDragging) {
        isDragging = false;
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        wrapper.style.cursor = 'default';
        // Persist position
        localStorage.setItem(posKey, (wrapper as any)._position);
      }
    };

    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      isResizing = true;
      startX = e.clientX;
      startWidthPx = wrapper.getBoundingClientRect().width;
      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    });

    dragHandle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      isDragging = true;
      startX = e.clientX;
      wrapper.style.cursor = 'move';
      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    });

    // Double-click to reset both size and position
    wrapper.addEventListener('dblclick', () => {
      wrapper.style.width = '100%';
      wrapper.style.marginLeft = 'auto';
      wrapper.style.marginRight = 'auto';
      (wrapper as any)._position = 'center';
      localStorage.removeItem(sizeKey);
      localStorage.removeItem(posKey);
    });
  });
}

function setupResizableMermaidDiagrams(container: HTMLElement) {
  const diagrams = Array.from(container.querySelectorAll('.mermaid-diagram')) as HTMLElement[];
  diagrams.forEach((diagram) => {
    // Skip if already wrapped
    if (diagram.parentElement && diagram.parentElement.classList.contains('resizable-mermaid')) return;

    const wrapper = document.createElement('div');
    wrapper.className = 'resizable-mermaid';

    // Create unique key based on diagram id
    const sizeKey = `mermaidSize:${diagram.id || 'default'}`;
    const posKey = `mermaidPos:${diagram.id || 'default'}`;

    // Determine initial width percent (saved or default 100%)
    const containerEl = container as HTMLElement;
    const containerWidth = containerEl.clientWidth || 1;

    // Use saved percent if available
    const savedSize = localStorage.getItem(sizeKey);
    let percent = savedSize ? parseFloat(savedSize) : 100;
    if (!isFinite(percent) || percent <= 0) percent = 100;

    // Use saved position if available
    const savedPos = localStorage.getItem(posKey);
    let position = savedPos || 'center'; // 'left', 'center', 'right'

    // Move the diagram into wrapper
    diagram.replaceWith(wrapper);
    wrapper.appendChild(diagram);
    wrapper.style.width = `${percent}%`;
    
    // Apply horizontal position
    if (position === 'left') {
      wrapper.style.marginLeft = '0';
      wrapper.style.marginRight = 'auto';
    } else if (position === 'right') {
      wrapper.style.marginLeft = 'auto';
      wrapper.style.marginRight = '0';
    } else {
      wrapper.style.marginLeft = 'auto';
      wrapper.style.marginRight = 'auto';
    }
    
    (wrapper as any)._diagramSizeKey = sizeKey;
    (wrapper as any)._diagramPosKey = posKey;
    (wrapper as any)._position = position;

    // Add drag handle for positioning
    const dragHandle = document.createElement('div');
    dragHandle.className = 'drag-handle';
    dragHandle.innerHTML = '⋮⋮';
    dragHandle.title = 'Drag to reposition horizontally (Left/Center/Right)';
    wrapper.appendChild(dragHandle);

    // Add resize handle
    const handle = document.createElement('div');
    handle.className = 'resize-handle';
    wrapper.appendChild(handle);

    let isResizing = false;
    let isDragging = false;
    let startX = 0;
    let startWidthPx = 0;

    const onMouseMove = (e: MouseEvent) => {
      if (isResizing) {
        const dx = e.clientX - startX;
        const newWidthPx = Math.max(50, startWidthPx + dx);
        const parentWidth = containerEl.clientWidth || 1;
        let newPercent = (newWidthPx / parentWidth) * 100;
        newPercent = Math.max(20, Math.min(150, newPercent)); // 20%–150%
        wrapper.style.width = `${newPercent}%`;
      } else if (isDragging) {
        const containerRect = containerEl.getBoundingClientRect();
        const mousePercent = ((e.clientX - containerRect.left) / containerRect.width) * 100;
        
        // Determine position based on mouse location percentage
        if (mousePercent < 33) {
          wrapper.style.marginLeft = '0';
          wrapper.style.marginRight = 'auto';
          (wrapper as any)._position = 'left';
        } else if (mousePercent > 66) {
          wrapper.style.marginLeft = 'auto';
          wrapper.style.marginRight = '0';
          (wrapper as any)._position = 'right';
        } else {
          wrapper.style.marginLeft = 'auto';
          wrapper.style.marginRight = 'auto';
          (wrapper as any)._position = 'center';
        }
      }
    };
    
    const onMouseUp = () => {
      if (isResizing) {
        isResizing = false;
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        // Persist size
        const parentWidth = containerEl.clientWidth || 1;
        const widthPx = wrapper.getBoundingClientRect().width;
        const savePercent = Math.max(1, Math.min(500, (widthPx / parentWidth) * 100));
        localStorage.setItem(sizeKey, savePercent.toFixed(2));
      } else if (isDragging) {
        isDragging = false;
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        wrapper.style.cursor = 'default';
        // Persist position
        localStorage.setItem(posKey, (wrapper as any)._position);
      }
    };

    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      isResizing = true;
      startX = e.clientX;
      startWidthPx = wrapper.getBoundingClientRect().width;
      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    });

    dragHandle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      isDragging = true;
      startX = e.clientX;
      wrapper.style.cursor = 'move';
      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    });

    // Double-click to reset both size and position
    wrapper.addEventListener('dblclick', () => {
      wrapper.style.width = '100%';
      wrapper.style.marginLeft = 'auto';
      wrapper.style.marginRight = 'auto';
      (wrapper as any)._position = 'center';
      localStorage.removeItem(sizeKey);
      localStorage.removeItem(posKey);
    });
  });
}

function updateTabUI() {
  const tabsContainer = document.getElementById('tabs')!;
  tabsContainer.innerHTML = '';

  tabs.forEach((tab, index) => {
    const tabEl = document.createElement('div');
    tabEl.className = 'tab' + (index === activeTabIndex ? ' active' : '');
    const title = document.createElement('span');
    title.textContent = `${tab.title}${tab.isDirty ? '*' : ''}`;
    const close = document.createElement('span');
    close.className = 'tab-close';
    close.dataset.index = String(index);
    close.textContent = '✕';
    tabEl.append(title, close);
    
    tabEl.addEventListener('click', (e) => {
      if (!(e.target as HTMLElement).classList.contains('tab-close')) {
        renderTab(index);
      }
    });

    const closeBtn = tabEl.querySelector('.tab-close');
    closeBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      closeTab(index);
    });

    // Context menu (right click) on tab
    tabEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const menu = document.getElementById('tab-context-menu') as HTMLDivElement | null;
      if (!menu) return;
      menu.style.display = 'block';
      menu.style.left = `${e.clientX}px`;
      menu.style.top = `${e.clientY}px`;
      (menu as any)._tabIndex = index;
    });

    tabsContainer.appendChild(tabEl);
  });

  // Wire context menu actions once
  const menu = document.getElementById('tab-context-menu') as HTMLDivElement | null;
  if (menu && !(menu as any)._wired) {
    menu.addEventListener('click', (ev) => {
      const target = ev.target as HTMLElement;
      const action = target.getAttribute('data-action');
      const idx = (menu as any)._tabIndex as number | undefined;
      menu.style.display = 'none';
      if (action === 'close' && idx !== undefined) {
        closeTab(idx);
      } else if (action === 'close-others' && idx !== undefined) {
        closeOthers(idx);
      } else if (action === 'close-all') {
        closeAllTabs();
      }
    });
    (menu as any)._wired = true;
  }

  syncFileMenuState();
}

function syncFileMenuState() {
  const hasOpenFile = activeTabIndex >= 0 && !!tabs[activeTabIndex];
  window.menuState.setFileActionsEnabled(hasOpenFile).catch((error) => {
    console.error('[MENU] Failed to sync file menu state:', error);
  });
}

function fileDir(filePath: string): string {
  const i = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return i > 0 ? filePath.substring(0, i) : filePath;
}

type UnsavedChangesAction = 'save' | 'discard' | 'cancel';

async function confirmClosingDirtyTabs(tabsToClose: Tab[]): Promise<UnsavedChangesAction> {
  const dirtyTabs = tabsToClose.filter(tab => tab.isDirty);
  if (dirtyTabs.length === 0) {
    return 'discard';
  }

  const modal = document.getElementById('unsaved-changes-modal');
  const message = document.getElementById('unsaved-changes-message');
  const saveButton = document.getElementById('unsaved-changes-save');
  const discardButton = document.getElementById('unsaved-changes-discard');
  const cancelButton = document.getElementById('unsaved-changes-cancel');
  if (!modal || !message || !saveButton || !discardButton || !cancelButton) {
    console.error('[TABS] Unsaved changes dialog is unavailable.');
    return 'cancel';
  }

  const fileLabel = dirtyTabs.length === 1
    ? `"${dirtyTabs[0].title}" has unsaved changes.`
    : `${dirtyTabs.length} files have unsaved changes.`;
  message.textContent = `${fileLabel} Save changes before closing?`;
  modal.classList.remove('hidden');

  return new Promise(resolve => {
    const complete = (action: UnsavedChangesAction) => {
      modal.classList.add('hidden');
      saveButton.removeEventListener('click', save);
      discardButton.removeEventListener('click', discard);
      cancelButton.removeEventListener('click', cancel);
      resolve(action);
    };
    const save = () => complete('save');
    const discard = () => complete('discard');
    const cancel = () => complete('cancel');
    saveButton.addEventListener('click', save);
    discardButton.addEventListener('click', discard);
    cancelButton.addEventListener('click', cancel);
  });
}

async function saveTab(tab: Tab): Promise<boolean> {
  try {
    const result = await window.fileSystem.writeFile(tab.filePath, tab.content);
    if (!result.success) {
      console.error('[SAVE] Failed to write file:', result.error || 'Unknown error');
      showStatus('Save failed', 'error');
      return false;
    }

    tab.isDirty = false;
    const statsResult = await window.fileWatch.getFileStats(tab.filePath);
    if (statsResult.success) {
      tab.lastModified = statsResult.mtime;
    }
    return true;
  } catch (error) {
    console.error('[SAVE] Unexpected error while saving file:', error);
    showStatus('Save error', 'error');
    return false;
  }
}

async function prepareTabsForClose(tabsToClose: Tab[]): Promise<boolean> {
  const action = await confirmClosingDirtyTabs(tabsToClose);
  if (action === 'cancel') {
    return false;
  }

  if (action === 'save') {
    for (const tab of tabsToClose.filter(tab => tab.isDirty)) {
      if (!await saveTab(tab)) {
        return false;
      }
    }
  }

  return true;
}

async function cleanupRemovedTabs(removedTabs: Tab[]): Promise<void> {
  const removedDirs = new Set<string>();
  await Promise.all(removedTabs.map(async tab => {
    if (tab.filePath) {
      removedDirs.add(fileDir(tab.filePath));
      await window.fileWatch.unwatchFile(tab.filePath);
      await window.protocolDirs.disallowFiles(tab.filePath);
    }
  }));

  await Promise.all(Array.from(removedDirs).map(dir => {
    const stillInUse = tabs.some(tab => tab.filePath && fileDir(tab.filePath) === dir);
    return stillInUse ? Promise.resolve() : window.protocolDirs.disallow(dir);
  }));
}

async function closeTab(index: number) {
  const closingTab = tabs[index];
  if (!closingTab || !await prepareTabsForClose([closingTab])) {
    return;
  }

  tabs.splice(index, 1);
  await cleanupRemovedTabs([closingTab]);
  
  if (tabs.length === 0) {
    clearActiveDocumentView();
  } else if (index === activeTabIndex) {
    renderTab(Math.min(index, tabs.length - 1));
  } else if (index < activeTabIndex) {
    activeTabIndex--;
    // Regenerate TOC for newly shifted active tab
    generateTOC();
  }
  
  updateTabUI();
  saveSession();
  if (tabs.length > 0) {
    refreshEditorFromTab();
  }
}

async function closeAllTabs() {
  const tabsToClose = [...tabs];
  if (!await prepareTabsForClose(tabsToClose)) {
    return;
  }

  tabs.splice(0, tabs.length);
  await cleanupRemovedTabs(tabsToClose);
  clearActiveDocumentView();
  updateTabUI();
  saveSession(); // This will save an empty session, preventing unwanted restoration
}

async function closeOthers(index: number) {
  const keep = tabs[index];
  if (!keep) return;
  const tabsToClose = tabs.filter(tab => tab !== keep);
  if (!await prepareTabsForClose(tabsToClose)) {
    return;
  }

  tabs.splice(0, tabs.length, keep);
  await cleanupRemovedTabs(tabsToClose);
  activeTabIndex = 0;
  renderTab(0);
  updateTabUI();
  saveSession();
}

async function openFile() {
  try {
    const filePaths = await window.filePicker.pickFile();
    
    if (filePaths && filePaths.length > 0) {
      const uniquePaths = Array.from(new Set(filePaths.filter(Boolean)));
      for (let index = 0; index < uniquePaths.length; index++) {
        await openFilePath(uniquePaths[index], { activate: index === uniquePaths.length - 1 });
      }
    }
  } catch (error) {
    console.error('Error opening file:', error);
  }
}

// Open a specific file path (used by drag-and-drop)
async function openFilePath(filePath: string, options: { activate?: boolean; temporary?: boolean; onProgress?: (stage: string) => void } = {}) {
  const { activate = true, temporary = false, onProgress } = options;
  try {
    const existingIndex = temporary ? -1 : tabs.findIndex(t => t.filePath === filePath);
    if (existingIndex >= 0) {
      if (activate) {
        await renderTab(existingIndex, { onProgress });
      }
      return true;
    }

    onProgress?.('Reading file…');
    const fileResult = await window.fileSystem.readFile(filePath);
    if (!fileResult.success) {
      console.error('Error reading dropped file:', fileResult.error);
      showStatus('Open failed', 'error');
      return false;
    }

    const statsResult = await window.fileWatch.getFileStats(filePath);
    const lastModified = statsResult.success ? statsResult.mtime : Date.now();

    tabs.push({
      filePath,
      content: fileResult.content!,
      title: filePath.split(/[/\\]/).pop() || 'Untitled',
      lastModified
    });

    if (!temporary) {
      window.fileWatch.watchFile(filePath);
    }
    await window.protocolDirs.allow(fileDir(filePath));
    if (activate) {
      onProgress?.('Rendering markdown…');
      await renderTab(tabs.length - 1, { onProgress });
    }
    return true;
  } catch (error) {
    console.error('Error opening dropped file:', error);
    showStatus('Open error', 'error');
    return false;
  }
}

function saveSession() {
  window.session.save({
    openFiles: tabs.map(t => t.filePath),
     activeIndex: activeTabIndex,
     theme: currentThemeName,
     fontSizeFactor: fontSizeFactor
  });
}

async function saveActiveTab() {
  if (activeTabIndex < 0) {
    return;
  }

  const tab = tabs[activeTabIndex];
  if (!tab?.filePath) {
    return;
  }

  if (await saveTab(tab)) {
    updateTabUI();
    showStatus('Saved', 'success');
  }
}
function showStatus(message: string, type: 'success' | 'error' | 'saving') {
  const indicator = document.getElementById('status-indicator');
  if (!indicator) return;
  indicator.textContent = message;
  indicator.className = type;
  if (type !== 'saving') {
    setTimeout(() => {
      if (indicator.textContent === message) {
        indicator.textContent = '';
        indicator.className = '';
      }
    }, 2500);
  }
}

async function exportPDF(automaticOutput = false, onProgress?: (stage: string) => void): Promise<string | null> {
  if (activeTabIndex >= 0) {
    const tab = tabs[activeTabIndex];

    // Use the currently active theme
    const currentTheme = themes[currentThemeName];

    // Ensure page breaks are up to date and hide guides during export
    const ps = loadPageSettings();
    if (ps.pageView) {
      // Ensure layout matches pagination: apply page view and recompute breaks
      applyPageView(ps);
      clearPageGuides();
      computePageBreaks(ps);
    }

    onProgress?.('Generating PDF…');
    const pageSettings = loadPageSettings();
    const { widthIn, heightIn, marginsIn } = pageSettingsToInches(pageSettings);
    const savePath = await window.printExport.exportPDF(tab.filePath, currentTheme, {
      pageSize: { width: widthIn, height: heightIn },
      margins: marginsIn,
      orientation: pageSettings.orientation,
      pageView: pageSettings.pageView,
    }, automaticOutput);
    
    if (savePath) {
      // PDF saved successfully
      console.log('PDF saved to:', savePath);
    }

    // Restore guides if page view was on
    if (ps.pageView) {
      applyPageView(ps);
    }

    return savePath;
  }
  return null;
}

interface EpubImageResource {
  fileName: string;
  mediaType: string;
  base64: string;
}

interface EpubPayload {
  title: string;
  author: string;
  language: string;
  css: string;
  chapters: { title: string; xhtml: string }[];
  images: EpubImageResource[];
}

const EPUB_NATIVE_MEDIA_TYPE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif'
};

function normalizeMediaType(mediaType: string): string {
  return mediaType.split(';', 1)[0].trim().toLowerCase();
}

function epubMediaTypeFromUrl(url: string): string | null {
  const extension = (url.split(/[?#]/)[0].match(/\.([A-Za-z0-9]+)$/)?.[1] || '').toLowerCase();
  switch (extension) {
    case 'png': return 'image/png';
    case 'jpg':
    case 'jpeg': return 'image/jpeg';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    case 'avif': return 'image/avif';
    case 'bmp': return 'image/bmp';
    case 'tif':
    case 'tiff': return 'image/tiff';
    case 'svg': return 'image/svg+xml';
    default: return null;
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error('Failed to read image data'));
    reader.onload = () => {
      const result = String(reader.result || '');
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.readAsDataURL(blob);
  });
}

function isNativeEpubMediaType(mediaType: string): boolean {
  return Object.prototype.hasOwnProperty.call(EPUB_NATIVE_MEDIA_TYPE_EXTENSIONS, mediaType);
}

function blobWithMediaType(blob: Blob, mediaType: string | null): Blob {
  return mediaType && normalizeMediaType(blob.type) !== mediaType
    ? new Blob([blob], { type: mediaType })
    : blob;
}

async function rasterizeImageToPng(blob: Blob): Promise<Blob> {
  const arrayBuffer = await blob.arrayBuffer();
  const base64 = btoa(String.fromCharCode(...new Uint8Array(arrayBuffer)));
  const dataUrl = `data:${blob.type || 'image/svg+xml'};base64,${base64}`;

  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const element = new Image();
    const timeout = setTimeout(() => {
      element.onload = null;
      element.onerror = null;
      reject(new Error('Image load timed out'));
    }, 5_000);
    element.onload = () => { clearTimeout(timeout); resolve(element); };
    element.onerror = () => { clearTimeout(timeout); reject(new Error('The image could not be decoded for EPUB export')); };
    element.src = dataUrl;
  });

  if (image.naturalWidth === 0 || image.naturalHeight === 0) {
    throw new Error('The image has no intrinsic dimensions');
  }

  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d');
  if (!context) {
    throw new Error('Unable to create a canvas for EPUB image conversion');
  }
  context.drawImage(image, 0, 0);

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(converted => {
      if (converted) {
        resolve(converted);
        return;
      }
      reject(new Error('Unable to encode the EPUB image as PNG'));
    }, 'image/png');
  });
}

async function prepareEpubImage(blob: Blob, source: string): Promise<{ blob: Blob; mediaType: string }> {
  const responseMediaType = normalizeMediaType(blob.type);
  const sourceMediaType = epubMediaTypeFromUrl(source);
  const nativeMediaType = isNativeEpubMediaType(responseMediaType)
    ? responseMediaType
    : ((responseMediaType.length === 0 || responseMediaType === 'application/octet-stream')
      && sourceMediaType
      && isNativeEpubMediaType(sourceMediaType)
      ? sourceMediaType
      : null);

  if (nativeMediaType) {
    return { blob, mediaType: nativeMediaType };
  }

  const rasterMediaType = responseMediaType.startsWith('image/')
    ? responseMediaType
    : sourceMediaType;
  if (!rasterMediaType?.startsWith('image/')) {
    throw new Error(`Unsupported image media type "${responseMediaType || 'unknown'}"`);
  }

  return {
    blob: await rasterizeImageToPng(blobWithMediaType(blob, rasterMediaType)),
    mediaType: 'image/png'
  };
}

async function fetchEpubImage(source: string, documentPath: string): Promise<Blob> {
  try {
    const response = await fetch(source);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return await response.blob();
  } catch (browserError) {
    if (!/^https?:/i.test(source)) {
      throw browserError;
    }

    const remoteImage = await window.printExport.fetchEPUBImage(documentPath, source);
    if (!remoteImage.success || !remoteImage.base64) {
      const reason = remoteImage.error
        || (browserError instanceof Error ? browserError.message : String(browserError));
      throw new Error(`Unable to retrieve remote image: ${reason}`);
    }

    const binary = atob(remoteImage.base64);
    const bytes = Uint8Array.from(binary, byte => byte.charCodeAt(0));
    return new Blob([bytes], { type: remoteImage.mediaType || epubMediaTypeFromUrl(source) || '' });
  }
}

function removeEpubImage(element: HTMLImageElement): void {
  const wrapper = element.closest('.resizable-image');
  element.remove();
  if (wrapper && !wrapper.querySelector('img')) {
    wrapper.remove();
  }
}

async function rasterizeSvgElement(
  svg: SVGSVGElement,
  fontCache?: SVGSVGElement
): Promise<Blob> {
  const svgClone = svg.cloneNode(true) as SVGSVGElement;

  if (fontCache) {
    const usesGlyphs = Array.from(svgClone.querySelectorAll('use')).some(
      use => (use.getAttribute('xlink:href') || use.getAttribute('href') || '').startsWith('#MJX-')
    );
    if (usesGlyphs) {
      for (const defs of Array.from(fontCache.querySelectorAll('defs'))) {
        svgClone.insertBefore(defs.cloneNode(true), svgClone.firstChild);
      }
    }
  }

  const viewBox = svgClone.getAttribute('viewBox');
  if (viewBox) {
    const parts = viewBox.split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      const scaleFactor = 3;
      svgClone.setAttribute('width', String(Math.ceil(parts[2] * scaleFactor)));
      svgClone.setAttribute('height', String(Math.ceil(parts[3] * scaleFactor)));
    } else if (parts.length === 4 && (parts[2] <= 0 || parts[3] <= 0)) {
      throw new Error('SVG has zero or negative viewBox dimensions');
    }
  }

  if (!svgClone.getAttribute('xmlns')) {
    svgClone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  }

  const svgString = new XMLSerializer().serializeToString(svgClone);
  const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
  return rasterizeImageToPng(blob);
}

async function rasterizeEpubSvgs(
  root: HTMLElement,
  images: EpubImageResource[],
  fontCache?: SVGSVGElement
): Promise<void> {
  const topLevelSvgs = Array.from(root.querySelectorAll('svg')).filter(
    svg => !svg.parentElement?.closest('svg')
  );

  if (topLevelSvgs.length === 0) return;

  // Separate MathJax SVGs from non-MathJax SVGs. MathJax SVGs are kept as
  // inline SVGs in the EPUB (the font cache is serialized alongside them in
  // the chapter XHTML). Only non-MathJax SVGs (Mermaid, Draw.io, raw markdown)
  // are rasterized to PNG — there are typically very few of these.
  // After prepareEpubContent, mjx-container is unwrapped into .math-inline / .math-display.
  const nonMathSvgs = topLevelSvgs.filter(svg => !svg.closest('.math-inline, .math-display'));
  if (nonMathSvgs.length === 0) return;

  const BATCH_SIZE = 10;

  for (let batchStart = 0; batchStart < nonMathSvgs.length; batchStart += BATCH_SIZE) {
    const batch = nonMathSvgs.slice(batchStart, batchStart + BATCH_SIZE);

    const results = await Promise.allSettled(
      batch.map(svg => rasterizeSvgElement(svg as SVGSVGElement, fontCache))
    );

    for (let j = 0; j < batch.length; j++) {
      const svg = batch[j];
      const result = results[j];
      if (result.status === 'rejected') {
        console.error('[EPUB] Failed to rasterize inline SVG:', result.reason);
        svg.remove();
        continue;
      }

      const pngBlob = result.value;
      const fileName = `image-${images.length + 1}.png`;
      images.push({
        fileName,
        mediaType: 'image/png',
        base64: await blobToBase64(pngBlob)
      });

      const img = document.createElement('img');
      img.setAttribute('src', `../images/${fileName}`);
      img.setAttribute('alt', '');
      img.setAttribute('style', 'max-width:100%; height:auto');
      svg.replaceWith(img);
    }
  }
}

// Embeds every <img> as an EPUB resource so the book stays self-contained.
async function collectEpubImages(root: HTMLElement, documentPath: string): Promise<EpubImageResource[]> {
  const images: EpubImageResource[] = [];
  const cache = new Map<string, string>();
  const elements = Array.from(root.querySelectorAll('img'));

  for (const element of elements) {
    const source = element.getAttribute('src') || '';
    if (!source) {
      removeEpubImage(element);
      continue;
    }

    const cached = cache.get(source);
    if (cached) {
      element.setAttribute('src', cached);
      continue;
    }

    try {
      const sourceBlob = await fetchEpubImage(source, documentPath);
      const image = await prepareEpubImage(sourceBlob, source);
      const fileName = `image-${images.length + 1}.${EPUB_NATIVE_MEDIA_TYPE_EXTENSIONS[image.mediaType]}`;
      images.push({ fileName, mediaType: image.mediaType, base64: await blobToBase64(image.blob) });

      const href = `../images/${fileName}`;
      cache.set(source, href);
      element.setAttribute('src', href);
    } catch (error) {
      console.error('[EPUB] Failed to embed image:', source, error);
      removeEpubImage(element);
    }
  }

  return images;
}

// Strips viewer-only chrome and normalizes markup that e-readers cannot interpret.
function prepareEpubContent(clone: HTMLElement): void {
  clone.querySelectorAll('.page-guide, .resize-handle, .drag-handle, script, link, #MJX-SVG-global-cache').forEach(el => el.remove());
  clone.querySelectorAll('picture source').forEach(source => source.remove());
  clone.querySelectorAll('img').forEach(image => {
    image.removeAttribute('srcset');
    image.removeAttribute('sizes');
    image.removeAttribute('loading');
    image.removeAttribute('decoding');
  });
  clone.querySelectorAll('style').forEach(style => {
    if (!style.closest('svg')) {
      style.remove();
    }
  });

  clone.querySelectorAll('.mermaid-diagram foreignObject').forEach(foreignObject => {
    foreignObject.querySelectorAll('br').forEach(lineBreak => lineBreak.replaceWith('\n'));
    const lines = (foreignObject.textContent || '')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      foreignObject.remove();
      return;
    }

    const width = Number.parseFloat(foreignObject.getAttribute('width') || '0');
    const height = Number.parseFloat(foreignObject.getAttribute('height') || '0');
    const labelWidth = Number.isFinite(width) && width > 0 ? width : 200;
    const labelHeight = Number.isFinite(height) && height > 0 ? height : 24;
    const fontSize = 16;
    const lineHeight = fontSize * 1.2;
    const startY = (labelHeight - (lines.length - 1) * lineHeight) / 2;
    const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    text.setAttribute('class', 'epub-mermaid-label');
    text.setAttribute('x', String(labelWidth / 2));
    text.setAttribute('y', String(startY));
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('font-family', 'Arial, Helvetica, sans-serif');
    text.setAttribute('font-size', String(fontSize));
    text.setAttribute('fill', '#1f2937');

    lines.forEach((line, index) => {
      const span = document.createElementNS('http://www.w3.org/2000/svg', 'tspan');
      span.setAttribute('x', String(labelWidth / 2));
      span.setAttribute('dy', index === 0 ? '0' : String(lineHeight));
      span.textContent = line;
      text.appendChild(span);
    });

    foreignObject.replaceWith(text);
  });

  clone.querySelectorAll(
    '.mermaid-diagram text'
  ).forEach(element => {
    const styledElement = element as HTMLElement | SVGElement;
    styledElement.style.setProperty('color', '#1f2937', 'important');
    styledElement.style.setProperty('fill', '#1f2937', 'important');
  });

  clone.querySelectorAll('mjx-container').forEach(container => {
    const svg = container.querySelector('svg');
    const replacement = document.createElement(container.getAttribute('display') === 'true' ? 'div' : 'span');
    replacement.className = container.getAttribute('display') === 'true' ? 'math-display' : 'math-inline';
    if (svg) {
      replacement.appendChild(svg);
    } else {
      replacement.textContent = container.textContent || '';
    }
    container.replaceWith(replacement);
  });

  clone.querySelectorAll('.resizable-image').forEach(wrapper => {
    wrapper.removeAttribute('style');
  });

  clone.querySelectorAll('[contenteditable], [draggable], [tabindex]').forEach(el => {
    el.removeAttribute('contenteditable');
    el.removeAttribute('draggable');
    el.removeAttribute('tabindex');
  });

  clone.querySelectorAll('svg').forEach(svg => {
    if (!svg.getAttribute('xmlns')) {
      svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    }
  });
}

function serializeEpubNodes(nodes: Node[], mathJaxFontCache?: SVGSVGElement): string {
  const serializer = new XMLSerializer();
  const fontCache = mathJaxFontCache ? serializer.serializeToString(mathJaxFontCache) : '';
  return nodes
    .map(node => serializer.serializeToString(node))
    .join('\n')
    .replace(/ xmlns="http:\/\/www\.w3\.org\/1999\/xhtml"/g, '')
    .replace(/^/, fontCache);
}

// Splits the document at top-level <h1> boundaries so readers get a usable spine.
function buildEpubChapters(
  clone: HTMLElement,
  fallbackTitle: string,
  mathJaxFontCache?: SVGSVGElement
): { title: string; xhtml: string }[] {
  const chapters: { title: string; nodes: Node[] }[] = [];
  let current: { title: string; nodes: Node[] } | null = null;

  for (const node of Array.from(clone.childNodes)) {
    if (node.nodeType === Node.ELEMENT_NODE && (node as Element).tagName === 'H1') {
      current = { title: (node.textContent || fallbackTitle).trim() || fallbackTitle, nodes: [node] };
      chapters.push(current);
      continue;
    }
    if (!current) {
      current = { title: fallbackTitle, nodes: [] };
      chapters.push(current);
    }
    current.nodes.push(node);
  }

  return chapters
    .map(chapter => ({
      title: chapter.title,
      xhtml: serializeEpubNodes(chapter.nodes, mathJaxFontCache).trim()
    }))
    .filter(chapter => chapter.xhtml.length > 0);
}

function epubThemeCss(): string {
  const theme = themes[currentThemeName];
  return `body { font-family: ${theme.fontFamily}; line-height: ${theme.lineHeight}; }
h1, h2, h3, h4, h5, h6 { color: ${theme.heading}; }
a { color: ${theme.link}; }
code, pre { font-family: ${theme.codeFontFamily}; background: ${theme.codeBg}; color: ${theme.codeText}; }
pre { padding: 0.8em; border-radius: 4px; }
blockquote { background: ${theme.quoteBg}; border-left: 4px solid ${theme.quoteBorder}; color: ${theme.quoteText}; margin: 1em 0; padding: 0.5em 1em; }
.math-display { display: block; text-align: center; margin: 1em 0; }
.resizable-image { text-align: center; }
`;
}

async function buildEpubPayload(tab: Tab, onProgress?: (stage: string) => void): Promise<EpubPayload | null> {
  const contentDiv = document.getElementById('markdown-content');
  if (!contentDiv) return null;

  onProgress?.('Waiting for rendering to finish…');
  await waitForRenderingComplete();

  const clone = contentDiv.cloneNode(true) as HTMLElement;
  prepareEpubContent(clone);
  onProgress?.('Collecting images…');
  const images = await collectEpubImages(clone, tab.filePath);
  const mathJaxFontCacheSource = document.getElementById('MJX-SVG-global-cache');
  let mathJaxFontCache: SVGSVGElement | undefined;
  if (mathJaxFontCacheSource) {
    mathJaxFontCache = mathJaxFontCacheSource.cloneNode(true) as SVGSVGElement;
    mathJaxFontCache.removeAttribute('id');
  }

  onProgress?.('Rasterizing SVGs…');
  await rasterizeEpubSvgs(clone, images, mathJaxFontCache);

  const hasRemainingSvgs = !!clone.querySelector('svg');
  const documentTitle = (clone.querySelector('h1')?.textContent || tab.title).trim() || tab.title;
  const chapters = buildEpubChapters(clone, documentTitle, hasRemainingSvgs ? mathJaxFontCache : undefined);

  return {
    title: documentTitle,
    author: 'PrintDown',
    language: document.documentElement.lang || 'en',
    css: epubThemeCss(),
    chapters,
    images
  };
}

async function exportEPUB(automaticOutput = false, onProgress?: (stage: string) => void): Promise<string | null> {
  if (activeTabIndex < 0) return null;
  const tab = tabs[activeTabIndex];
  if (!tab) return null;

  try {
    const payload = await buildEpubPayload(tab, onProgress);
    if (!payload) {
      showStatus('EPUB export failed', 'error');
      return null;
    }

    onProgress?.('Writing EPUB file…');
    const savePath = await window.printExport.exportEPUB(tab.filePath, payload, automaticOutput);
    if (savePath) {
      console.log('EPUB saved to:', savePath);
      if (!automaticOutput) {
        showStatus('Exported to EPUB', 'success');
      }
    }
    return savePath;
  } catch (error) {
    console.error('[EPUB] Export failed:', error);
    if (!automaticOutput) {
      showStatus('EPUB export failed', 'error');
    }
    return null;
  }
}

interface FolderConversionProgress {
  completed: number;
  total: number;
  failures: string[];
}

type FolderConversionFormat = 'pdf' | 'epub';

function updateFolderConversionProgress(
  progress: FolderConversionProgress,
  format: FolderConversionFormat,
  currentFileName?: string
): void {
  const label = document.getElementById('folder-conversion-progress-label');
  const detail = document.getElementById('folder-conversion-progress-detail');
  const bar = document.getElementById('folder-conversion-progress-bar') as HTMLProgressElement | null;
  if (!label || !detail || !bar) return;

  const formatLabel = format.toUpperCase();
  label.textContent = progress.completed === progress.total
    ? (progress.failures.length === 0
      ? `Converted ${progress.total} Markdown ${progress.total === 1 ? 'file' : 'files'} to ${formatLabel}.`
      : `Finished with ${progress.failures.length} failed ${progress.failures.length === 1 ? 'file' : 'files'}.`)
    : `Converting ${progress.completed + 1} of ${progress.total} Markdown files…`;
  detail.textContent = currentFileName || (progress.failures.length > 0
    ? `Failed: ${progress.failures.join(', ')}`
    : '');
  bar.max = progress.total;
  bar.value = progress.completed;
}

async function convertMarkdownFiles(
  filePaths: string[],
  format: FolderConversionFormat,
  source: 'file' | 'folder'
): Promise<void> {
  const modal = document.getElementById('folder-conversion-modal');
  const closeButton = document.getElementById('folder-conversion-close') as HTMLButtonElement | null;
  const modalTitle = document.getElementById('folder-conversion-title');
  if (!modal || !closeButton) {
    console.error('[CONVERT] Folder conversion dialog is unavailable.');
    showStatus('Folder conversion unavailable', 'error');
    return;
  }

  if (filePaths.length === 0) {
    showStatus('No Markdown files found in the selected folder', 'error');
    return;
  }

  const formatLabel = format.toUpperCase();
  if (modalTitle) {
    modalTitle.textContent = source === 'folder'
      ? `Convert Markdown Folder to ${formatLabel}s`
      : `Convert Markdown File to ${formatLabel}`;
  }

  const originalActiveTabIndex = activeTabIndex;
  const temporaryTabs: Tab[] = [];
  const progress: FolderConversionProgress = { completed: 0, total: filePaths.length, failures: [] };
  closeButton.hidden = true;
  modal.classList.remove('hidden');
  updateFolderConversionProgress(progress, format, 'Preparing conversion…');

  try {
    for (const filePath of filePaths) {
      const fileName = filePath.split(/[/\\]/).pop() || filePath;
      const reportStage = (stage: string) => {
        updateFolderConversionProgress(progress, format, `${fileName}: ${stage}`);
      };
      reportStage('Opening file…');
      const opened = await openFilePath(filePath, { temporary: true, onProgress: reportStage });
      const temporaryTab = tabs[tabs.length - 1];
      if (!opened || !temporaryTab) {
        progress.failures.push(fileName);
      } else {
        temporaryTabs.push(temporaryTab);
        reportStage(`Exporting to ${format.toUpperCase()}…`);
        const outputPath = format === 'epub'
          ? await exportEPUB(true, reportStage)
          : await exportPDF(true, reportStage);
        if (!outputPath) {
          progress.failures.push(temporaryTab.title);
        }
      }
      progress.completed++;
      updateFolderConversionProgress(progress, format, fileName);
    }
  } catch (error) {
    console.error('[CONVERT] Folder conversion failed:', error);
    progress.failures.push('Unexpected conversion error');
  } finally {
    const temporaryTabSet = new Set(temporaryTabs);
    const removedTabs = tabs.filter(tab => temporaryTabSet.has(tab));
    for (let index = tabs.length - 1; index >= 0; index--) {
      if (temporaryTabSet.has(tabs[index])) {
        tabs.splice(index, 1);
      }
    }
    await cleanupRemovedTabs(removedTabs);

    if (originalActiveTabIndex >= 0 && tabs[originalActiveTabIndex]) {
      await renderTab(originalActiveTabIndex);
    } else {
      clearActiveDocumentView();
    }
    updateTabUI();
    updateFolderConversionProgress(progress, format);
    closeButton.hidden = false;
    showStatus(
      progress.failures.length === 0
        ? `Converted ${progress.total} Markdown files to ${formatLabel}`
        : `Converted ${progress.total - progress.failures.length} of ${progress.total} files`,
      progress.failures.length === 0 ? 'success' : 'error'
    );
  }
}

// Store console logs for debug copying with tab information
interface LogEntry {
  timestamp: string;
  level: string;
  message: string;
  tabIndex: number | null;
}
const MAX_LOG_ENTRIES = 1000;
const consoleLogs: LogEntry[] = [];
const originalConsole = {
  log: console.log,
  warn: console.warn,
  error: console.error,
  info: console.info
};

// Helper function to get current tab index
function getCurrentTabIndex(): number | null {
  return activeTabIndex >= 0 ? activeTabIndex : null;
}

function pushLog(level: string, args: any[]): void {
  const message = args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
  if (consoleLogs.length >= MAX_LOG_ENTRIES) {
    consoleLogs.splice(0, Math.floor(MAX_LOG_ENTRIES / 4)); // drop oldest 25%
  }
  consoleLogs.push({ timestamp: new Date().toISOString(), level, message, tabIndex: getCurrentTabIndex() });
}

// Override console methods to capture logs with tab information
console.log   = (...args: any[]) => { pushLog('LOG',   args); originalConsole.log(...args);   };
console.warn  = (...args: any[]) => { pushLog('WARN',  args); originalConsole.warn(...args);  };
console.error = (...args: any[]) => { pushLog('ERROR', args); originalConsole.error(...args); };
console.info  = (...args: any[]) => { pushLog('INFO',  args); originalConsole.info(...args);  };

async function copyDebugLogs() {
  // Get app version
  const appVersion = await window.appVersion();
  
  // Filter logs for the active tab only
  const activeTabLogs = activeTabIndex >= 0 
    ? consoleLogs.filter(log => log.tabIndex === activeTabIndex || log.tabIndex === null)
    : consoleLogs;
  
  // Format logs as strings
  const formattedLogs = activeTabLogs.slice(-500).map(log => {
    const tabInfo = log.tabIndex !== null ? `[Tab ${log.tabIndex}]` : '[Global]';
    return `[${log.level}] ${log.timestamp} ${tabInfo} ${log.message}`;
  });
  
  const debugInfo = [
    '=== PrintDown Debug Logs ===',
   
   
    `Generated: ${new Date().toISOString()}`,
    `App Version: ${appVersion}`,
    '',
    'Environment:',
    `User Agent: ${navigator.userAgent}`,
    `Platform: ${navigator.platform}`,
    '',
    'Active Tab:',
    activeTabIndex >= 0 
      ? `Index: ${activeTabIndex}, File: ${tabs[activeTabIndex]?.filePath || 'N/A'}` 
      : 'No active tab',
    '',
    'MathJax Info:',
             `Available: ${window.MathJax ? 'Yes' : 'No'}`,
    `Version: ${window.MathJax?.version || 'N/A'}`,
    '',
    'Mermaid Info:',
    `Available: ${window.mermaid ? 'Yes' : 'No'}`,
    `Version: ${window.mermaid?.version || 'N/A'}`,
    '',
    'UML Info:',
    `Available: ${window.Diagram ? 'Yes' : 'No'}`,
    '',
    'Console Logs (Active Tab Only):',
    '---',
    ...formattedLogs,
    '---',
    '',
    `Logs for this tab: ${activeTabLogs.length}`,
    `Total logs captured: ${consoleLogs.length}`
  ].join('\n');
  
  await window.clipboard.writeText(debugInfo);
  console.log(`[DEBUG] Debug logs copied to clipboard (App v${appVersion}, Tab ${activeTabIndex >= 0 ? activeTabIndex : 'N/A'})`);
}

// ── Merge Markdown files ────────────────────────────────────────────────────

const MERGE_PAGE_BREAK_HTML = '<div class="page-break-before" style="break-before: page; page-break-before: always;"></div>';

let mergeFilePaths: string[] = [];

function pathSeparatorFor(filePath: string): string {
  return filePath.includes('\\') && !filePath.includes('/') ? '\\' : '/';
}

function isAbsoluteOrExternalResource(target: string): boolean {
  return (
    target.startsWith('/') ||
    target.startsWith('#') ||
    /^[a-zA-Z]:[\\/]/.test(target) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)
  );
}

function resolveAgainstDir(baseDir: string, relative: string): string {
  const separator = pathSeparatorFor(baseDir);
  const segments = baseDir.split(/[/\\]/);
  for (const segment of relative.split(/[/\\]/)) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > 1) segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join(separator);
}

// Image references are rewritten relative to the merged file's own folder so the
// result stays portable, matching how PrintDown resolves relative image paths.
function rewriteImagePaths(content: string, sourceDir: string, outputDir: string): string {
  const markdownImage = /(!\[[^\]]*\]\(\s*)(<[^>]*>|[^)\s]+)(\s*(?:"[^"]*"|'[^']*')?\s*\))/g;
  const htmlImage = /(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi;
  const rewrite = (target: string): string => {
    const trimmed = target.replace(/^<|>$/g, '');
    if (!trimmed || isAbsoluteOrExternalResource(trimmed)) return target;
    return relativePathBetween(outputDir, resolveAgainstDir(sourceDir, trimmed));
  };

  let inFence = false;
  return content
    .split('\n')
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      return line
        .replace(markdownImage, (_match, prefix, target, suffix) => `${prefix}${rewrite(target)}${suffix}`)
        .replace(htmlImage, (_match, prefix, quote, target) => `${prefix}${quote}${rewrite(target)}${quote}`);
    })
    .join('\n');
}

function relativePathBetween(fromDir: string, target: string): string {
  const fromSegments = fromDir.split(/[/\\]/).filter(Boolean);
  const targetSegments = target.split(/[/\\]/).filter(Boolean);
  let shared = 0;
  while (shared < fromSegments.length && shared < targetSegments.length
    && fromSegments[shared] === targetSegments[shared]) {
    shared++;
  }
  // Nothing in common (e.g. different Windows drives) — keep the absolute path.
  if (shared === 0) return target;
  const upward = new Array(fromSegments.length - shared).fill('..');
  return [...upward, ...targetSegments.slice(shared)].join('/') || '.';
}

function splitFrontMatter(content: string): { frontMatter: string; body: string } {
  const match = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) {
    return { frontMatter: '', body: content };
  }
  return { frontMatter: match[0].trim(), body: content.slice(match[0].length) };
}

async function buildMergedMarkdown(filePaths: string[], outputPath: string, insertPageBreaks: boolean): Promise<string> {
  const outputDir = fileDir(outputPath);
  const sections: string[] = [];
  let frontMatter = '';

  for (const filePath of filePaths) {
    const result = await window.fileSystem.readFile(filePath);
    if (!result.success) {
      throw new Error(`Could not read ${filePath.split(/[/\\]/).pop()}: ${result.error || 'unknown error'}`);
    }
    const parsed = splitFrontMatter(result.content || '');
    // Only the first document's front matter survives; later blocks would render
    // as stray horizontal rules in the middle of the merged document.
    if (!frontMatter && parsed.frontMatter) {
      frontMatter = parsed.frontMatter;
    }
    sections.push(rewriteImagePaths(parsed.body, fileDir(filePath), outputDir).trim());
  }

  const separator = insertPageBreaks ? `\n\n${MERGE_PAGE_BREAK_HTML}\n\n` : '\n\n';
  const body = sections.filter(section => section.length > 0).join(separator);
  return `${frontMatter ? `${frontMatter}\n\n` : ''}${body}\n`;
}

function setMergeStatus(message: string, isError = false): void {
  const status = document.getElementById('merge-status-message');
  if (!status) return;
  status.textContent = message;
  status.classList.toggle('error', isError);
}

function renderMergeFileList(): void {
  const list = document.getElementById('merge-file-list');
  const emptyMessage = document.getElementById('merge-empty-message');
  const confirmButton = document.getElementById('merge-confirm') as HTMLButtonElement | null;
  if (!list) return;

  list.innerHTML = '';
  if (emptyMessage) {
    emptyMessage.classList.toggle('hidden', mergeFilePaths.length > 0);
  }
  if (confirmButton) {
    confirmButton.disabled = mergeFilePaths.length < 2;
  }

  mergeFilePaths.forEach((filePath, index) => {
    const item = document.createElement('li');

    const position = document.createElement('span');
    position.className = 'merge-file-index';
    position.textContent = `${index + 1}.`;

    const info = document.createElement('div');
    info.className = 'merge-file-info';
    const name = document.createElement('div');
    name.className = 'merge-file-name';
    name.textContent = filePath.split(/[/\\]/).pop() || filePath;
    const dir = document.createElement('div');
    dir.className = 'merge-file-dir';
    dir.textContent = fileDir(filePath);
    info.append(name, dir);

    const actions = document.createElement('div');
    actions.className = 'merge-file-actions';

    const moveUp = document.createElement('button');
    moveUp.textContent = '↑';
    moveUp.title = 'Move up';
    moveUp.disabled = index === 0;
    moveUp.addEventListener('click', () => moveMergeFile(index, index - 1));

    const moveDown = document.createElement('button');
    moveDown.textContent = '↓';
    moveDown.title = 'Move down';
    moveDown.disabled = index === mergeFilePaths.length - 1;
    moveDown.addEventListener('click', () => moveMergeFile(index, index + 1));

    const remove = document.createElement('button');
    remove.textContent = 'Remove';
    remove.title = 'Remove from merge';
    remove.addEventListener('click', () => {
      mergeFilePaths.splice(index, 1);
      setMergeStatus('');
      renderMergeFileList();
    });

    actions.append(moveUp, moveDown, remove);
    item.append(position, info, actions);
    list.appendChild(item);
  });
}

function moveMergeFile(from: number, to: number): void {
  if (to < 0 || to >= mergeFilePaths.length) return;
  const [moved] = mergeFilePaths.splice(from, 1);
  mergeFilePaths.splice(to, 0, moved);
  setMergeStatus('');
  renderMergeFileList();
}

function openMergeMarkdownModal(): void {
  const modal = document.getElementById('merge-markdown-modal');
  if (!modal) return;
  setMergeStatus('');
  renderMergeFileList();
  modal.classList.remove('hidden');
}

function closeMergeMarkdownModal(): void {
  document.getElementById('merge-markdown-modal')?.classList.add('hidden');
}

async function addMergeFiles(): Promise<void> {
  const picked = await window.markdownMerge.pickFiles();
  if (!picked || picked.length === 0) return;
  const added = picked.filter(filePath => !mergeFilePaths.includes(filePath));
  mergeFilePaths.push(...added);
  const skipped = picked.length - added.length;
  setMergeStatus(skipped > 0 ? `${skipped} file(s) already in the list were skipped.` : '');
  renderMergeFileList();
}

async function performMerge(): Promise<void> {
  if (mergeFilePaths.length < 2) {
    setMergeStatus('Add at least two files to merge.', true);
    return;
  }

  const confirmButton = document.getElementById('merge-confirm') as HTMLButtonElement | null;
  const pageBreakToggle = document.getElementById('merge-page-break') as HTMLInputElement | null;
  if (confirmButton) confirmButton.disabled = true;
  setMergeStatus('Merging…');

  try {
    const destination = await window.markdownMerge.pickDestination('merged.md');
    if (destination.canceled || !destination.filePath) {
      setMergeStatus('');
      return;
    }

    const merged = await buildMergedMarkdown(mergeFilePaths, destination.filePath, !!pageBreakToggle?.checked);
    const writeResult = await window.fileSystem.writeFile(destination.filePath, merged);
    if (!writeResult.success) {
      setMergeStatus(writeResult.error || 'Merge failed.', true);
      return;
    }

    closeMergeMarkdownModal();
    // Source folders stay reachable so images that now live outside the merged
    // file's own folder still resolve through the printdown:// protocol.
    await Promise.all(mergeFilePaths.map(filePath => window.protocolDirs.allow(fileDir(filePath))));
    mergeFilePaths = [];
    renderMergeFileList();
    await openFilePath(destination.filePath);
    showStatus('Merged', 'success');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[MERGE] Failed:', message);
    setMergeStatus(message, true);
  } finally {
    if (confirmButton) confirmButton.disabled = mergeFilePaths.length < 2;
  }
}

function setupMergeMarkdownUI(): void {
  const modal = document.getElementById('merge-markdown-modal');
  if (!modal) return;

  document.getElementById('merge-markdown-close')?.addEventListener('click', closeMergeMarkdownModal);
  document.getElementById('merge-cancel')?.addEventListener('click', closeMergeMarkdownModal);
  document.getElementById('merge-add-files')?.addEventListener('click', () => {
    void addMergeFiles();
  });
  document.getElementById('merge-clear-files')?.addEventListener('click', () => {
    mergeFilePaths = [];
    setMergeStatus('');
    renderMergeFileList();
  });
  document.getElementById('merge-confirm')?.addEventListener('click', () => {
    void performMerge();
  });
  document.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Escape' && !modal.classList.contains('hidden')) {
      closeMergeMarkdownModal();
      event.preventDefault();
    }
  });
  renderMergeFileList();
}

// Log app version on startup
window.appVersion().then(version => {
  console.log(`[APP] PrintDown renderer loaded, version: ${version}`);
});

// Event listeners
window.menuEvents.onMenuOpen(openFile);
window.menuEvents.onMenuExportPDF(exportPDF);
window.menuEvents.onMenuExportEPUB(() => {
  void exportEPUB();
});
window.menuEvents.onMenuConvertFolderToPDF((filePaths) => {
  void convertMarkdownFiles(filePaths, 'pdf', 'folder');
});
window.menuEvents.onMenuConvertFileToEPUB((filePath) => {
  void convertMarkdownFiles([filePath], 'epub', 'file');
});
window.menuEvents.onMenuConvertFolderToEPUB((filePaths) => {
  void convertMarkdownFiles(filePaths, 'epub', 'folder');
});
window.menuEvents.onMenuMergeMarkdown(openMergeMarkdownModal);
document.getElementById('folder-conversion-close')?.addEventListener('click', () => {
  document.getElementById('folder-conversion-modal')?.classList.add('hidden');
});
window.menuEvents.onMenuCopyDebugLogs(copyDebugLogs);
window.menuEvents.onMenuSave(async () => {
  await saveActiveTab();
});
setupPageSettingsUI();
setupMergeMarkdownUI();

// Recompute pagination on window resize
window.addEventListener('resize', scheduleReflow);
// Also after mouse/touch interactions (e.g., resizable diagrams/images)
['mouseup', 'touchend'].forEach(evt => window.addEventListener(evt, scheduleReflow));

// Renderer-side keyboard shortcut handler.
// The menu accelerators in main.ts cover native usage; this handler covers
// Playwright tests and any non-native code path that sends DOM key events.
document.addEventListener('keydown', (e: KeyboardEvent) => {
  if (!e.ctrlKey && !e.metaKey) return;
  switch (e.key) {
    case '=':
    case '+':
      if (fontSizeFactor < MAX_FACTOR) {
        fontSizeFactor = Math.min(MAX_FACTOR, fontSizeFactor + STEP);
        applyFontSizeFactor(fontSizeFactor);
      }
      e.preventDefault();
      break;
    case '-':
      if (fontSizeFactor > MIN_FACTOR) {
        fontSizeFactor = Math.max(MIN_FACTOR, fontSizeFactor - STEP);
        applyFontSizeFactor(fontSizeFactor);
      }
      e.preventDefault();
      break;
    case '0':
      fontSizeFactor = 1.0;
      applyFontSizeFactor(fontSizeFactor);
      e.preventDefault();
      break;
    case 's':
    case 'S':
      saveActiveTab().catch(console.error);
      e.preventDefault();
      break;
    case '\\':
      toggleTOC();
      e.preventDefault();
      break;
  }
});

// Font size menu events
window.menuEvents.onMenuFontIncrease(() => {
  if (fontSizeFactor < MAX_FACTOR) {
    fontSizeFactor = Math.min(MAX_FACTOR, fontSizeFactor + STEP);
    applyFontSizeFactor(fontSizeFactor);
  }
});

window.menuEvents.onMenuFontDecrease(() => {
  if (fontSizeFactor > MIN_FACTOR) {
    fontSizeFactor = Math.max(MIN_FACTOR, fontSizeFactor - STEP);
    applyFontSizeFactor(fontSizeFactor);
  }
});

window.menuEvents.onMenuFontReset(() => {
  fontSizeFactor = 1.0;
  applyFontSizeFactor(fontSizeFactor);
});

// Theme change menu event
window.menuEvents.onMenuThemeChange((_event: any, theme: string) => {
  applyTheme(theme as keyof typeof themes);
  // Update the dropdown if it exists (for consistency)
  const themeSelect = document.getElementById('theme-select') as HTMLSelectElement;
  if (themeSelect) {
    themeSelect.value = theme;
  }
});

// TOC toggle menu event
window.menuEvents.onMenuToggleTOC(() => {
  toggleTOC();
});

window.headlessConversion.onStart(async (filePath) => {
  try {
    await openFilePath(filePath);
    const pdfPath = await exportPDF();
    await window.headlessConversion.complete(!!pdfPath, pdfPath ? undefined : 'PDF export did not return a file path.');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[CONVERT] Headless conversion failed:', error);
    await window.headlessConversion.complete(false, message);
  }
});

// Handle files opened from system (double-click on .md file)
window.menuEvents.onOpenFileFromSystem(async (_event: any, filePath: string) => {
  try {
    const fileResult = await window.fileSystem.readFile(filePath);
    if (fileResult.success && fileResult.content) {
      // Check if file is already open
      const existingIndex = tabs.findIndex(tab => tab.filePath === filePath);
      if (existingIndex !== -1) {
        // Switch to existing tab
        await renderTab(existingIndex);
        updateTabUI();
      } else {
        // Get file modification time
        const statsResult = await window.fileWatch.getFileStats(filePath);
        const lastModified = statsResult.success ? statsResult.mtime : Date.now();
        
        // Open as new tab
        tabs.push({
          filePath,
          content: fileResult.content,
          title: filePath.split(/[\\/]/).pop() || 'Untitled',
          lastModified: lastModified
        });
        
        // Start watching the file and allow its directory via the protocol handler
        window.fileWatch.watchFile(filePath);
        await window.protocolDirs.allow(fileDir(filePath));

        await renderTab(tabs.length - 1);
        updateTabUI();
      }
    }
  } catch (error) {
    console.error('Error opening file from system:', error);
  }
});

window.menuEvents.onRestoreSession(async (_event: any, session: any) => {
  // Only restore session once and only if no tabs are currently open
  if (sessionRestored || tabs.length > 0) {
    return;
  }
  
    // Restore theme and font size from session, or use saved values, or detect system preference
    let themeToApply: keyof typeof themes;
    let fontFactorToApply: number;
  
    themeToApply = resolveInitialTheme(session.theme);
  
    if (session.fontSizeFactor !== undefined) {
      fontFactorToApply = session.fontSizeFactor;
    } else {
      fontFactorToApply = 1.0; // Default
    }
  
    // Apply theme
    initializeTheme(themeToApply);
  
    // Apply font size
    fontSizeFactor = fontFactorToApply;
    applyFontSizeFactor(fontSizeFactor);
  
  if (session.openFiles && session.openFiles.length > 0) {
    sessionRestored = true; // Mark as restored to prevent future restorations
    
    for (const filePath of session.openFiles) {
      try {
        const fileResult = await window.fileSystem.readFile(filePath);
        if (fileResult.success) {
          // Get file modification time
          const statsResult = await window.fileWatch.getFileStats(filePath);
          const lastModified = statsResult.success ? statsResult.mtime : Date.now();
          
          tabs.push({
            filePath,
            content: fileResult.content!,
            title: filePath.split(/[/\\]/).pop() || 'Untitled',
            lastModified: lastModified
          });
          
          // Start watching the file and allow its directory via the protocol handler
          window.fileWatch.watchFile(filePath);
          await window.protocolDirs.allow(fileDir(filePath));
        }
      } catch (err) {
        console.error('Failed to restore file:', filePath);
      }
    }
    
    if (tabs.length > 0) {
      renderTab(Math.min(session.activeIndex, tabs.length - 1));
    }
  }
});

// Theme will be initialized either from session restore or after page load

// Font size management with scaling factor
let fontSizeFactor = 1.0; // Default scale factor
const MIN_FACTOR = 0.5;   // Minimum 50% of base size
const MAX_FACTOR = 2.0;   // Maximum 200% of base size
const STEP = 0.05;        // 5% change per click

function applyFontSizeFactor(factor: number) {
  fontSizeFactor = factor;
  updateContentFontSize();
  // Save to localStorage
  localStorage.setItem('fontSizeFactor', factor.toString());
}

function updateContentFontSize() {
  const mdContent = document.getElementById('markdown-content');
  if (!mdContent) return;
  mdContent.style.fontSize = getScaledFontSize(currentThemeBaseFontSize, fontSizeFactor);
}

function getScaledFontSize(baseSize: string, factor: number): string {
  const match = baseSize.trim().match(/^([\d.]+)([a-z%]+)$/i);
  if (!match) {
    const fallback = 16 * factor;
    return `${fallback}px`;
  }
  const value = parseFloat(match[1]) || 16;
  const unit = match[2];
  return `${value * factor}${unit}`;
}

// Initialize font size with saved value
const savedFactor = localStorage.getItem('fontSizeFactor');
if (savedFactor !== null) {
  fontSizeFactor = parseFloat(savedFactor);
  applyFontSizeFactor(fontSizeFactor);
} else {
  applyFontSizeFactor(fontSizeFactor);
}

// Image scaling controls
let imageScaleFactor = 1.0;
const IMG_MIN = 0.3;
const IMG_MAX = 2.0;
const IMG_STEP = 0.1;

function applyImageScaleFactor(factor: number) {
  imageScaleFactor = Math.min(IMG_MAX, Math.max(IMG_MIN, Number.isFinite(factor) ? factor : 1));
  document.documentElement.style.setProperty('--image-scale', imageScaleFactor.toString());
  localStorage.setItem('imageScaleFactor', imageScaleFactor.toString());
}

// Initialize image scaling with saved value
const savedImg = localStorage.getItem('imageScaleFactor');
if (savedImg !== null) {
  imageScaleFactor = parseFloat(savedImg);
}
applyImageScaleFactor(imageScaleFactor);

// Print/PDF styles
const style = document.createElement('style');
style.textContent = `
  @media print {
    /*
     * Single authoritative @page rule.
     * Margins are set here so Chromium uses them when paginating content
     * (calculating where page breaks fall). printToPDF() margins are set to
     * zero to avoid double-counting. If CSS @page margin: 0 were used,
     * Chromium would paginate as if the full page height is available, then
     * printToPDF would add physical whitespace — causing content to overflow
     * into the margin area on pages 2+.
     */
    @page {
      size: A4;
      margin: 0.5in 0.75in;
    }

    /* Preserve background colours & images (themes, code blocks, etc.) */
    * {
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
      color-adjust: exact !important;
    }

    html, body {
      height: auto !important;
      overflow: visible !important;
      margin: 0 !important;
      padding: 0 !important;
      display: block !important;
      background: var(--theme-body, #ffffff) !important;
    }

    .main-container {
      height: auto !important;
      overflow: visible !important;
      display: block !important;
    }

    /* Hide chrome UI */
    .header, .tabs, .font-size-controls, .theme-selector,
    .empty-state, .toc-sidebar, .toc-sidebar.open {
      display: none !important;
      width: 0 !important;
      min-width: 0 !important;
      visibility: hidden !important;
    }

    .editor-pane, .splitter {
      display: none !important;
      width: 0 !important;
      min-width: 0 !important;
      flex: 0 0 0 !important;
    }

    .split-container {
      display: block !important;
      overflow: visible !important;
    }

    .viewer-pane {
      width: 100% !important;
      flex: 1 1 auto !important;
      overflow: visible !important;
    }

    /* Hide interactive resize/drag handles */
    .resize-handle, .drag-handle { display: none !important; }
    .resizable-image:hover, .resizable-mermaid:hover { outline: none !important; }

    #content {
      padding: 0 !important;
      margin: 0 !important;
      height: auto !important;
      overflow: visible !important;
      max-height: none !important;
      background: var(--theme-content, var(--theme-body, #ffffff)) !important;
    }

    #markdown-content {
      max-width: none !important;
      width: 100% !important;
      margin: 0 !important;
      padding: 20px !important;
      height: auto !important;
      overflow: visible !important;
      background: var(--theme-content, var(--theme-body, #ffffff)) !important;
    }

    /* ── Page-break rules ─────────────────────────────────────────────── */

    /* Never orphan a heading: keep at least the next element on the same page */
    h1, h2, h3, h4, h5, h6 {
      break-after: avoid;
      page-break-after: avoid;
      break-inside: avoid;
      page-break-inside: avoid;
    }

    /* Let paragraphs break naturally — forcing avoid causes large whitespace
       gaps when a paragraph is pushed to the next page. Use orphans/widows
       instead to avoid ugly 1-line splits. */
    p {
      orphans: 3;
      widows: 3;
    }

    li {
      orphans: 2;
      widows: 2;
    }

    /* Keep code blocks, blockquotes, and small tables together */
    pre, blockquote {
      break-inside: avoid;
      page-break-inside: avoid;
    }

    /* Tables: allow page breaks between rows, but not inside a row.
       thead repeats on every page so readers always have column headers. */
    table {
      break-inside: auto;
      page-break-inside: auto;
      width: 100% !important;
      max-width: 100% !important;
      border-collapse: collapse !important;
      table-layout: fixed !important;
      box-sizing: border-box !important;
    }

    thead {
      display: table-header-group; /* repeat header on every page */
    }

    tr {
      break-inside: avoid;
      page-break-inside: avoid;
    }

    td, th {
      border: 1px solid rgba(127, 127, 127, 0.45) !important;
      padding: 8px 10px !important;
      text-align: left !important;
      vertical-align: top !important;
      word-wrap: break-word !important;
      overflow-wrap: break-word !important;
      overflow: visible !important;
      box-sizing: border-box !important;
    }

    /* Images: scale to fit the printable width, never split across pages */
    img {
      max-width: 100% !important;
      height: auto !important;
      break-inside: avoid;
      page-break-inside: avoid;
    }

    /* Raw inline SVG (from markdown HTML): scale to printable bounds so
       oversized diagrams do not clip or truncate following content. */
    svg.raw-markdown-svg {
      display: block !important;
      max-width: 100% !important;
      max-height: 220mm !important;
      width: auto !important;
      height: auto !important;
      margin: 0 auto !important;
      overflow: visible !important;
      break-inside: avoid;
      page-break-inside: avoid;
    }

    /* MathJax: keep equations together */
    mjx-container {
      break-inside: avoid;
      page-break-inside: avoid;
      overflow: visible !important;
    }

    /* Mermaid / UML diagrams ─────────────────────────────────────────── */
    /* Cap height so a tall diagram cannot overflow a full A4 page.
       A4 printable height (minus printToPDF margins 0.5+0.5in) ≈ 247mm.
       Using 220mm leaves a little breathing room. */
    .mermaid-diagram,
    .uml-sequence-diagram {
      break-inside: avoid;
      page-break-inside: avoid;
      text-align: center;
      overflow: visible !important;
      max-height: 220mm;
    }

    .mermaid-diagram svg,
    .uml-sequence-diagram svg {
      max-width: 100% !important;
      max-height: 220mm !important;
      width: auto !important;
      height: auto !important;
      display: block !important;
      margin: 0 auto !important;
    }

    /* Code blocks: wrap long lines, never overflow the page width */
    pre {
      white-space: pre-wrap !important;
      word-wrap: break-word !important;
      overflow-wrap: break-word !important;
      max-width: 100% !important;
      overflow: visible !important;
      box-sizing: border-box !important;
    }

    code {
      white-space: pre-wrap !important;
      word-wrap: break-word !important;
      overflow-wrap: break-word !important;
    }
  }
`;
document.head.appendChild(style);

// Responsive on-screen styles: scale images and diagrams to container/window
const screenStyle = document.createElement('style');
screenStyle.textContent = `
  #markdown-content img {
    max-width: calc(var(--image-scale, 1) * 100%);
    max-height: 80vh; /* keep within viewport height */
    height: auto;
    width: auto;
    display: block;
    margin: 12px auto; /* center and add breathing room */
  }

  #markdown-content .mermaid-diagram svg,
  #markdown-content .uml-sequence-diagram svg {
    max-width: 100%;
    height: auto;
  }

  /* Keep raw inline SVGs responsive in the editor/preview pane too. */
  #markdown-content svg.raw-markdown-svg {
    display: block;
    max-width: 100%;
    height: auto;
    margin: 12px auto;
  }

  /* Ensure inline math doesn't stick to neighboring text */
  #markdown-content mjx-container[display="inline"] {
    margin: 0 0.2em !important;
  }

  /* Resizable image wrapper */
  .resizable-image {
    position: relative;
    display: block;
    margin: 12px auto;
    cursor: default;
  }
  .resizable-image img {
    display: block;
    width: 100%;
    height: auto;
  }
  .resizable-image:hover {
    outline: 1px dashed rgba(128,128,128,0.6);
  }
  .resize-handle {
    position: absolute;
    right: 0;
    bottom: 0;
    width: 14px;
    height: 14px;
    background: rgba(255,255,255,0.7);
    border: 1px solid rgba(0,0,0,0.25);
    border-radius: 2px;
    cursor: nwse-resize;
    z-index: 10;
  }
  
  .drag-handle {
    position: absolute;
    top: 4px;
    left: 50%;
    transform: translateX(-50%);
    padding: 4px 8px;
    background: rgba(100,149,237,0.9);
    border: 1px solid rgba(0,0,0,0.3);
    border-radius: 4px;
    cursor: move;
    font-size: 14px;
    font-weight: bold;
    line-height: 14px;
    color: white;
    user-select: none;
    opacity: 0.8;
    transition: opacity 0.2s, background 0.2s;
    z-index: 10;
    box-shadow: 0 2px 4px rgba(0,0,0,0.2);
  }
  
  .drag-handle:hover {
    opacity: 1;
    background: rgba(65,105,225,1);
  }
  
  .resizable-image:hover .drag-handle,
  .resizable-mermaid:hover .drag-handle {
    opacity: 0.9;
  }

  /* Resizable Mermaid diagram wrapper */
  .resizable-mermaid {
    position: relative;
    display: block;
    margin: 12px auto;
    cursor: default;
  }
  .resizable-mermaid .mermaid-diagram {
    width: 100%;
    height: auto;
  }
  .resizable-mermaid:hover {
    outline: 1px dashed rgba(128,128,128,0.6);
  }
`;
document.head.appendChild(screenStyle);

// Drag and drop support for Markdown files
document.addEventListener('DOMContentLoaded', () => {
  syncFileMenuState();
  initializeTheme();

  // Initialize TOC functionality
  initializeTOC();
  document.addEventListener('click', () => {
    const menu = document.getElementById('tab-context-menu') as HTMLDivElement | null;
    if (menu) menu.style.display = 'none';
  });
  
  // Setup tab scroll buttons
  const tabsContainer = document.getElementById('tabs')!;
  const scrollLeftBtn = document.getElementById('tab-scroll-left')!;
  const scrollRightBtn = document.getElementById('tab-scroll-right')!;
  
  scrollLeftBtn.addEventListener('click', () => {
    tabsContainer.scrollBy({ left: -200, behavior: 'smooth' });
  });
  
  scrollRightBtn.addEventListener('click', () => {
    tabsContainer.scrollBy({ left: 200, behavior: 'smooth' });
  });
  
  editToggleButton = document.getElementById('edit-toggle') as HTMLButtonElement | null;
  refreshButton = document.getElementById('refresh-toggle') as HTMLButtonElement | null;
  
  initializeEditor();
  
  editToggleButton?.addEventListener('click', () => {
    setEditMode(!isEditMode);
  });
  
  refreshButton?.addEventListener('click', () => {
    refreshActiveFile();
  });
  document.getElementById('empty-open-file')?.addEventListener('click', () => {
    openFile();
  });
  
  // Listen for external file changes
  window.fileWatch.onFileChanged((filePath) => {
    handleFileChanged(filePath);
  });

  // Drag-and-drop handlers for opening markdown files
  const dropTarget = document.body;
  if (dropTarget) {
    const handleDragOver = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };
    
    const handleDragEnter = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
    };

    dropTarget.addEventListener('dragenter', handleDragEnter);
    dropTarget.addEventListener('dragover', handleDragOver);

    const handleDrop = async (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!e.dataTransfer) {
        return;
      }
      
      const candidates: string[] = [];
      
      // Priority 1: Try File.path from Electron files
      const files = Array.from(e.dataTransfer.files);
      
      if (files.length > 0) {
        for (const file of files) {
          let resolvedPath = (file as any).path as string | undefined;
          
          // Fall back to Electron's webUtils helper when sandbox strips file.path
          if (!resolvedPath && window.webUtils?.getPathForFile) {
            try {
              resolvedPath = window.webUtils.getPathForFile(file);
            } catch (err) {
              // Fallback to other methods
            }
          }

          if (resolvedPath && !candidates.includes(resolvedPath)) {
            candidates.push(resolvedPath);
          }
        }
      }
      
      // Priority 2: Parse file:// URIs from text/uri-list
      const uriList = e.dataTransfer.getData('text/uri-list');
      if (uriList) {
        uriList.split(/\r?\n/).forEach(line => {
          const trimmed = line.trim();
          if (!trimmed) return;
          if (/^file:\/\//i.test(trimmed)) {
            try {
              const u = new URL(trimmed);
              let fp = decodeURIComponent(u.pathname);
              if (/^\/[A-Za-z]:/.test(fp)) fp = fp.slice(1);
              candidates.push(fp);
            } catch (err) {
              // Failed to parse URI
            }
          }
          else if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
            candidates.push(trimmed);
          }
        });
      }
      
      // Priority 3: Parse Windows paths from text/plain
      const plain = e.dataTransfer.getData('text/plain');
      if (plain) {
        plain.split(/\r?\n/).forEach(item => {
          const s = item.trim();
          if (!s) return;
          if (/^[A-Za-z]:[\\/]/.test(s)) {
            candidates.push(s);
          }
        });
      }
      
      // Resolve all valid dropped files and open them in order
      const validPaths: string[] = [];
      for (const path of candidates) {
        if (!path) continue;
        try {
          if (!await window.fileAccess.claimDroppedFile(path)) {
            continue;
          }
          const stats = await window.fileWatch.getFileStats(path);
          if (stats.success && !validPaths.includes(path)) {
            validPaths.push(path);
          }
        } catch (err) {
          // Continue to next candidate
        }
      }

      if (validPaths.length > 0) {
        for (let index = 0; index < validPaths.length; index++) {
          await openFilePath(validPaths[index], { activate: index === validPaths.length - 1 });
        }
        if (validPaths.length > 1) {
          showStatus(`Opened ${validPaths.length} files`, 'success');
        }
        return;
      }
      
      // If we have files but couldn't get their paths, offer file picker
      if (files.length > 0 && candidates.length === 0) {
        showStatus('Please select the files you dropped', 'success');
        const picked = await window.filePicker.pickFile();
        if (picked && picked.length > 0) {
          const uniquePicked = Array.from(new Set(picked.filter(Boolean)));
          for (let index = 0; index < uniquePicked.length; index++) {
            await openFilePath(uniquePicked[index], { activate: index === uniquePicked.length - 1 });
          }
          return;
        }
      }
      
      console.error('[DROP] No valid file path could be resolved from drop. Candidates tried:', candidates);
      showStatus('Could not open dropped file', 'error');
    };
    dropTarget.addEventListener('drop', handleDrop);
  }
});

// Refresh active file content
async function refreshActiveFile() {
  if (activeTabIndex < 0) {
    return;
  }

  const tab = tabs[activeTabIndex];
  if (!tab?.filePath) {
    return;
  }

  try {
    // Check if file was modified externally
    const statsResult = await window.fileWatch.getFileStats(tab.filePath);
    if (!statsResult.success) {
      console.error('[REFRESH] Cannot read file stats:', statsResult.error);
      showStatus('Refresh failed', 'error');
      return;
    }

    // If file has local changes, ask user
    if (tab.isDirty) {
      const choice = confirm(
        `The file "${tab.title}" has unsaved changes.\n\n` +
        'Click OK to discard your changes and reload the file.\n' +
        'Click Cancel to keep your changes.'
      );
      
      if (!choice) {
        return; // User wants to keep their changes
      }
    }

    // Reload file
    const fileResult = await window.fileSystem.readFile(tab.filePath);
    if (!fileResult.success) {
      console.error('[REFRESH] Error reading file:', fileResult.error);
      showStatus('Refresh failed', 'error');
      return;
    }

    // Update tab content
    tab.content = fileResult.content!;
    tab.isDirty = false;
    tab.lastModified = statsResult.mtime;

    // Re-render
    await renderTab(activeTabIndex);
    showStatus('Refreshed', 'success');
    focusEditorDeferred();
    enforceEditable();
    // Re-assert editable state and classes after full render
    refreshEditorFromTab();
  } catch (error) {
    console.error('[REFRESH] Error refreshing file:', error);
    showStatus('Refresh error', 'error');
  }
}

// Handle external file changes
async function handleFileChanged(changedFilePath: string) {
  // Find the tab for this file
  const tabIndex = tabs.findIndex(t => t.filePath === changedFilePath);
  if (tabIndex < 0) {
    return; // File not open
  }

  const tab = tabs[tabIndex];
  
  try {
    // Get current file stats — failure most likely means the file was deleted
    const statsResult = await window.fileWatch.getFileStats(changedFilePath);
    if (!statsResult.success) {
      if (tabIndex === activeTabIndex) {
        showStatus(`"${tab.title}" was deleted or moved`, 'error');
      }
      return;
    }

    // Check if file actually changed (compare mtime)
    if (tab.lastModified && statsResult.mtime === tab.lastModified) {
      return;
    }

    // If file has no local changes, auto-reload
    if (!tab.isDirty) {
      const fileResult = await window.fileSystem.readFile(changedFilePath);
      if (fileResult.success) {
        tab.content = fileResult.content!;
        tab.lastModified = statsResult.mtime;
        
        // Re-render if it's the active tab
        if (tabIndex === activeTabIndex) {
          await renderTab(tabIndex);
        }
        
        if (tabIndex === activeTabIndex) {
          showStatus('File reloaded', 'success');
        }
      }
    } else {
      // File has local changes - show conflict warning
      const isActive = (tabIndex === activeTabIndex);
      const choice = confirm(
        `The file "${tab.title}" was modified externally and you have unsaved changes.\n\n` +
        'Click OK to discard your changes and reload the file.\n' +
        'Click Cancel to keep your changes (you can save over the external changes).'
      );
      
      if (choice) {
        // User chose to reload
        const fileResult = await window.fileSystem.readFile(changedFilePath);
        if (fileResult.success) {
          tab.content = fileResult.content!;
          tab.isDirty = false;
          tab.lastModified = statsResult.mtime;
          
          if (isActive) {
            await renderTab(tabIndex);
          }
          
          updateTabUI();
          if (isActive) {
            showStatus('File reloaded', 'success');
          }
          if (isActive) {
            focusEditorDeferred();
            enforceEditable();
            // Re-assert editable state and classes after full render
            refreshEditorFromTab();
          }
        }
      } else {
        // User chose to keep local changes
        if (isActive) {
          showStatus('Kept local changes', 'success');
        }
      }
    }
  } catch (error) {
    console.error('[FILE-WATCH] Error handling file change:', error);
  }
}
