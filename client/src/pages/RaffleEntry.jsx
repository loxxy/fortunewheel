import { useCallback, useEffect, useMemo, useState } from 'react'
import { useParams } from 'react-router-dom'
import '../App.css'

const API_BASE = import.meta.env.VITE_API_URL ?? ''

const RaffleEntry = () => {
  const { slug = '' } = useParams()
  const gameSlug = slug.toLowerCase()
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  const [participants, setParticipants] = useState([])
  const [enabled, setEnabled] = useState(false)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [isRosterOpen, setIsRosterOpen] = useState(false)
  const [search, setSearch] = useState('')

  const endpoint = useMemo(
    () => `${API_BASE}/api/${encodeURIComponent(gameSlug)}/entry`,
    [gameSlug],
  )

  const refresh = useCallback(async () => {
    const response = await fetch(endpoint, { cache: 'no-store' })
    const result = await response.json()
    if (!response.ok) throw new Error(result.message || 'Unable to load raffle registration.')
    setEnabled(Boolean(result.enabled))
    setParticipants(Array.isArray(result.participants) ? result.participants : [])
    return Boolean(result.enabled)
  }, [endpoint])

  useEffect(() => {
    let mounted = true
    fetch(endpoint, { cache: 'no-store' })
      .then(async (response) => {
        const result = await response.json()
        if (!response.ok) throw new Error(result.message || 'Unable to load raffle registration.')
        if (!mounted) return
        setEnabled(Boolean(result.enabled))
        setParticipants(Array.isArray(result.participants) ? result.participants : [])
      })
      .catch((requestError) => {
        if (mounted) setError(requestError.message)
      })
      .finally(() => {
        if (mounted) setLoading(false)
      })
    return () => { mounted = false }
  }, [endpoint])

  useEffect(() => {
    if (!isRosterOpen) return undefined
    const interval = setInterval(() => {
      refresh().catch((requestError) => setError(requestError.message))
    }, 20000)
    return () => clearInterval(interval)
  }, [isRosterOpen, refresh])

  const visibleParticipants = participants.filter((participant) =>
    `${participant.firstName} ${participant.lastName}`.toLowerCase().includes(search.trim().toLowerCase()),
  )

  const handleSubmit = async (event) => {
    event.preventDefault()
    setSubmitting(true)
    setMessage('')
    setError('')
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firstName, lastName }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.message || 'Unable to enter the raffle.')
      setFirstName('')
      setLastName('')
      setMessage(`You're entered, ${result.participant?.firstName || firstName.trim()}! Good luck.`)
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
      if (requestError.message === 'Registration is closed.') setEnabled(false)
    } finally {
      setSubmitting(false)
    }
  }

  const openRoster = async () => {
    setIsRosterOpen(true)
    setSearch('')
    setError('')
    try {
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  return (
    <main className="raffle-entry">
      <div className="raffle-entry__content">
        <header className="raffle-entry__header">
          <div className="raffle-entry__brand">FNYX</div>
          <div className="raffle-entry__ornament" aria-hidden="true">✦ ❄ ✦</div>
          <h1>Christmas Celebration</h1>
          <p>Good company. Great memories. A little Christmas luck.</p>
        </header>

        <section className="raffle-entry__card">
          <h2>🎁 Enter the Christmas Raffle</h2>
          {loading ? (
            <p>Checking registration availability…</p>
          ) : enabled ? (
            <>
              <p>Enter your name for a chance to win.</p>
              <form onSubmit={handleSubmit}>
                <label htmlFor="raffle-first-name">First name</label>
                <input
                  id="raffle-first-name"
                  value={firstName}
                  onChange={(event) => setFirstName(event.target.value)}
                  maxLength={80}
                  autoComplete="given-name"
                  required
                />
                <label htmlFor="raffle-last-name">Last name</label>
                <input
                  id="raffle-last-name"
                  value={lastName}
                  onChange={(event) => setLastName(event.target.value)}
                  maxLength={80}
                  autoComplete="family-name"
                  required
                />
                <button type="submit" disabled={submitting}>
                  {submitting ? 'Entering…' : 'Enter the raffle'}
                </button>
              </form>
            </>
          ) : (
            <p>{error || 'Registration is currently closed.'}</p>
          )}
          <p className="raffle-entry__message" role="status" aria-live="polite">{message || error}</p>
        </section>

        <button
          className="raffle-entry__roster-button"
          type="button"
          onClick={openRoster}
          disabled={!enabled}
        >
          Check current roster ({participants.length})
        </button>
        <footer>Merry Christmas &amp; Happy Holidays!</footer>
      </div>

      {isRosterOpen && (
        <div className="raffle-entry__backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setIsRosterOpen(false)
        }}>
          <section className="raffle-entry__roster" role="dialog" aria-modal="true" aria-labelledby="raffle-roster-title">
            <div className="raffle-entry__roster-header">
              <div>
                <h2 id="raffle-roster-title">Registered guests</h2>
                <p>{participants.length} {participants.length === 1 ? 'name' : 'names'} entered</p>
              </div>
              <button type="button" className="raffle-entry__close" onClick={() => setIsRosterOpen(false)} aria-label="Close roster">×</button>
            </div>
            <label className="raffle-entry__search-label" htmlFor="raffle-roster-search">Search names</label>
            <input
              id="raffle-roster-search"
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search current entries"
            />
            <ul>
              {visibleParticipants.map((participant, index) => (
                <li key={`${participant.firstName}-${participant.lastName}-${index}`}>
                  {`${participant.firstName} ${participant.lastName}`.trim()}
                </li>
              ))}
              {!visibleParticipants.length && <li className="raffle-entry__empty">No matching names yet.</li>}
            </ul>
          </section>
        </div>
      )}
    </main>
  )
}

export default RaffleEntry
