import { useCallback, useEffect, useRef, useState } from 'react'
import * as api from './api.js'
import Marketplace from './Marketplace.jsx'

function Message({ message }) {
  const isUser = message.role === 'user'
  const trace = message.trace
  const offered = trace?.tools_offered || []
  const calls = trace?.tool_calls || []
  const results = trace?.tool_results || {}
  return (
    <div className={`msg ${isUser ? 'user' : 'assistant'}`}>
      <div className="bubble">
        {message.used_skills?.length > 0 && (
          <div className="used-skills">
            {message.used_skills.map((s) => (
              <span key={s} className="skill-badge">
                {s}
              </span>
            ))}
          </div>
        )}
        {message.thinking && (
          <details className="thinking-block" open>
            <summary>Thinking</summary>
            {message.thinking}
          </details>
        )}
        {message.content || <span className="thinking">…</span>}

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
      </div>
    </div>
  )
}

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
  const [skillsOpen, setSkillsOpen] = useState(false)

  const abortRef = useRef(null)
  const bottomRef = useRef(null)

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
    setError('')
    setNotices([])
    const userMsg = { id: `u-${Date.now()}`, role: 'user', content: text }
    const assistantMsg = {
      id: `a-${Date.now()}`,
      role: 'assistant',
      content: '',
      thinking: '',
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
          <details className="sys-prompt">
            <summary>System prompt</summary>
            <textarea
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              placeholder="Optional global system prompt…"
              rows={4}
            />
          </details>
        </div>

        <div className="messages">
          {messages.length === 0 && (
            <div className="empty">
              <h2>Chat with your Ollama models</h2>
              <p>
                Pick a model, toggle any skills below, then start typing.
                Skills are opencode-compatible <code>SKILL.md</code> files loaded from the backend
                and your <code>~/.config/opencode/skills</code> directory.
              </p>
            </div>
          )}
          {messages.map((m) => (
            <Message key={m.id} message={m} />
          ))}
          <div ref={bottomRef} />
        </div>

        <div className="skills-bar">
          <div className="skills-bar-inner">
            <span className="skills-label">
              Skills · {enabledSkills.size}/{skills.length} on
              {toolCapable === false && ' · tools off (model)'}
            </span>
            <button
              className="skills-toggle"
              onClick={() => setSkillsOpen((o) => !o)}
            >
              {skillsOpen ? 'Hide' : 'Manage'} ▾
            </button>
          </div>
          {skillsOpen && (
            <>
              <div
                className="skills-popover-backdrop"
                onClick={() => setSkillsOpen(false)}
              />
              <div className="skills-popover">
                {skills.length === 0 ? (
                  <span className="skills-empty">
                    No skills found. Add SKILL.md files to .opencode/skills/
                  </span>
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
            </>
          )}
        </div>

        {streaming && activeSkill && (
          <div className="active-skill">Using skill: {activeSkill}…</div>
        )}

        {notices.map((n, i) => (
          <div key={i} className="notice">
            {n}
          </div>
        ))}

        {error && <div className="error">{error}</div>}

        <div className="composer">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Message… (Enter to send, Shift+Enter for newline)"
            rows={3}
          />
          <div className="composer-btns">
            {streaming && (
              <button className="stop" onClick={stop}>
                Stop
              </button>
            )}
            <button className="send" onClick={send} disabled={streaming}>
              Send
            </button>
          </div>
        </div>
      </main>

      {showMarketplace && (
        <Marketplace
          onClose={() => setShowMarketplace(false)}
          onInstalled={handleSkillsChanged}
        />
      )}
    </div>
  )
}
