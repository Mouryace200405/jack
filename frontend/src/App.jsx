import { memo, useCallback, useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import * as api from './api.js'
import Marketplace from './Marketplace.jsx'
import PreviewPanel, { extractArtifacts } from './PreviewPanel.jsx'

function Bars({ bars = 3, className = '' }) {
  return (
    <span role="status" className={`bars ${className}`}>
      {Array.from({ length: bars }, (_, i) => (
        <span
          key={i}
          aria-hidden="true"
          className="bars-bar"
          style={{
            width: `${100 / bars}%`,
            animationDelay: `calc(var(--bars-delay, 0.2s) * ${i})`,
          }}
        />
      ))}
      <span className="sr-only">Loading</span>
    </span>
  )
}

const mdComponents = {
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  ),
  table: ({ children }) => (
    <div className="table-wrap">
      <table>{children}</table>
    </div>
  ),
}

function Markdown({ children }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>
        {children}
      </ReactMarkdown>
    </div>
  )
}

function fmtTime(ms) {
  if (!ms) return null
  const s = ms / 1000
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`
}

function fmtTokens(n) {
  if (!n) return null
  return n.toLocaleString()
}

/* ── Split raw text into text / code-block / file-link segments ──── */

const CODE_FENCE = /```(\w+)?\s*\n([\s\S]*?)```/g
const FILE_LINK_RE = /\[([^\]]+)\]\((\/api\/files\/[^)]+)\)/g

function splitIntoSegments(raw) {
  if (!raw) return [{ type: 'text', value: '' }]
  const matches = []
  let m

  CODE_FENCE.lastIndex = 0
  while ((m = CODE_FENCE.exec(raw))) {
    matches.push({
      type: 'code',
      start: m.index,
      end: CODE_FENCE.lastIndex,
      lang: (m[1] || '').toLowerCase(),
      code: m[2].trim(),
    })
  }
  FILE_LINK_RE.lastIndex = 0
  while ((m = FILE_LINK_RE.exec(raw))) {
    matches.push({
      type: 'file',
      start: m.index,
      end: FILE_LINK_RE.lastIndex,
      name: m[1],
      url: m[2],
    })
  }
  matches.sort((a, b) => a.start - b.start)

  const segments = []
  let lastEnd = 0
  for (const mt of matches) {
    if (mt.start > lastEnd) {
      const t = raw.slice(lastEnd, mt.start).trim()
      if (t) segments.push({ type: 'text', value: t })
    }
    if (mt.type === 'code') {
      let kind = 'code'
      const l = mt.lang
      if (['html', 'htm'].includes(l)) kind = 'html'
      else if (l === 'svg') kind = 'svg'
      else if (['css'].includes(l)) kind = 'css'
      else if (['csv', 'tsv'].includes(l)) kind = l
      else if (['python', 'py'].includes(l)) kind = 'python'
      else if (['javascript', 'js'].includes(l)) kind = 'javascript'
      else if (['typescript', 'ts'].includes(l)) kind = 'typescript'
      else if (l === 'json') kind = 'json'
      else if (l === 'xml') kind = 'xml'
      else if (l === 'markdown' || l === 'md') kind = 'markdown'
      segments.push({ type: 'code', kind, lang: l, code: mt.code })
    }
    if (mt.type === 'file') {
      segments.push({ type: 'file', name: mt.name, url: mt.url })
    }
    lastEnd = mt.end
  }
  const rest = raw.slice(lastEnd).trim()
  if (rest) segments.push({ type: 'text', value: rest })
  if (!segments.length) segments.push({ type: 'text', value: raw })
  return segments
}

/* ── Chat artifact card (collapsed rectangular bar in the message) ─ */

const KIND_LABEL = {
  html: 'HTML', svg: 'SVG', css: 'CSS', csv: 'CSV', tsv: 'TSV',
  python: 'Python', javascript: 'JS', typescript: 'TS',
  json: 'JSON', xml: 'XML', markdown: 'MD',
}

function ChatCodeCard({ segment, onFocusCanvas }) {
  const langLabel = KIND_LABEL[segment.kind] || segment.lang || 'code'
  const preview = segment.code.slice(0, 80).replace(/\n/g, ' ')

  return (
    <div className="chat-card" onClick={onFocusCanvas} title="Click to view in Canvas">
      <div className="chat-card-bar">
        <span className="chat-card-lang">{langLabel}</span>
        <span className="chat-card-preview">{preview}{segment.code.length > 80 ? '…' : ''}</span>
        <span className="chat-card-canvas-hint">Canvas →</span>
      </div>
    </div>
  )
}

function ChatFileCard({ segment }) {
  const ext = (segment.name || '').split('.').pop()?.toLowerCase()
  return (
    <div className="chat-card chat-card-file">
      <div className="chat-card-bar">
        <span className="chat-card-lang">{ext}</span>
        <span className="chat-card-label">{segment.name}</span>
        <a className="chat-card-action" href={segment.url} download={segment.name} onClick={(e) => e.stopPropagation()}>
          ↓ Download
        </a>
      </div>
    </div>
  )
}

/* ── Generate-file button (runs script server-side) ──────────────── */

const Message = memo(function Message({ message, streaming, onFocusCanvas, onReusePrompt }) {
  const isUser = message.role === 'user'
  const trace = message.trace
  const offered = trace?.tools_offered || []
  const calls = trace?.tool_calls || []
  const results = trace?.tool_results || {}
  const [copied, setCopied] = useState(false)

  const copy = async (text) => {
    try {
      await navigator.clipboard.writeText(text || '')
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch {
      /* ignore */
    }
  }

  const metaBits = []
  const t = fmtTime(message.elapsed_ms)
  if (t) metaBits.push(t)
  if (message.completion_tokens) {
    metaBits.push(`${fmtTokens(message.completion_tokens)} out`)
  }
  if (message.prompt_tokens) {
    metaBits.push(`context ${fmtTokens(message.prompt_tokens)}`)
  }

  return (
    <div className={`msg ${isUser ? 'user' : 'assistant'}`}>
      <div className="bubble">
        {!isUser && message.used_skills?.length > 0 && (
          <div className="used-skills">
            {message.used_skills.map((s) => (
              <span key={s} className="skill-badge">
                {s}
              </span>
            ))}
          </div>
        )}
        {!isUser && message.thinking && (
          <details className="thinking-block" open>
            <summary>Thinking</summary>
            {message.thinking}
          </details>
        )}
        {isUser ? (
          <div className="user-text">{message.content}</div>
        ) : message.content ? (
          (() => {
            const segs = splitIntoSegments(message.content)
            return (
              <div className="msg-body">
                {segs.map((seg, i) => {
                  if (seg.type === 'text') {
                    return <Markdown key={i}>{seg.value}</Markdown>
                  }
                  if (seg.type === 'file') {
                    return <ChatFileCard key={i} segment={seg} />
                  }
                  return <ChatCodeCard key={i} segment={seg} onFocusCanvas={onFocusCanvas} />
                })}
              </div>
            )
          })()
        ) : streaming ? (
          <span className="stream-dots">
            <Bars />
          </span>
        ) : (
          <span className="thinking">…</span>
        )}

        {trace && (
          <details className="trace-block">
            <summary>
              Proof: what the model actually did
              {calls.length > 0
                ? ` — called: ${calls.join(', ')}`
                : ' — no skill called'}
            </summary>
            <div className="trace-body">
              <div className="trace-row">
                <b>Tools offered to the model:</b>{' '}
                {offered.length ? offered.join(', ') : 'none'}
              </div>
              <div className="trace-row">
                <b>Tool call the model emitted:</b>{' '}
                {calls.length ? calls.join(', ') : 'none'}
              </div>
              {Object.entries(results).map(([name, content]) => (
                <div key={name} className="trace-row">
                  <b>Instructions injected after "{name}" was called:</b>
                  <pre>{content}</pre>
                </div>
              ))}
              <div className="trace-row">
                <b>System prompt (excerpt):</b>
                <pre>{trace.system_prompt?.slice(0, 1800)}</pre>
              </div>
            </div>
          </details>
        )}

        <div className="msg-foot">
          {isUser ? (
            <>
              <span className="msg-meta" />
              <div className="msg-actions">
                <button className="copy-btn" onClick={() => copy(message.content)} title="Copy prompt">
                  {copied ? '✓' : '⧉'}
                </button>
                <button className="copy-btn" onClick={() => onReusePrompt?.(message.content)} title="Edit and resend">
                  ↺
                </button>
              </div>
            </>
          ) : (
            <>
              <span className="msg-meta">
                {metaBits.length ? metaBits.join(' · ') : ''}
              </span>
              <div className="msg-actions">
                <button className="copy-btn" onClick={() => copy(message.content)} title="Copy response">
                  {copied ? '✓' : '⧉'}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
})

export default function App() {
  const [models, setModels] = useState([])
  const [ollamaUp, setOllamaUp] = useState(false)
  const [model, setModel] = useState('')
  const [toolCapable, setToolCapable] = useState(null)
  const [skills, setSkills] = useState([])
  const [enabledSkills, setEnabledSkills] = useState(new Set())
  const [systemPrompt, setSystemPrompt] = useState('')
  const [conversations, setConversations] = useState([])
  const [convId, setConvId] = useState(null)
  const [messages, setMessages] = useState([])
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [activeSkill, setActiveSkill] = useState(null)
  const [error, setError] = useState('')
  const [notices, setNotices] = useState([])
  const [showMarketplace, setShowMarketplace] = useState(false)
  const [rightTab, setRightTab] = useState('skills')
  const [rightCollapsed, setRightCollapsed] = useState(false)
  const [rightWidth, setRightWidth] = useState(300)
  const [leftCollapsed, setLeftCollapsed] = useState(false)
  const rightResizeRef = useRef(null)
  const manuallyCollapsedRef = useRef(false)

  const artifacts = messages
    .filter((m) => m.role === 'assistant' && m.content)
    .flatMap((m) => extractArtifacts(m.content))

  // Detect code fences open during streaming (```` ``` ```` without closing yet)
  const lastAssistantMsg = [...messages].reverse().find((m) => m.role === 'assistant')
  const streamingHasCodeFence = lastAssistantMsg?.content
    ? /```(\w+)?\s*\n(?!.*```)/s.test(lastAssistantMsg.content)
    : false

  // Auto-open the canvas tab when renderable artifacts first appear.
  const prevArtifactCount = useRef(0)
  useEffect(() => {
    const hasArtifacts = artifacts.length > 0 || streamingHasCodeFence
    if (hasArtifacts && prevArtifactCount.current === 0 && !manuallyCollapsedRef.current) {
      setRightCollapsed(false)
      setRightTab('canvas')
      setRightWidth((w) => Math.max(w, 460))
    }
    prevArtifactCount.current = artifacts.length
  }, [artifacts.length, streamingHasCodeFence])

  const startRightResize = (e) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = rightWidth
    const onMove = (ev) => {
      const delta = startX - ev.clientX
      setRightWidth(Math.min(760, Math.max(280, startW + delta)))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  }

  const abortRef = useRef(null)
  const bottomRef = useRef(null)
  const inputRef = useRef(null)
  const lastDoneRef = useRef(null)

  const autosizeInput = (el) => {
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  }

  useEffect(() => {
    try {
      localStorage.setItem('osc.enabled', JSON.stringify([...enabledSkills]))
    } catch {
      /* ignore */
    }
  }, [enabledSkills])

  useEffect(() => {
    if (!model) return
    let cancelled = false
    api
      .getModelToolCapability(model)
      .then((r) => !cancelled && setToolCapable(!!r.supports_tools))
      .catch(() => !cancelled && setToolCapable(null))
    return () => {
      cancelled = true
    }
  }, [model])

  const refresh = useCallback(async () => {
    try {
      const [m, s, c] = await Promise.all([
        api.getModels(),
        api.getSkills(),
        api.getConversations(),
      ])
      setModels(m)
      setSkills(s)
      setConversations(c)
      const saved = JSON.parse(localStorage.getItem('osc.enabled') || 'null')
      const names = new Set(s.map((skill) => skill.name))
      const enabled =
        Array.isArray(saved) && saved.length
          ? new Set([...names, ...saved].filter((n) => names.has(n)))
          : new Set(names)
      setEnabledSkills(enabled)
      const savedModel =
        JSON.parse(localStorage.getItem('osc.model') || 'null') || null
      setModel((prev) => {
        const next = prev || (savedModel && m.includes(savedModel) ? savedModel : null) || m[0] || ''
        localStorage.setItem('osc.model', JSON.stringify(next))
        return next
      })
      setOllamaUp(true)
      setError('')
    } catch (e) {
      setOllamaUp(false)
      setError(`Backend or Ollama unreachable: ${e.message}`)
    }
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  const openConversation = useCallback(async (id) => {
    setConvId(id)
    setError('')
    setMessages(await api.getMessages(id))
  }, [])

  const newConversation = () => {
    setConvId(null)
    setMessages([])
    setError('')
    manuallyCollapsedRef.current = false
    prevArtifactCount.current = 0
  }

  const removeConversation = async (id) => {
    await api.deleteConversation(id)
    setConversations((cs) => cs.filter((c) => c.id !== id))
    if (convId === id) newConversation()
  }

  const toggleSkill = (name) => {
    setEnabledSkills((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  const send = async () => {
    const text = input.trim()
    if (!text || streaming) return
    setInput('')
    autosizeInput(inputRef.current)
    setError('')
    setNotices([])
    const userMsg = { id: `u-${Date.now()}`, role: 'user', content: text }
    const assistantMsg = {
      id: `a-${Date.now()}`,
      role: 'assistant',
      content: '',
      thinking: '',
      pending: true,
    }
    setMessages((prev) => [...prev, userMsg, assistantMsg])
    setStreaming(true)

    const controller = new AbortController()
    abortRef.current = controller

    try {
      await api.streamChat(
        {
          conversation_id: convId,
          model,
          message: text,
          skills: [...enabledSkills],
          system: systemPrompt,
        },
        {
          signal: controller.signal,
          onToken: (token) =>
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantMsg.id
                  ? { ...m, content: m.content + token }
                  : m
              )
            ),
          onThinking: (thought) =>
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantMsg.id
                  ? { ...m, thinking: m.thinking + thought }
                  : m
              )
            ),
          onSkillUsed: (name) => {
            setActiveSkill(name)
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantMsg.id
                  ? { ...m, content: '', thinking: '' }
                  : m
              )
            )
          },
          onDone: async (newId, skills) => {
            setConvId(newId)
            setActiveSkill(null)
            try {
              const msgs = await api.getMessages(newId)
              setMessages(msgs)
              lastDoneRef.current = msgs
            } catch {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsg.id ? { ...m, used_skills: skills } : m
                )
              )
            }
            api.getConversations().then(setConversations)
          },
          onError: (msg) => setError(msg),
          onNotice: (msg) => setNotices((prev) => [...prev, msg]),
        },
      )
    } catch (e) {
      if (e.name !== 'AbortError') setError(e.message)
    } finally {
      setStreaming(false)
      setActiveSkill(null)
      abortRef.current = null
      const done = lastDoneRef.current
      lastDoneRef.current = null
      if (done) autoRenderFiles(done)
    }
  }

  const stop = () => abortRef.current?.abort()

  const handleSkillsChanged = useCallback(() => {
    api.getSkills().then((s) => {
      setSkills(s)
      setEnabledSkills(new Set(s.map((skill) => skill.name)))
    })
  }, [])

  const handleDeleteSkill = useCallback(
    async (name) => {
      if (!window.confirm(`Delete the skill "${name}"? This removes its folder.`)) return
      try {
        await api.deleteSkill(name)
        setSkills((prev) => prev.filter((s) => s.name !== name))
        setEnabledSkills((prev) => {
          const next = new Set(prev)
          next.delete(name)
          return next
        })
        if (activeSkill === name) setActiveSkill(null)
      } catch (e) {
        setError(`Failed to delete skill: ${e.message}`)
      }
    },
    [activeSkill],
  )

  const handleFocusCanvas = useCallback(() => {
    // Always OPEN the canvas panel. Never toggle it shut: the collapse
    // button is the only way to close, so clicking "Canvas →" on a code
    // card is predictable even right after a chat ends.
    manuallyCollapsedRef.current = false
    setRightCollapsed(false)
    setRightTab('canvas')
    setRightWidth((w) => Math.max(w, 460))
  }, [])

  const handleReusePrompt = useCallback((text) => {
    setInput(text)
    inputRef.current?.focus()
  }, [])

  // Keep only headings the model framed as real slide titles, e.g.
  // "## Slide 1: Gold — The Safe Haven". Skill-instruction noise the model
  // may have echoed ("## ALGORITHMIC PHILOSOPHY CREATION", "## STEP 0: ...",
  // "## THE CREATIVE PROCESS") is rejected.
  const realSectionHeadings = (headings) =>
    headings.map((h) => {
      const m = h.match(/^\s*(?:slide\s*\d+\s*[:.\-–—]?\s*)(.+)$/i)
      if (m) return m[1].trim()
      return null
    }).filter((t) => {
      if (!t || !t.length || t.length > 48) return false
      if (/^(step\s*\d|critical|important|warning|note|todo|read|template|required|resources?|dependencies|output format|creative process|creative|technical requirements|craftsmanship)\b/i.test(t)) return false
      return /^[A-Za-z0-9]/.test(t)
    })

  // Derive the doc's topic + requested page/slide count from the user's
  // original message, so a fallback document reflects what they asked for.
  const deriveDocSpec = (userPrompt, headings, title) => {
    const real = realSectionHeadings(headings)
    const count = (() => {
      const m = String(userPrompt || '').match(/(\d+)\s*(?:-|\s)?slides?/i)
      if (m) return Math.min(Math.max(parseInt(m[1], 10), 1), 25)
      if (real.length > 1) return real.length
      if (headings.length) return Math.min(headings.length + 1, 25)
      return 2
    })()
    // Word-list filter: drop conversational filler, command verbs, doc-format
    // placeholders and boring stop words so "ok now make me a ppt about
    // oceans in 2 slides" collapses to just the subject ("oceans").
    const STOP = new Set([
      'ok','okay','alright','now','so','well','hey','yo','yeah','yes','no','please',
      'thanks','thank','your','youre','right','great','good','sure','me','us','a','an',
      'the','and','then','just','some','this','that','these','those','like','want',
      'wanted','need','needed','would','could','should','can','do','does','did','get',
      'give','gives','shows','show','going','go','please','kindly','try','let','lets',
      'make','makes','making','made','create','creates','creating','created','build',
      'builds','building','generates','generating','generated','generate','design',
      'designs','write','writing','writes','produce','producing','produces','produced',
      'prepare','preparing','prepares','compose','draft','craft','ppt','pptx',
      'powerpoint','presentation','presentations','slide','slides','slide','deck',
      'decks','slidedeck','docx','doc','documents','document','word','workbook',
      'xlsx','excel','spreadsheet','report','pdf','file','files','about','regarding',
      'covering','on','for','entitled','called','named','titled','with','in','at','of',
      'one','two','three','four','five','six','seven','eight','nine','ten','details',
      'content','page','slideshow','us','i','my','me','more','other','new','nice','cool',
    ])
    let topic = String(userPrompt || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w && w.length > 1 && !/^\d+$/.test(w) && !STOP.has(w))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (topic.length > 40) topic = topic.slice(0, 40).trim()
    if (!topic && title && title !== 'document') topic = title
    if (!topic) topic = 'Untitled'
    topic = topic.charAt(0).toUpperCase() + topic.slice(1)
    return { count, topic }
  }

  // Build a runnable fallback script when the model described a document but
  // never wrote usable code. Produces a visually designed doc reflecting the
  // user's request (topic + page/slide count). Uses model outline headings
  // only when it actually framed them as "Slide N:" titles.
  const buildFallbackScript = (ext, headings, title, userPrompt) => {
    const py = (s) => JSON.stringify(String(s))
    const real = realSectionHeadings(headings)
    const spec = deriveDocSpec(userPrompt, headings, title)
    const { count, topic } = spec
    if (ext === '.pptx') {
      // Themes: pick by topic keyword so oceans/space/business get apt colors.
      const themes = [
        { n: 'Ocean', primary: '0B3D91', accent: '4FC3F7', bg: 'EAF2FB', text: '14284A' },
        { n: 'Forest', primary: '1B5E20', accent: '81C784', bg: 'EAF4EA', text: '14351C' },
        { n: 'Sunset', primary: 'AD1457', accent: 'FFB74D', bg: 'FDF0F4', text: '4A1030' },
        { n: 'Royal', primary: '4527A0', accent: 'B388FF', bg: 'F1ECFB', text: '2B1B54' },
        { n: 'Ember', primary: 'BF360C', accent: 'FF8A65', bg: 'FBEFEA', text: '4A1504' },
        { n: 'Slate', primary: '263238', accent: '90A4AE', bg: 'ECEFF1', text: '1E272B' },
      ]
      const keywin = topic.toLowerCase() + ' ' + String(userPrompt || '').toLowerCase()
      let theme = themes[Math.abs(topic.length + (topic.charCodeAt(0) || 0)) % themes.length]
      if (/(ocean|sea|water|marine|wave|reef|fish|tide)/.test(keywin)) theme = themes[0]
      else if (/(space|star|galaxy|rocket|astro|universe|cosmos)/.test(keywin)) theme = themes[3]
      else if (/(business|finance|market|sales|startup|company|invest|money|profit)/.test(keywin)) theme = themes[4]
      else if (/(nature|forest|green|plant|garden|eco|environment|climate|energy|sustain)/.test(keywin)) theme = themes[1]
      const C = (hex) => `RGBColor(0x${hex.slice(0, 2)},0x${hex.slice(2, 4)},0x${hex.slice(4, 6)})`
      const P = `RGBColor(0x${theme.primary.slice(0, 2)},0x${theme.primary.slice(2, 4)},0x${theme.primary.slice(4, 6)})`
      const A = `RGBColor(0x${theme.accent.slice(0, 2)},0x${theme.accent.slice(2, 4)},0x${theme.accent.slice(4, 6)})`
      const B = `RGBColor(0x${theme.bg.slice(0, 2)},0x${theme.bg.slice(2, 4)},0x${theme.bg.slice(4, 6)})`
      const T = `RGBColor(0x${theme.text.slice(0, 2)},0x${theme.text.slice(2, 4)},0x${theme.text.slice(4, 6)})`
      const WHITE = 'RGBColor(0xFF,0xFF,0xFF)'
      const GREY = 'RGBColor(0x9A,0xA9,0xB3)'

      const aspects = ['Overview', 'Key Facts', 'Why It Matters', 'Highlights', 'Takeaways']
      const slides = []
      for (let i = 0; i < count; i++) {
        const slideTitle =
          i === 0 && real.length > 1 ? real[0]
          : i === 0 ? topic
          : real.length > 1 ? real[Math.min(i - 1, real.length - 1)]
          : `${topic}: ${aspects[(i - 1) % aspects.length]}`
        const bullets =
          i === 0 ? []
          : real.length > 1
            ? [
                { t: `Intro to ${slideTitle}`, l: 0 },
                { t: `What makes ${slideTitle} important`, l: 1 },
                { t: `Key details and supporting examples`, l: 0 },
                { t: `Why audiences should care`, l: 1 },
                { t: `Summary sentence for ${slideTitle}`, l: 0 },
              ]
            : [
                { t: `${topic} at a glance`, l: 0 },
                { t: `Main themes covered in this section`, l: 1 },
                { t: `Key statistics and notable trends`, l: 0 },
                { t: `Concrete examples and context`, l: 1 },
                { t: `Why this matters to you`, l: 0 },
              ]
        slides.push({ title: slideTitle, bullets })
      }

      const L = [
        'from pptx import Presentation',
        'from pptx.util import Inches, Pt',
        'from pptx.dml.color import RGBColor',
        'from pptx.enum.shapes import MSO_SHAPE',
        'from pptx.enum.text import PP_ALIGN',
        '',
        'prs = Presentation()',
        `PRIMARY = ${P}`,
        `ACCENT = ${A}`,
        `BG = ${B}`,
        `TEXT = ${T}`,
        `WHITE = ${WHITE}`,
        `GREY = ${GREY}`,
        '',
        'def rect(s, l, t, w, h, color):',
        '    shp = s.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(l), Inches(t), Inches(w), Inches(h))',
        '    shp.fill.solid(); shp.fill.fore_color.rgb = color; shp.line.fill.background()',
        '    shp.shadow.inherit = False',
        '    return shp',
        '',
        'def txt(s, l, t, w, h, text, size, color, bold=False, align=None, name="Calibri"):',
        '    tb = s.shapes.add_textbox(Inches(l), Inches(t), Inches(w), Inches(h))',
        '    tf = tb.text_frame; tf.word_wrap = True',
        '    p = tf.paragraphs[0]',
        '    if align is not None: p.alignment = align',
        '    r = p.add_run(); r.text = text',
        '    r.font.size = Pt(size); r.font.color.rgb = color; r.font.bold = bold; r.font.name = name',
        '    return tb',
        '',
        '# Title slide',
        's = prs.slides.add_slide(prs.slide_layouts[6])',
        `rect(s, 0, 0, 10, 7.5, PRIMARY)`,
        `rect(s, 0, 4.55, 10, 0.045, ACCENT)`,
        `rect(s, 0, 6.6, 10, 0.045, ${C(theme.accent)})`,
        `txt(s, 0.9, 0.4, 8.2, 0.5, ${py(theme.n.toUpperCase())}, 14, ACCENT)`,
        `txt(s, 0.9, 2.55, 8.2, 1.4, ${py(topic.toUpperCase())}, 46, WHITE, True, PP_ALIGN.LEFT)`,
        `txt(s, 4.8, 4.0, 5.2, 0.5, ${py(`A presentation about ${topic.toLowerCase()}`)}, 18, ACCENT)`,
        `# Content slides`,
      ]
      slides.forEach((s, i) => {
        if (i === 0) return
        L.push(`s = prs.slides.add_slide(prs.slide_layouts[6])`)
        L.push(`rect(s, 0, 0, 10, 7.5, BG)`)
        L.push(`rect(s, 0, 0, 0.22, 7.5, ACCENT)`)
        L.push(`rect(s, 0.9, 0.72, 0.16, 0.62, ACCENT)`)
        L.push(`txt(s, 1.25, 0.62, 8.0, 0.9, ${py(s.title)}, 28, PRIMARY, True)`)
        L.push(`rect(s, 0, 6.9, 10, 0.6, PRIMARY)`)
        L.push(`txt(s, 9.2, 0.72, 0.7, 0.5, ${py(String(i))}, 14, GREY)`)
        L.push(`tb = s.shapes.add_textbox(Inches(1.0), Inches(1.75), Inches(8.1), Inches(4.9))`)
        L.push(`tf = tb.text_frame; tf.word_wrap = True`)
        s.bullets.forEach((b, j) => {
          const rp = j === 0 ? 'tf.paragraphs[0]' : 'tf.add_paragraph()'
          L.push(`p = ${rp}; p.space_before = Pt(9)`)
          const strong = b.l === 0
          L.push(`r = p.add_run(); r.text = ${py((b.l === 0 ? '•  ' : '–  ') + b.t)}`)
          L.push(`r.font.size = Pt(${strong ? 20 : 17})`)
          if (strong) L.push('r.font.bold = True')
          L.push(`r.font.color.rgb = ${strong ? 'PRIMARY' : 'TEXT'}`)
          L.push(`r.font.name = "Calibri"`)
        })
        L.push('')
      })
      // Closing slide
      L.push(`s = prs.slides.add_slide(prs.slide_layouts[6])`)
      L.push(`rect(s, 0, 0, 10, 7.5, PRIMARY)`)
      L.push(`txt(s, 0.9, 3.0, 8.2, 1.2, ${py(topic.toUpperCase())}, 44, WHITE, True, PP_ALIGN.LEFT)`)
      L.push(`txt(s, 0.9, 4.4, 8.2, 0.6, "Thank you", 22, ACCENT)`)
      L.push(`rect(s, 0, 6.6, 10, 0.045, ${C(theme.accent)})`)
      L.push(`prs.save("deck.pptx")`)
      L.push(`print("wrote deck.pptx")`)
      return L.join('\n')
    }
    if (ext === '.docx') {
      const items = headings.length
        ? headings
        : [topic,
           `What is ${topic}?`,
           `Why ${topic} matters`,
           `Key takeaways about ${topic}`]
      const lines = [
        'from docx import Document',
        '',
        'doc = Document()',
        `doc.add_heading(${py(topic)}, 0)`,
      ]
      items.forEach((h) => {
        lines.push(`doc.add_heading(${py(h)}, 1)`)
        lines.push(`doc.add_paragraph(${py('A section covering ' + h + '.')})`)
      })
      lines.push("doc.save('doc.docx')", "print('wrote doc.docx')")
      return lines.join('\n')
    }
    if (ext === '.xlsx') {
      const rows = headings.length ? headings : [topic, 'Item', 'Value']
      const lines = [
        'from openpyxl import Workbook',
        '',
        'wb = Workbook()',
        'ws = wb.active',
        'ws.title = "Sheet1"',
      ]
      rows.forEach((h, i) => {
        lines.push(`ws.cell(row=${i + 1}, column=1, value=${py(h)})`)
        lines.push(`ws.cell(row=${i + 1}, column=2, value=${py('Related detail')})`)
      })
      lines.push("wb.save('book.xlsx')", "print('wrote book.xlsx')")
      return lines.join('\n')
    }
    if (ext === '.pdf') {
      const lines = [
        'from reportlab.pdfgen import canvas',
        '',
        'c = canvas.Canvas("doc.pdf")',
        `c.setFont("Helvetica-Bold", 24)`,
        `c.drawString(72, 760, ${py(topic)})`,
      ]
      headings.forEach((h, i) => {
        lines.push(`c.drawString(72, 720 - ${i * 24}, ${py(h)})`)
      })
      lines.push('c.save()', "print('wrote doc.pdf')")
      return lines.join('\n')
    }
    return null
  }

  // If the model generated code for a binary doc (pptx/docx/xlsx/pdf),
  // auto-run it and attach the resulting file to the message so it shows
  // in Canvas immediately — no manual "Run script" button.
  const autoRenderFiles = useCallback(async (msgs) => {
    const assistant = [...msgs].reverse().find((m) => m.role === 'assistant')
    if (!assistant?.content) return
    const userPrompt = [...msgs].reverse().find((m) => m.role === 'user')?.content || ''

    // The format the user explicitly asked for outranks whatever the model
    // echoed back (it may have called the wrong skill and dumped its
    // instructions, e.g. docx skill text when the user wanted a pptx).
    const docExt = (() => {
      const up = userPrompt.toLowerCase()
      const low = assistant.content.toLowerCase()
      const explicit = (src) => {
        if (/\b(ppt|pptx|powerpoint|slides|slide deck|presentation)\b/.test(src)) return '.pptx'
        if (/\b(docx|doc|word document|writeup)\b/.test(src)) return '.docx'
        if (/\b(xlsx|excel|spreadsheet|sheet)\b/.test(src)) return '.xlsx'
        if (/\b(pdf)\b/.test(src)) return '.pdf'
        return null
      }
      const fromUser = explicit(up)
      if (fromUser) return fromUser
      if (/powerpoint|pptx\.presentation|python-pptx|\.pptx\b|presentation\(|require\(['\"]pptxgenjs/.test(low)) return '.pptx'
      if (/word\b|docx\.document|python-docx|\.docx\b/.test(low)) return '.docx'
      if (/excel|openpyxl|workbook\(|\.xlsx\b/.test(low)) return '.xlsx'
      if (/reportlab|canvas\.canvas|\.pdf\b|fpdf/.test(low)) return '.pdf'
      // Also check code blocks directly for imports
      const codeAll = (assistant.content.match(/```[\s\S]*?```/g) || []).join('\n').toLowerCase()
      if (/from pptx import|import pptx|require\('pptxgenjs'\)|require\("pptxgenjs"\)/.test(codeAll)) return '.pptx'
      if (/from docx import|import docx/.test(codeAll)) return '.docx'
      if (/from openpyxl|import openpyxl/.test(codeAll)) return '.xlsx'
      if (/from reportlab|import reportlab|from fpdf|import fpdf/.test(codeAll)) return '.pdf'
      return null
    })()
    if (!docExt) return

    // Match ANY fenced code block (language tag optional / any casing),
    // then prefer the one that actually builds the detected doc type.
    const re = /```([a-z0-9_+-]*)[^\n]*\n([\s\S]*?)```/gi
    const importRe = (() => {
      switch (docExt) {
        case '.pptx': return /(?:\bfrom\s+pptx\b|\bimport\s+pptx\b|pptxgenjs|Presentation\()/i
        case '.docx': return /(?:\bfrom\s+docx\b|\bimport\s+docx\b|Document\(|add_heading)/i
        case '.xlsx': return /(?:\bfrom\s+openpyxl\b|\bimport\s+openpyxl\b|Workbook\()/i
        default: return /(?:\bfrom\s+reportlab\b|\bfrom\s+fpdf\b|\bimport\s+reportlab\b|\bimport\s+fpdf\b|Canvas\()/i
      }
    })()
    const scriptLangRe = /^(python|py|javascript|js|node|mjs)$/i
    let m, best = null
    while ((m = re.exec(assistant.content))) {
      const rawLang = (m[1] || '').trim()
      const code = m[2].trim()
      if (!code || code.length < 20) continue
      // Skip clearly non-script fences (text/markdown/html/json/etc.).
      if (rawLang && !scriptLangRe.test(rawLang) && !importRe.test(code)) continue
      const isPy = !rawLang || /^(python|py)$/i.test(rawLang)
      const matchesImport = importRe.test(code)
      const block = {
        lang: isPy ? 'python' : 'javascript',
        code,
        matchesImport,
      }
      if (!best || (matchesImport && !best.matchesImport) ||
          (matchesImport === best.matchesImport && code.length > best.code.length)) {
        best = block
      }
    }

    const headings = (assistant.content.match(/^#{1,4}\s+(.+)$/gm) || [])
      .map((h) => h.replace(/^#{1,4}\s+/, '').trim())
      .filter(Boolean)
    const title = headings[0] || assistant.content.match(/^#{1,4}\s+(.+)$/m)?.[1] || 'document'

    const fallback = buildFallbackScript(docExt, headings, title, userPrompt)
    const fallbackCan = fallback ? [{ lang: 'python', code: fallback }] : []

    // Prefer a readable filename; when no usable headings exist fall back to
    // the user-derived topic instead of a literal "document".
    let name = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'document'
    if (!headings.length) {
      const tmpSpec = deriveDocSpec(userPrompt, headings, title)
      const tmp = tmpSpec.topic.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
      if (tmp && tmp !== 'untitled') name = tmp
    }
    const candidates = best
      ? [{ lang: best.lang, code: best.code }, ...fallbackCan]
      : fallbackCan
    if (!candidates.length) return

    for (const cand of candidates) {
      try {
        const res = await api.renderFile({
          code: cand.code,
          name,
          lang: /^(py|python)$/i.test(cand.lang) ? cand.lang : null,
        })
        if (res.ok && res.name?.toLowerCase().endsWith(docExt)) {
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === assistant.id
                ? { ...msg, content: `${msg.content}\n\n[${res.name}](${res.url})` }
                : msg
            )
          )
          break
        }
      } catch {
        /* try next candidate */
      }
    }
  }, [])

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      send()
    }
  }

  const canSend = !!input.trim() && !streaming

  return (
    <div className="app">
      {leftCollapsed ? (
        <aside className="ls-rail">
          <button className="ls-rail-btn" onClick={() => setLeftCollapsed(false)} title="Expand sidebar">
            ☰
          </button>
          <button className="ls-rail-btn" onClick={newConversation} title="New chat">
            +
          </button>
          <div className="ls-rail-count" title={`${conversations.length} conversations`}>
            {conversations.length}
          </div>
        </aside>
      ) : (
        <aside className="sidebar">
          <div className="sidebar-head">
            <span className="logo">Ollama Skills Chat</span>
            <button className="ls-collapse-btn" onClick={() => setLeftCollapsed(true)} title="Collapse sidebar">
              ◀
            </button>
          </div>

          <div className="models">
            <label htmlFor="model">Model</label>
            <select id="model" value={model} onChange={(e) => setModel(e.target.value)}>
              {models.length === 0 && <option>no models found</option>}
              {models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
            {toolCapable === false && (
              <div className="model-warn">
                This model does not support tool calls — skills will be disabled.
                Try ornith-skills, ornith:9b, qwen3.5:4b or bonsai-4k.
              </div>
            )}
          </div>

          <button className="new-chat" onClick={newConversation}>
            + New chat
          </button>

          <button className="new-chat market-btn" onClick={() => setShowMarketplace(true)}>
            Skill marketplace
          </button>

          <div className="conv-list">
            {conversations.map((c) => (
              <div
                key={c.id}
                className={`conv ${c.id === convId ? 'active' : ''}`}
                onClick={() => openConversation(c.id)}
              >
                <span className="conv-title">{c.title}</span>
                <button
                  className="conv-del"
                  title="Delete"
                  onClick={(e) => {
                    e.stopPropagation()
                    removeConversation(c.id)
                  }}
                >
                  ×
                </button>
              </div>
            ))}
          </div>

          <div className="sidebar-foot">
            <span className={`status ${ollamaUp ? 'ok' : 'down'}`}>
              {ollamaUp ? 'Ollama connected' : 'Ollama offline'}
            </span>
          </div>
        </aside>
      )}

      <main>
        <div className="topbar">
          <span className="top-title">
            {convId ? conversations.find((c) => c.id === convId)?.title || 'Chat' : 'New chat'}
          </span>
          {streaming && (
            <div className="stream-ind">
              <Bars />
              <span className="stream-ind-text">
                {activeSkill ? `Using skill: ${activeSkill}` : 'Generating…'}
              </span>
            </div>
          )}
        </div>

        <div className="messages">
          {messages.length === 0 && (
            <div className="empty">
              <h2>Chat with your Ollama models</h2>
              <p>
                Pick a model, toggle any skills in the right panel, then start
                typing. Skills are opencode-compatible <code>SKILL.md</code>{' '}
                files loaded from the backend and your{' '}
                <code>~/.config/opencode/skills</code> directory.
              </p>
            </div>
          )}
          {messages.map((m) => (
            <Message
              key={m.id}
              message={m}
              streaming={streaming && m.pending && m.content === ''}
              onFocusCanvas={handleFocusCanvas}
              onReusePrompt={handleReusePrompt}
            />
          ))}
          <div ref={bottomRef} />
        </div>

        {notices.map((n, i) => (
          <div key={i} className="notice">
            {n}
          </div>
        ))}

        {error && <div className="error">{error}</div>}

        <div className="composer">
          <div className="composer-box">
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => {
                setInput(e.target.value)
                autosizeInput(e.target)
              }}
              onKeyDown={handleKeyDown}
              placeholder="Message…"
              rows={1}
            />
            <div className="composer-foot">
              <span className="composer-hint">
                {streaming ? 'Stop to edit' : '↵ send · ⇧↵ newline'}
              </span>
              <div className="composer-btns">
                {streaming ? (
                  <button className="stop" onClick={stop} title="Stop">
                    <span className="stop-icon" />
                  </button>
                ) : (
                  <button className="send" onClick={send} disabled={!canSend} title="Send">
                    <span className="send-icon" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </main>

      {rightCollapsed ? (
        <aside className="rp-rail">
          <button
            className={`rp-rail-btn ${rightTab === 'skills' ? 'active' : ''}`}
            onClick={() => {
              setRightCollapsed(false)
              setRightTab('skills')
            }}
            title="Skills"
          >
            {skills.length}
            <span className="rp-rail-label">Skills</span>
          </button>
          <button
            className={`rp-rail-btn ${rightTab === 'canvas' ? 'active' : ''}`}
            onClick={() => {
              manuallyCollapsedRef.current = false
              setRightCollapsed(false)
              setRightTab('canvas')
            }}
            title="Canvas"
          >
            {artifacts.length}
            <span className="rp-rail-label">Canvas</span>
          </button>
        </aside>
      ) : (
        <aside className="right-panel" style={{ width: rightWidth, minWidth: rightWidth }}>
          <div className="rp-resize" onMouseDown={startRightResize} title="Drag to resize" />
          <div className="rp-tabs">
            <button
              className={`rp-tab ${rightTab === 'skills' ? 'active' : ''}`}
              onClick={() => setRightTab('skills')}
            >
              Skills
            </button>
            <button
              className={`rp-tab ${rightTab === 'canvas' ? 'active' : ''}`}
              onClick={() => setRightTab('canvas')}
            >
              Canvas
              {artifacts.length > 0 && (
                <span className="rp-tab-badge">{artifacts.length}</span>
              )}
            </button>
            <button
              className="rp-collapse-btn"
              onClick={() => {
                manuallyCollapsedRef.current = true
                setRightCollapsed(true)
              }}
              title="Collapse sidebar"
            >
              ▶
            </button>
          </div>

          {rightTab === 'skills' ? (
            <>
              <div className="rp-section">
                <div className="rp-head">
                  <span>Active</span>
                  <span className="rp-count">
                    {enabledSkills.size}/{skills.length} on
                    {toolCapable === false && ' · tools off'}
                  </span>
                </div>
                <div className="rp-list">
                  {skills.length === 0 ? (
                    <div className="rp-empty">
                      No skills found. Add SKILL.md files to .opencode/skills/
                    </div>
                  ) : (
                    skills.map((s) => {
                      const isOn = enabledSkills.has(s.name)
                      const inUse = activeSkill === s.name
                      return (
                        <div
                          key={s.name}
                          className={`skill-row ${inUse && streaming ? 'in-use' : ''}`}
                          title={`${s.description}\n${s.path}`}
                        >
                          <label className="skill-row-toggle">
                            <input
                              type="checkbox"
                              checked={isOn}
                              onChange={() => toggleSkill(s.name)}
                            />
                            <span className="skill-row-name">{s.name}</span>
                            {inUse && streaming && (
                              <span className="skill-row-using">using…</span>
                            )}
                          </label>
                          <button
                            className="skill-del-btn"
                            onClick={() => handleDeleteSkill(s.name)}
                            title={`Delete ${s.name}`}
                            aria-label={`Delete ${s.name}`}
                          >
                            ×
                          </button>
                        </div>
                      )
                    })
                  )}
                </div>
              </div>

              <details className="sys-prompt rp-sys" open={false}>
                <summary>System prompt</summary>
                <textarea
                  value={systemPrompt}
                  onChange={(e) => setSystemPrompt(e.target.value)}
                  placeholder="Optional global system prompt…"
                  rows={6}
                />
              </details>
            </>
          ) : (
            <PreviewPanel artifacts={artifacts} />
          )}
        </aside>
      )}

      {showMarketplace && (
        <Marketplace
          onClose={() => setShowMarketplace(false)}
          onInstalled={handleSkillsChanged}
          installedSkills={skills.map((s) => s.name)}
        />
      )}
    </div>
  )
}
