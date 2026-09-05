import { useEffect, useState } from 'react'
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter'

const CODE_RE = /```(\w+)?\s*\n([\s\S]*?)```/g
const FILE_LINK_RE = /\[([^\]]+)\]\((\/api\/files\/[^)]+)\)/g

/* ── Noir theme — matches the app's black/gray palette ────────────── */

const appNoir = {
  'code[class*="language-"]': {
    color: '#eaeaea',
    background: 'none',
    fontFamily: '"Iosevka", "Iosevka Fixed", "JetBrains Mono", "Fira Code", monospace',
    fontSize: '13px',
    lineHeight: '1.6',
    textAlign: 'left',
    whiteSpace: 'pre',
    wordSpacing: 'normal',
    wordBreak: 'normal',
    wordWrap: 'normal',
    tabSize: 4,
  },
  'pre[class*="language-"]': {
    color: '#eaeaea',
    background: '#0a0a0a',
    fontFamily: '"Iosevka", "Iosevka Fixed", "JetBrains Mono", "Fira Code", monospace',
    fontSize: '13px',
    lineHeight: '1.6',
    textAlign: 'left',
    whiteSpace: 'pre',
    wordSpacing: 'normal',
    wordBreak: 'normal',
    wordWrap: 'normal',
    tabSize: 4,
    padding: '14px',
    margin: 0,
    overflow: 'auto',
    borderRadius: '0',
  },
  comment: { color: '#6b7280', fontStyle: 'italic' },
  prolog: { color: '#6b7280' },
  doctype: { color: '#6b7280' },
  cdata: { color: '#6b7280' },
  punctuation: { color: '#9ca3af' },
  property: { color: '#7aa2f7' },
  tag: { color: '#e6c07b' },
  boolean: { color: '#d58b6e' },
  number: { color: '#d58b6e' },
  constant: { color: '#d58b6e' },
  symbol: { color: '#d58b6e' },
  deleted: { color: '#d58b6e' },
  selector: { color: '#9ecb98' },
  'attr-name': { color: '#e6c07b' },
  string: { color: '#9ecb98' },
  char: { color: '#9ecb98' },
  builtin: { color: '#56b6c2' },
  inserted: { color: '#9ecb98' },
  operator: { color: '#a8b0bf' },
  entity: { color: '#a8b0bf', cursor: 'help' },
  url: { color: '#a8b0bf' },
  variable: { color: '#a8b0bf' },
  atrule: { color: '#e6c07b' },
  'attr-value': { color: '#9ecb98' },
  keyword: { color: '#e6c07b' },
  function: { color: '#7aa2f7' },
  'class-name': { color: '#e6c07b' },
  regex: { color: '#7aa2f7' },
  important: { color: '#d58b6e', fontWeight: 'bold' },
}

const LANG_MAP = {
  html: 'html', htm: 'html', svg: 'svg', css: 'css',
  csv: 'text', tsv: 'text',
  python: 'python', py: 'python',
  javascript: 'javascript', js: 'javascript',
  typescript: 'typescript', ts: 'typescript',
  json: 'json', xml: 'xml',
  markdown: 'markdown', md: 'markdown',
  bash: 'bash', sh: 'bash',
  sql: 'sql',
}

export function extractArtifacts(text) {
  if (!text) return []
  const arts = []
  let m
  let idx = 0
  while ((m = CODE_RE.exec(text))) {
    const lang = (m[1] || '').toLowerCase()
    const code = m[2].trim()
    if (!code) continue
    let type = 'code'
    let label = lang || 'code'
    if (['html', 'htm'].includes(lang)) { type = 'html'; label = 'HTML' }
    else if (lang === 'svg') { type = 'svg'; label = 'SVG' }
    else if (['css'].includes(lang)) { type = 'css'; label = 'CSS' }
    else if (['csv', 'tsv'].includes(lang)) { type = lang; label = lang.toUpperCase() }
    else if (['python', 'py'].includes(lang)) { type = 'python'; label = 'Python' }
    else if (['javascript'].includes(lang)) { type = 'javascript'; label = 'JS' }
    else if (['typescript'].includes(lang)) { type = 'typescript'; label = 'TS' }
    else if (lang === 'json') { type = 'json'; label = 'JSON' }
    else if (lang === 'xml') { type = 'xml'; label = 'XML' }
    else if (lang === 'markdown' || lang === 'md') { type = 'markdown'; label = 'MD' }
    arts.push({ id: idx++, type, code, label, lang })
  }
  while ((m = FILE_LINK_RE.exec(text))) {
    arts.push({ id: idx++, type: 'file', name: m[1], url: m[2], label: m[1] })
  }
  return arts
}

function CsvTable({ code }) {
  const lines = code.split('\n').filter(l => l.trim())
  if (!lines.length) return <pre>{code}</pre>
  const sep = code.includes('\t') ? '\t' : ','
  const rows = lines.map(l => l.split(sep).map(c => c.trim()))
  const header = rows[0]
  const body = rows.slice(1)
  return (
    <div className="csv-wrap">
      <table className="csv-table">
        <thead>
          <tr>{header.map((h, i) => <th key={i}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {body.map((row, i) => (
            <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function RenderView({ artifact }) {
  if (artifact.type === 'html') {
    return (
      <iframe
        srcDoc={`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0">${artifact.code}</body></html>`}
        className="canvas-iframe"
        sandbox="allow-scripts"
        title="HTML Preview"
      />
    )
  }
  if (artifact.type === 'svg') {
    const svg = artifact.code.trim().startsWith('<svg')
      ? artifact.code
      : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400"><rect width="100%" height="100%" fill="#0a0a0a"/><text x="50%" y="50%" font-size="18" text-anchor="middle" fill="#6b7280">Invalid SVG</text></svg>`
    return (
      <div className="canvas-svg-wrap">
        <div dangerouslySetInnerHTML={{ __html: svg }} />
      </div>
    )
  }
  if (artifact.type === 'csv' || artifact.type === 'tsv') {
    return <CsvTable code={artifact.code} />
  }
  if (artifact.type === 'file') {
    const ext = (artifact.name || '').split('.').pop()?.toLowerCase()
    const isPdf = ext === 'pdf'
    const office = ['pptx', 'docx', 'xlsx', 'odp', 'ods', 'odt'].includes(ext)
    return (
      <div className="canvas-file">
        {isPdf || office ? (
          <iframe
            src={isPdf ? artifact.url : `${artifact.url}/preview`}
            className="canvas-iframe"
            title={artifact.name}
          />
        ) : (
          <>
            <div className="canvas-file-info">
              <span className="canvas-file-ext">.{ext}</span>
              <span className="canvas-file-name">{artifact.name}</span>
            </div>
            <a className="canvas-file-dl" href={artifact.url} download={artifact.name}>
              Download {artifact.name}
            </a>
          </>
        )}
      </div>
    )
  }
  return null
}

function CodeView({ artifact }) {
  const prismLang = LANG_MAP[artifact.lang] || artifact.lang || 'text'
  return (
    <div className="canvas-code-wrap">
      <SyntaxHighlighter
        language={prismLang}
        style={appNoir}
        showLineNumbers
        lineNumberStyle={{ color: '#6b7280', fontSize: '12px', minWidth: '2.5em', paddingRight: '12px' }}
        customStyle={{ margin: 0, borderRadius: 0, background: '#0a0a0a' }}
      >
        {artifact.code}
      </SyntaxHighlighter>
    </div>
  )
}

function ArtifactView({ artifact, mode }) {
  if (!artifact) return <div className="canvas-empty">Select an artifact to preview.</div>
  if (mode === 'code' || (mode === 'auto' && !['html', 'svg', 'csv', 'tsv', 'file'].includes(artifact.type))) {
    return <CodeView artifact={artifact} />
  }
  return <RenderView artifact={artifact} />
}

export default function PreviewPanel({ artifacts }) {
  const [activeIdx, setActiveIdx] = useState(0)
  const [mode, setMode] = useState('auto')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (artifacts.length) setActiveIdx(artifacts.length - 1)
  }, [artifacts.length])

  const copyCode = async () => {
    const active = artifacts[activeIdx]
    if (!active?.code) return
    try {
      await navigator.clipboard.writeText(active.code)
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch {}
  }

  if (!artifacts.length) {
    return (
      <div className="canvas-empty">
        <div className="canvas-empty-icon">◇</div>
        <p>Nothing to preview yet.</p>
        <p className="muted">Artifacts appear here as the model generates HTML, SVG, CSV, or files.</p>
      </div>
    )
  }

  const active = artifacts[activeIdx]
  const hasRender = ['html', 'svg', 'csv', 'tsv', 'file'].includes(active?.type)

  return (
    <div className="canvas-panel">
      <div className="canvas-top">
        <div className="canvas-tabs">
          {artifacts.map((a, i) => (
            <button
              key={a.id}
              className={`canvas-tab ${i === activeIdx ? 'active' : ''}`}
              onClick={() => setActiveIdx(i)}
              title={a.label}
            >
              {a.label}
            </button>
          ))}
        </div>
        {hasRender && (
          <div className="canvas-mode">
            <button
              className={`canvas-mode-btn ${mode === 'auto' ? 'active' : ''}`}
              onClick={() => setMode('auto')}
              title="Auto: render when possible, else code"
            >
              Auto
            </button>
            <button
              className={`canvas-mode-btn ${mode === 'render' ? 'active' : ''}`}
              onClick={() => setMode('render')}
              title="Force render"
            >
              Render
            </button>
            <button
              className={`canvas-mode-btn ${mode === 'code' ? 'active' : ''}`}
              onClick={() => setMode('code')}
              title="Show code"
            >
              Code
            </button>
          </div>
        )}
        <button className="canvas-copy-btn" onClick={copyCode} title="Copy code">
          {copied ? '✓' : '⧉'}
        </button>
      </div>
      <div className="canvas-view">
        <ArtifactView artifact={active} mode={mode} />
      </div>
    </div>
  )
}
