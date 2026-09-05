const BASE = '/api'

async function j(url, options) {
  const resp = await fetch(url, options)
  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    throw new Error(`${resp.status} ${resp.statusText}${body ? `: ${body}` : ''}`)
  }
  return resp.json()
}

export const getModels = () => j(`${BASE}/models`)
export const getPing = () => j(`${BASE}/ping`)
export const getSkills = () => j(`${BASE}/skills`)
export const deleteSkill = (name) =>
  j(`${BASE}/skills/${encodeURIComponent(name)}`, { method: 'DELETE' })
export const getModelToolCapability = (model) =>
  j(`${BASE}/model-tool-capability?model=${encodeURIComponent(model)}`)
export const getMarketplaceRepos = () => j(`${BASE}/marketplace/repos`)
export const getMarketplaceAllRepos = () => j(`${BASE}/marketplace/all-repos`)
export const getMarketplaceTrending = (limit = 40, filter = 'all') =>
  j(`${BASE}/marketplace/trending?limit=${limit}&filter=${filter}`)
export const getMarketplaceSearch = (q, limit = 30) =>
  j(`${BASE}/marketplace/search?q=${encodeURIComponent(q)}&limit=${limit}`)
export const getMarketplaceStats = () => j(`${BASE}/marketplace/stats`)
export const getRepoSkills = (owner, repo) =>
  j(`${BASE}/marketplace/repos/${owner}/${repo}/skills`)
export const installSkill = (owner, repo, skill) =>
  j(`${BASE}/marketplace/install`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, repo, skill }),
  })
export const installSkillByUrl = (url, skill) =>
  j(`${BASE}/marketplace/install-by-url`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, skill: skill || undefined }),
  })
export const resolveSkillByUrl = (url) =>
  j(`${BASE}/marketplace/resolve-url`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  })
export const getConversations = () => j(`${BASE}/conversations`)
export const renderFile = (body) =>
  j(`${BASE}/files/render`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
export const renderOutlinePptx = (body) =>
  j(`${BASE}/files/outline-pptx`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
export const createConversation = (model) =>
  j(`${BASE}/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model }),
  })
export const deleteConversation = (id) =>
  j(`${BASE}/conversations/${id}`, { method: 'DELETE' })
export const getMessages = (id) => j(`${BASE}/conversations/${id}/messages`)

export async function streamChat(
  body,
  { onToken, onThinking, onSkillUsed, onDone, onError, onNotice, signal },
) {
  const resp = await fetch(`${BASE}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!resp.ok) {
    const text = await resp.text().catch(() => '')
    throw new Error(`${resp.status} ${resp.statusText}${text ? `: ${text}` : ''}`)
  }

  const reader = resp.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let donePromise = null

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    let idx
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const chunk = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      const line = chunk
        .split('\n')
        .find((l) => l.startsWith('data: '))
      if (!line) continue
      let data
      try {
        data = JSON.parse(line.slice(6))
      } catch {
        continue
      }
      if (data.type === 'token') onToken(data.content)
      else if (data.type === 'thinking' && onThinking) onThinking(data.content)
      else if (data.type === 'skill_used' && onSkillUsed)
        onSkillUsed(data.name)
      else if (data.type === 'notice' && onNotice) onNotice(data.message)
      else if (data.type === 'done')
        donePromise = onDone(data.conversation_id, data.skills || [])
      else if (data.type === 'error') onError(data.error)
    }
  }
  if (donePromise) await donePromise
}
