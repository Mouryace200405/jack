import { memo, useCallback, useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import * as api from './api.js'
import Marketplace from './Marketplace.jsx'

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
  pre: ({ children }) => <pre className="md-pre">{children}</pre>,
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

const CODE_FENCE = /```([\w+-]*)\s*\n([\s\S]*?)```/g
const HEADING_RE = /^\s{0,3}#{1,4}\s+/m

function docTypeOf(text) {
  const low = text.toLowerCase()
  if (/\bdocx\b|word document/.test(low)) return '.docx'
  if (/\bxlsx\b|spreadsheet|\bexcel\b/.test(low)) return '.xlsx'
  if (/\bpdf\b|pdf file/.test(low)) return '.pdf'
  return '.pptx'
}

function extractCode(text) {
  const blocks = []
  let m
  while ((m = CODE_FENCE.exec(text))) blocks.push({ lang: m[1], code: m[2] })
  if (!blocks.length) return null
  blocks.sort((a, b) => b.code.length - a.code.length)
  return blocks[0]
}

function baseName(text) {
  const h = text.match(/^#{1,4}\s+(.+)$/m)
  const raw = (h ? h[1] : text.split(/\s+/, 6).join('-')).trim()
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'document'
}

function GenerateFileButton({ content }) {
  const [state, setState] = useState('idle') // idle | busy | done | fail
  const [file, setFile] = useState(null)
  const [err, setErr] = useState('')
  const [useOutline, setUseOutline] = useState(false)

  useEffect(() => {
    setState('idle')
    setFile(null)
    setErr('')
    setUseOutline(false)
  }, [content])

  const ext = docTypeOf(content)
  const code = extractCode(content)
  const hasOutline = ext === '.pptx' && (HEADING_RE.test(content) || /slide/i.test(content))

  if (!code && !hasOutline) return null

  const run = async () => {
    setState('busy')
    setErr('')
    const name = baseName(content)
    try {
      let res
      if (code && !useOutline) {
        res = await api.renderFile({
          code: code.code,
          name,
          lang: /^(py|python|js|javascript|node)$/i.test(code.lang || '')
            ? code.lang
            : null,
        })
        if (!res.ok && hasOutline) {
          setUseOutline(true)
          res = await api.renderOutlinePptx({ code: content, name })
        }
      } else {
        res = await api.renderOutlinePptx({ code: content, name })
      }
      if (res.ok) {
        setFile(res)
        setState('done')
      } else {
        setErr(res.error || 'no file produced')
        setState('fail')
      }
    } catch (e) {
      setErr(e.message)
      setState('fail')
    }
  }

  return (
    <div className="genfile">
      {state === 'idle' && (
        <button className="genfile-btn" onClick={run}>
          {code && !useOutline ? `Run script → ${ext}` : `Build ${ext} from outline`}
        </button>
      )}
      {state === 'busy' && (
        <span className="genfile-busy">
          <Bars /> Generating file…
        </span>
      )}
      {state === 'done' && file && (
        <a
          className="genfile-link"
          href={file.url}
          download={file.name}
          title="Download generated file"
        >
          ↓ Download {file.name}
        </a>
      )}
      {state === 'fail' && (
        <div className="genfile-fail">
          <span className="genfile-err">{err}</span>
          <button className="genfile-btn" onClick={() => { setUseOutline(true); run() }}>
            Retry as {ext}
          </button>
        </div>
      )}
    </div>
  )
}

const Message = memo(function Message({ message, streaming }) {
  const isUser = message.role === 'user'
  const trace = message.trace
  const offered = trace?.tools_offered || []
  const calls = trace?.tool_calls || []
  const results = trace?.tool_results || {}
  const [copied, setCopied] = useState(false)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.content || '')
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
          <Markdown>{message.content}</Markdown>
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

        {!isUser && (
          <div className="msg-foot">
            <span className="msg-meta">
              {metaBits.length ? metaBits.join(' · ') : ''}
            </span>
            <button className="copy-btn" onClick={copy} title="Copy">
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        )}
        {!isUser && !streaming && message.content && (
          <GenerateFileButton content={message.content} />
        )}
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

  const abortRef = useRef(null)
  const bottomRef = useRef(null)
  const inputRef = useRef(null)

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
    }
  }

  const stop = () => abortRef.current?.abort()

  const handleSkillsChanged = useCallback(() => {
    api.getSkills().then((s) => {
      setSkills(s)
      setEnabledSkills(new Set(s.map((skill) => skill.name)))
    })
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
      <aside className="sidebar">
        <div className="logo">Ollama Skills Chat</div>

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

      <aside className="right-panel">
        <div className="rp-section">
          <div className="rp-head">
            <span>Skills</span>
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
                  <label
                    key={s.name}
                    className={`skill-row ${inUse && streaming ? 'in-use' : ''}`}
                    title={`${s.description}\n${s.path}`}
                  >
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
      </aside>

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
