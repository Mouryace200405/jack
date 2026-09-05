import { useEffect, useRef, useState } from 'react'
import * as api from './api.js'

function formatCount(n) {
  if (!n || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`
  return String(n)
}

function CardMeta({ installs, stars, language }) {
  return (
    <div className="card-meta">
      {installs != null && (
        <span className="meta-item">
          <b>{formatCount(installs)}</b> installs
        </span>
      )}
      {stars != null && (
        <span className="meta-item">
          <b>{formatCount(stars)}</b> stars
        </span>
      )}
      {language && <span className="meta-item">{language}</span>}
    </div>
  )
}

function Tags({ tags }) {
  if (!tags || !tags.length) return null
  return (
    <div className="card-tags">
      {tags.slice(0, 6).map((t) => (
        <span key={t} className="tag">
          {t}
        </span>
      ))}
    </div>
  )
}

export default function Marketplace({ onClose, onInstalled, installedSkills = [] }) {
  const installedSet = new Set(installedSkills)
  const [view, setView] = useState('trending') // trending | repos
  const [repos, setRepos] = useState([])
  const [trending, setTrending] = useState([])
  const [searchResults, setSearchResults] = useState(null)
  const [query, setQuery] = useState('')
  const [stats, setStats] = useState(null)
  const [current, setCurrent] = useState(null) // {owner, repo, name}
  const [repoSkills, setRepoSkills] = useState([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [urlInput, setUrlInput] = useState('')
  const [urlBusy, setUrlBusy] = useState(false)
  const [urlInfo, setUrlInfo] = useState(null)
  const searchTimer = useRef(null)

  useEffect(() => {
    api
      .getMarketplaceTrending(200, 'all')
      .then(setTrending)
      .catch((e) => setError(e.message))
    api.getMarketplaceStats().then(setStats).catch(() => {})
    api
      .getMarketplaceAllRepos()
      .then(setRepos)
      .catch(() => {})
  }, [])

  useEffect(() => {
    const q = query.trim()
    if (searchTimer.current) clearTimeout(searchTimer.current)
    if (!q) {
      setSearchResults(null)
      return
    }
    searchTimer.current = setTimeout(() => {
      api
        .getMarketplaceSearch(q)
        .then(setSearchResults)
        .catch((e) => setError(e.message))
    }, 350)
    return () => clearTimeout(searchTimer.current)
  }, [query])

  const browseRepo = async (owner, repo, name) => {
    setCurrent({ owner, repo, name })
    setError('')
    setNotice('')
    setLoading(true)
    try {
      setRepoSkills(await api.getRepoSkills(owner, repo))
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  const install = async (owner, repo, skill) => {
    setError('')
    setNotice('')
    setLoading(true)
    try {
      const res = await api.installSkill(owner, repo, skill)
      setNotice(`Installed "${skill}" → ${res.dest} (${res.files.length} files)`)
      setRepoSkills((prev) =>
        prev.map((s) => (s.name === skill ? { ...s, installed: true } : s)),
      )
      setTrending((prev) =>
        prev.map((s) => (s.name === skill ? { ...s, installed: true } : s)),
      )
      setSearchResults((prev) =>
        prev
          ? prev.map((s) =>
              s.name === skill ? { ...s, installed: true } : s,
            )
          : prev,
      )
      onInstalled()
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  const installTrending = async (s) => {
    const [owner, repo] = (s.repo || '').split('/')
    const folder = s.skill || s.name
    if (!owner || !repo || !folder) return
    setError('')
    setNotice('')
    try {
      const res = await api.installSkill(owner, repo, folder)
      setNotice(
        `Installed "${folder}" → ${res.dest} (${res.files.length} files)`,
      )
      setTrending((prev) =>
        prev.map((x) => (x.name === s.name ? { ...x, installed: true } : x)),
      )
      setSearchResults((prev) =>
        prev
          ? prev.map((x) =>
              x.name === s.name ? { ...x, installed: true } : x,
            )
          : prev,
      )
      onInstalled()
    } catch (e) {
      // The skill may sit inside a multi-skill repo — open the repo browser.
      setError(
        `Could not install "${folder}" directly. Opening the repo so you can pick the exact skill…`,
      )
      browseRepo(owner, repo, s.name)
    }
  }

  const list = searchResults || (searchResults === null && view !== 'repos' ? trending : [])

  const resolveUrl = async () => {
    const url = urlInput.trim()
    if (!url) return
    setError('')
    setNotice('')
    setUrlInfo(null)
    setUrlBusy(true)
    try {
      setUrlInfo(await api.resolveSkillByUrl(url))
    } catch (e) {
      setError(e.message)
    } finally {
      setUrlBusy(false)
    }
  }

  const installResolved = async () => {
    if (!urlInfo) return
    setError('')
    setNotice('')
    setUrlBusy(true)
    try {
      const res = await api.installSkillByUrl(
        urlInfo.url,
        urlInfo.skill || undefined,
      )
      if (res.requires_pick) {
        setCurrent({
          owner: res.owner,
          repo: res.repo,
          name: `${res.owner}/${res.repo}`,
        })
        setRepoSkills(res.skills)
        setUrlInfo(null)
        setUrlInput('')
        setNotice(
          `"${urlInfo.skill || 'that skill'}" isn't a direct folder in ${res.owner}/${res.repo}. Pick the exact skill below.`,
        )
      } else {
        setNotice(
          `${res.already_installed ? 'Already installed' : 'Installed'} "${res.name}" from ${res.info.url} → ${res.dest} (${res.files.length} files)`,
        )
        setTrending((prev) =>
          prev.map((s) =>
            s.name === res.name ? { ...s, installed: true } : s,
          ),
        )
        setSearchResults((prev) =>
          prev
            ? prev.map((s) =>
                s.name === res.name ? { ...s, installed: true } : s,
              )
            : prev,
        )
        setUrlInfo(null)
        setUrlInput('')
        onInstalled()
      }
    } catch (e) {
      setError(e.message)
    } finally {
      setUrlBusy(false)
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal modal-lg" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Skill Marketplace</h2>
          <button className="modal-close" onClick={onClose} title="Close">
            ×
          </button>
        </div>

        {stats && (
          <div className="market-stats">
            <span>
              <b>{formatCount(stats.total_skills)}</b> skills
            </span>
            <span>
              <b>{formatCount(stats.total_installs)}</b> installs
            </span>
            <span>
              <b>{formatCount(stats.total_stars)}</b> stars
            </span>
            <span className="muted">powered by skills.sh data</span>
          </div>
        )}

        <div className="modal-body">
          {current ? (
            <>
              <button className="back" onClick={() => setCurrent(null)}>
                ← All skills
              </button>
              <div className="repo-header">
                <h3 className="repo-title">{current.name}</h3>
                <a
                  className="repo-link"
                  href={`https://github.com/${current.owner}/${current.repo}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  github.com/{current.owner}/{current.repo} ↗
                </a>
              </div>
              {loading && !repoSkills.length && (
                <p className="muted">Loading skills…</p>
              )}
              <div className="skill-grid">
                {repoSkills.map((s) => {
                  const isInstalled = s.installed || installedSet.has(s.name)
                  return (
                  <div key={s.name} className="card">
                    <div className="card-head">
                      <b>{s.name}</b>
                      {isInstalled && <span className="installed-tag">installed</span>}
                    </div>
                    <p className="card-desc">
                      {s.description || 'No description'}
                    </p>
                    <CardMeta
                      installs={null}
                      stars={s.repo_stars}
                      language={s.compatibility || s.license}
                    />
                    <div className="card-foot">
                      <button
                        className="btn btn-primary"
                        disabled={isInstalled || loading}
                        onClick={() =>
                          install(current.owner, current.repo, s.name)
                        }
                      >
                        {isInstalled ? 'Installed' : loading ? 'Installing…' : 'Install'}
                      </button>
                      {s.html_url && (
                        <a
                          className="btn btn-ghost"
                          href={s.html_url}
                          target="_blank"
                          rel="noreferrer"
                        >
                          Source ↗
                        </a>
                      )}
                    </div>
                  </div>
                  )
                })}
              </div>
              {!loading && repoSkills.length === 0 && !error && (
                <p className="muted">No skills found in this repository.</p>
              )}
            </>
          ) : (
            <>
              <div className="market-tools">
                <div className="view-tabs">
                  <button
                    className={`tab ${view === 'trending' ? 'active' : ''}`}
                    onClick={() => {
                      setView('trending')
                      setQuery('')
                      setSearchResults(null)
                    }}
                  >
                    Trending
                  </button>
                  <button
                    className={`tab ${view === 'repos' ? 'active' : ''}`}
                    onClick={() => {
                      setView('repos')
                      setQuery('')
                      setSearchResults(null)
                    }}
                  >
                    Browse repos
                  </button>
                </div>
                <input
                  className="search-input"
                  placeholder="Search skills…"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value)
                    if (e.target.value.trim()) setView('search')
                  }}
                />
              </div>

              <div className="url-tool">
                <span className="url-tool-label">Found it on skills.sh?</span>
                <input
                  className="search-input"
                  placeholder="Paste a skill link… e.g. www.skills.sh/vercel-labs/skills/find-skills"
                  value={urlInput}
                  onChange={(e) => {
                    setUrlInput(e.target.value)
                    if (urlInfo) setUrlInfo(null)
                  }}
                  onKeyDown={(e) => e.key === 'Enter' && resolveUrl()}
                />
                <button
                  className="btn btn-primary"
                  disabled={urlBusy || !urlInput.trim()}
                  onClick={resolveUrl}
                >
                  {urlBusy ? 'Looking…' : 'Fetch details'}
                </button>
              </div>

              {urlInfo && (
                <div className="url-preview card">
                  <div className="card-head">
                    <b>{urlInfo.skill || urlInfo.domain || 'Skill'}</b>
                    {urlInfo.installed && (
                      <span className="installed-tag">installed</span>
                    )}
                    {urlInfo.source_type !== 'github' && (
                      <span className="tag">well-known</span>
                    )}
                  </div>
                  <p className="card-desc">
                    {urlInfo.description || 'No description available.'}
                  </p>
                  <CardMeta
                    installs={urlInfo.installs}
                    stars={null}
                    language={
                      urlInfo.source_type === 'github'
                        ? `${urlInfo.owner}/${urlInfo.repo}`
                        : urlInfo.domain
                    }
                  />
                  <div className="card-foot">
                    {urlInfo.can_install ? (
                      <>
                        <button
                          className="btn btn-primary"
                          disabled={urlInfo.installed || urlBusy}
                          onClick={installResolved}
                        >
                          {urlInfo.installed
                            ? 'Installed'
                            : urlBusy
                              ? 'Installing…'
                              : 'Install this skill'}
                        </button>
                        <a
                          className="btn btn-ghost"
                          href={`https://github.com/${urlInfo.owner}/${urlInfo.repo}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          GitHub ↗
                        </a>
                      </>
                    ) : (
                      <span className="muted">
                        Not installable here. Use:{' '}
                        <code>{urlInfo.install_cmd || 'npx skills add'}</code>
                      </span>
                    )}
                    <button
                      className="btn btn-ghost"
                      onClick={() => setUrlInfo(null)}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              <div className="card-list">
                {view === 'repos' ? (
                  repos.length === 0 && !loading ? (
                    <p className="muted">Loading repos…</p>
                  ) : (
                    repos.map((r) => (
                      <div key={r.name} className="card">
                        <div className="card-head">
                          <b>{r.owner}/{r.repo}</b>
                          {r.language && <span className="meta-item">{r.language}</span>}
                        </div>
                        <p className="card-desc">{r.description || 'No description'}</p>
                        <div className="card-meta">
                          <span className="meta-item">
                            <b>{formatCount(r.total_installs)}</b> installs
                          </span>
                          <span className="meta-item">
                            <b>{formatCount(r.total_stars)}</b> stars
                          </span>
                          <span className="meta-item">
                            <b>{r.skills.length}</b> skill{r.skills.length !== 1 ? 's' : ''}
                          </span>
                        </div>
                        <div className="card-foot">
                          <button
                            className="btn btn-primary"
                            onClick={() => browseRepo(r.owner, r.repo, r.name)}
                          >
                            Browse {r.skills.length} skill{r.skills.length !== 1 ? 's' : ''}
                          </button>
                          <a
                            className="btn btn-ghost"
                            href={`https://github.com/${r.owner}/${r.repo}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            GitHub ↗
                          </a>
                        </div>
                      </div>
                    ))
                  )
                ) : list.length === 0 && !loading ? (
                  <p className="muted">
                    {view === 'search'
                      ? 'No matches. Try another term.'
                      : 'Loading…'}
                  </p>
                ) : (
                  list.map((s) => {
                    const [owner, repo] = (s.repo || '').split('/')
                    const isInstalled = s.installed || installedSet.has(s.name)
                    return (
                    <div key={`${s.repo}-${s.name}`} className="card">
                      <div className="card-head">
                        <b>{s.name}</b>
                        <span className="card-sub">
                          {owner}/{repo}
                        </span>
                        {isInstalled && (
                          <span className="installed-tag">installed</span>
                        )}
                        {s.hot && <span className="tag hot">hot</span>}
                      </div>
                      <p className="card-desc">{s.desc || s.description}</p>
                      <Tags tags={s.tags} />
                      <CardMeta
                        installs={s.installs}
                        stars={s.stars}
                        language={s.language}
                      />
                      <div className="card-foot">
                        {s.name && owner && repo && (
                          <button
                            className="btn btn-primary"
                            disabled={isInstalled || loading}
                            onClick={() => installTrending(s)}
                          >
                            {isInstalled
                              ? 'Installed'
                              : loading
                                ? 'Installing…'
                                : 'Install'}
                          </button>
                        )}
                        <button
                          className="btn btn-ghost"
                          onClick={() =>
                            owner && repo && browseRepo(owner, repo, s.name)
                          }
                        >
                          Browse repo
                        </button>
                        {owner && repo && (
                          <a
                            className="btn btn-ghost"
                            href={`https://github.com/${owner}/${repo}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            GitHub ↗
                          </a>
                        )}
                      </div>
                    </div>
                    )
                  })
                )}
              </div>
            </>
          )}

          {error && <div className="modal-error">{error}</div>}
          {notice && <div className="modal-notice">{notice}</div>}
        </div>
      </div>
    </div>
  )
}
