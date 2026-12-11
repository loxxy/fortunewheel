require('dotenv').config()

const fs = require('fs')
const path = require('path')
const express = require('express')
const cors = require('cors')
const cron = require('node-cron')
const { CronExpressionParser } = require('cron-parser')
const { randomUUID } = require('crypto')

const {
  db,
  getGames,
  getGame,
  createGame,
  updateGame,
  getEmployees,
  createEmployee,
  updateEmployee,
  deleteEmployee,
  getRecentWinners,
  insertWinner,
  updateWinnerGift,
  updateWinnerGifts,
  deleteWinnersForGame,
  getRecentWinnerIds,
  getWinnerSequence,
  replaceEmployees,
  activateAllEmployees,
} = require('./db')

const PORT = process.env.PORT || 4000
const DEFAULT_CRON = process.env.DRAW_CRON || '0 0 13 * * FRI'
const DEFAULT_TZ = process.env.DRAW_TIMEZONE || 'America/Toronto'
const WINNER_HISTORY_LIMIT = parseInt(process.env.WINNER_HISTORY_LIMIT || '40', 10)
const REPEAT_COOLDOWN = parseInt(process.env.REPEAT_COOLDOWN || '3', 10)
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'password'
const RUN_ONCE_PLACEHOLDER_CRON = '0 0 * * *'

const CLIENT_DIST = path.join(__dirname, '..', 'client', 'dist')
const HAS_CLIENT_BUILD = fs.existsSync(CLIENT_DIST)
const FORCE_HTTPS = process.env.ENABLE_HTTPS === 'true'

const app = express()
if (FORCE_HTTPS) {
  app.set('trust proxy', true)
  app.use((req, res, next) => {
    if (!req.secure && req.get('x-forwarded-proto') !== 'https') {
      const host = req.get('host') ?? ''
      const target = `${req.originalUrl || '/'}`
      return res.redirect(301, `https://${host}${target}`)
    }
    return next()
  })
}
app.use(cors())
app.use(express.json({ limit: '2mb' }))

if (HAS_CLIENT_BUILD) {
  app.use(express.static(CLIENT_DIST))
}

const scheduledJobs = new Map()

function parseSchedulePayload(raw) {
  if (!raw) return null
  if (typeof raw === 'object') return raw
  try {
    return JSON.parse(raw)
  } catch (error) {
    return null
  }
}

function getNextDrawDate(cronExpr, timezone) {
  try {
    const interval = CronExpressionParser.parse(cronExpr, {
      currentDate: new Date(),
      tz: timezone,
    })
    return interval.next().toDate()
  } catch (error) {
    console.error('Unable to parse cron', error)
    return null
  }
}

function getRunOnceDate(game) {
  if (!game) return null
  const payload = parseSchedulePayload(game.schedulePayload)
  if (!payload?.runAt) return null
  const date = new Date(payload.runAt)
  if (Number.isNaN(date.getTime())) return null
  return date
}

function getUpcomingDraw(game) {
  if (!game) return null
  if ((game.scheduleType || 'repeat') === 'once') {
    const payload = parseSchedulePayload(game.schedulePayload)
    if (payload?.completedAt) return null
    const runDate = payload?.nextRunAt ? new Date(payload.nextRunAt) : getRunOnceDate(game)
    if (!runDate) return null
    if (Number.isNaN(runDate.getTime())) return null
    if (runDate.getTime() <= Date.now() && !Number(payload?.drawsCompleted)) return null
    return runDate
  }
  const timezone = game.timezone || DEFAULT_TZ
  return getNextDrawDate(game.cron, timezone)
}

function logScheduledFailure(slug, error) {
  if (!error) return
  const message = error.message || ''
  if (message.toLowerCase().includes('no employees configured')) {
    console.warn(`Skipping scheduled draw for ${slug}: ${message}`)
  } else {
    console.error(`Scheduled draw failed for ${slug}`, error)
  }
}

function runScheduledDraw(slug) {
  try {
    drawWinner(slug, 'scheduled')
  } catch (error) {
    logScheduledFailure(slug, error)
  }
}

function scheduleGame(game) {
  if (!game) return
  const existing = scheduledJobs.get(game.slug)
  if (existing?.stop) {
    existing.stop()
  }
  scheduledJobs.delete(game.slug)
  const scheduleType = game.scheduleType || 'repeat'
  if (scheduleType === 'once') {
    const payload = parseSchedulePayload(game.schedulePayload) || {}
    const runDate = getRunOnceDate(game)
    const drawCount = Number.isInteger(Number(payload.drawCount))
      ? Math.max(1, Math.min(100, Number(payload.drawCount)))
      : 1
    const intervalSeconds = Number.isInteger(Number(payload.intervalSeconds))
      ? Math.max(1, Math.min(3600, Number(payload.intervalSeconds)))
      : 30
    const drawsCompleted = Math.max(0, Number.parseInt(payload.drawsCompleted, 10) || 0)
    if (!runDate || payload.completedAt || drawsCompleted >= drawCount) {
      if (!runDate) console.warn(`Cannot schedule one-time draw for ${game.slug}: invalid date`)
      return
    }
    const nextRunDate = payload.nextRunAt ? new Date(payload.nextRunAt) : runDate
    if (Number.isNaN(nextRunDate.getTime())) {
      console.warn(`Cannot schedule one-time draw for ${game.slug}: invalid date`)
      return
    }
    const delay = Math.max(0, nextRunDate.getTime() - Date.now())
    if (drawsCompleted === 0 && delay <= 0) {
      console.warn(`One-time draw for ${game.slug} is in the past; skipping auto schedule`)
      return
    }
    const timeoutId = setTimeout(() => {
      const latestGame = getGame(game.slug)
      if (!latestGame) return
      const latestPayload = parseSchedulePayload(latestGame.schedulePayload) || {}
      try {
        drawWinner(game.slug, 'scheduled')
      } catch (error) {
        logScheduledFailure(game.slug, error)
        updateGame(game.slug, {
          schedulePayload: {
            ...latestPayload,
            drawsCompleted,
            completedAt: new Date().toISOString(),
            failure: error.message || 'Scheduled draw failed',
          },
        })
        scheduledJobs.delete(game.slug)
        return
      }

      const completed = drawsCompleted + 1
      const nextPayload = { ...latestPayload, drawsCompleted: completed }
      if (completed >= drawCount) {
        nextPayload.completedAt = new Date().toISOString()
      } else {
        nextPayload.nextRunAt = new Date(Date.now() + intervalSeconds * 1000).toISOString()
      }
      const updated = updateGame(game.slug, { schedulePayload: nextPayload })
      if (completed >= drawCount) {
        scheduledJobs.delete(game.slug)
      } else {
        scheduleGame(updated)
      }
    }, delay)
    scheduledJobs.set(game.slug, { stop: () => clearTimeout(timeoutId) })
    return
  }
  const timezone = game.timezone || DEFAULT_TZ
  const task = cron.schedule(
    game.cron,
    () => {
      runScheduledDraw(game.slug)
    },
    { timezone },
  )
  scheduledJobs.set(game.slug, { stop: () => task.stop() })
}

function scheduleAllGames() {
  getGames().forEach(scheduleGame)
}

scheduleAllGames()

function selectRandomEmployee(slug) {
  const employees = getEmployees(slug).filter((emp) => emp.active !== 0)
  if (!employees.length) {
    throw new Error(`No employees configured for ${slug}`)
  }
  const game = getGame(slug)
  const allowRepeats = game?.allowRepeatWinners
  const recentIds = new Set(getRecentWinnerIds(slug, REPEAT_COOLDOWN))
  const pool =
    !allowRepeats && employees.length > recentIds.size
      ? employees.filter((emp) => !recentIds.has(emp.id))
      : employees
  return pool[Math.floor(Math.random() * pool.length)]
}

function parseGifts(raw = '') {
  if (!raw) return []
  return String(raw)
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function drawWinner(slug, trigger = 'manual') {
  const game = getGame(slug)
  if (!game) throw new Error(`Game ${slug} not found`)
  const employee = selectRandomEmployee(slug)
  const gifts = parseGifts(game.gifts)
  const gift =
    gifts.length > 0
      ? gifts[getWinnerSequence(slug) % gifts.length]
      : ''
  const winner = insertWinner({
    id: randomUUID(),
    slug,
    employeeId: employee.id,
    trigger,
    gift,
    snapshot: {
      firstName: employee.firstName,
      lastName: employee.lastName,
      avatar: employee.avatar,
    },
  })
  if (WINNER_HISTORY_LIMIT > 0) {
    db.prepare(
      'DELETE FROM winners WHERE game_slug=? AND id NOT IN (SELECT id FROM winners WHERE game_slug=? ORDER BY drawn_at DESC LIMIT ?)',
    ).run(slug, slug, WINNER_HISTORY_LIMIT)
  }

  if (!game.allowRepeatWinners) {
    db.prepare('UPDATE employees SET active=0 WHERE game_slug=? AND id=?').run(slug, employee.id)
  }
  return winner
}

function requireSuperAdmin(req, res, next) {
  const auth = req.headers.authorization || ''
  const token = auth.replace('Bearer ', '')
  if (token !== ADMIN_PASSWORD) {
    return res.status(401).json({ message: 'Admin authentication required' })
  }
  return next()
}

function requireGameAdmin(req, res, next) {
  const auth = req.headers.authorization || ''
  const token = auth.replace('Bearer ', '')
  if (token === ADMIN_PASSWORD) {
    return next()
  }
  const slug = req.params.slug
  if (!slug) {
    return res.status(401).json({ message: 'Admin authentication required' })
  }
  const game = getGame(slug)
  if (!game) {
    return res.status(404).json({ message: 'Game not found' })
  }
  if (!game.adminPassword || token !== game.adminPassword) {
    return res.status(401).json({ message: 'Admin authentication required' })
  }
  return next()
}

function respondGame(slug, res) {
  const game = getGame(slug)
  if (!game) {
    res.status(404).json({ message: 'Game not found' })
    return null
  }
  return game
}

app.get('/api/:slug/employees', (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  const employees = getEmployees(game.slug)
  const list = game.allowRepeatWinners ? employees : employees.filter((emp) => emp.active !== 0)
  res.json({ employees: list })
})

app.get('/api/:slug/entry', (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  if (!game.entryEnabled) {
    return res.json({ enabled: false, participants: [] })
  }
  const participants = getEmployees(game.slug).map(({ firstName, lastName }) => ({
    firstName,
    lastName,
  }))
  return res.json({ enabled: true, participants })
})

app.post('/api/:slug/entry', (req, res) => {
  const game = getGame(req.params.slug)
  if (!game) return res.status(404).json({ message: 'Game not found' })
  if (!game.entryEnabled) {
    return res.status(403).json({ message: 'Registration is closed.' })
  }

  const firstName = typeof req.body?.firstName === 'string' ? req.body.firstName.trim() : ''
  const lastName = typeof req.body?.lastName === 'string' ? req.body.lastName.trim() : ''
  if (!firstName || !lastName) {
    return res.status(400).json({ message: 'Enter both your first and last name.' })
  }
  if (firstName.length > 80 || lastName.length > 80) {
    return res.status(400).json({ message: 'Names must be 80 characters or fewer.' })
  }

  const normalizeName = (value) => value.trim().replace(/\s+/g, ' ').toLocaleLowerCase()
  const firstNameKey = normalizeName(firstName)
  const lastNameKey = normalizeName(lastName)
  const duplicate = getEmployees(game.slug).some(
    (employee) =>
      normalizeName(employee.firstName) === firstNameKey &&
      normalizeName(employee.lastName) === lastNameKey,
  )
  if (duplicate) {
    return res.status(409).json({ message: 'This name is already registered.' })
  }

  const participant = createEmployee(game.slug, {
    firstName: firstName.replace(/\s+/g, ' '),
    lastName: lastName.replace(/\s+/g, ' '),
  })
  return res.status(201).json({
    participant: { firstName: participant.firstName, lastName: participant.lastName },
  })
})

app.get('/api/:slug/winners', (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  const limit = parseInt(req.query.limit, 10) || 6
  res.json({ winners: getRecentWinners(game.slug, limit) })
})

app.post('/api/:slug/spin', (req, res) => {
  try {
    const winner = drawWinner(req.params.slug, 'manual')
    res.json({ winner })
  } catch (error) {
    res.status(400).json({ message: error.message })
  }
})

app.get('/api/:slug/config', (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  const gifts = parseGifts(game.gifts)
  const nextGift = gifts.length ? gifts[getWinnerSequence(game.slug) % gifts.length] : null
  res.json({
    cron: game.cron,
    timezone: game.timezone || DEFAULT_TZ,
    nextDrawAt: getUpcomingDraw(game),
    gifts,
    nextGift,
    allowRepeatWinners: game.allowRepeatWinners === false ? false : Boolean(game.allowRepeatWinners),
    entryEnabled: Boolean(game.entryEnabled),
    scheduleType: game.scheduleType || 'repeat',
    schedulePayload: parseSchedulePayload(game.schedulePayload),
  })
})

app.post('/api/admin/login', (req, res) => {
  const password =
    req.body?.password ||
    req.headers['x-admin-password'] ||
    req.query.password ||
    ''
  const slug = req.body?.slug || req.headers['x-game-slug'] || req.query.slug || ''
  if (password === ADMIN_PASSWORD) {
    res.json({ success: true })
    return
  }
  if (slug) {
    const game = getGame(slug)
    if (!game) {
      res.status(404).json({ message: 'Game not found' })
      return
    }
    if (game.adminPassword && password === game.adminPassword) {
      res.json({ success: true })
      return
    }
  }
  res.status(401).json({ message: 'Invalid password' })
})

app.get('/api/admin/games', requireSuperAdmin, (_req, res) => {
  res.json({ games: getGames() })
})

app.post('/api/admin/games', requireSuperAdmin, (req, res) => {
  const { slug, cron, scheduleType, schedulePayload, allowRepeatWinners, gifts, adminPassword, entryEnabled } = req.body || {}
  if (!slug) {
    return res.status(400).json({ message: 'slug is required' })
  }
  const type = scheduleType === 'once' ? 'once' : 'repeat'
  const gameCron = type === 'once' ? cron || RUN_ONCE_PLACEHOLDER_CRON : cron || DEFAULT_CRON
  const payload = schedulePayload || null
  try {
    const game = createGame({
      slug: slug.toLowerCase(),
      name: slug.toLowerCase(),
      cron: gameCron,
      timezone: DEFAULT_TZ,
      scheduleType: type,
      schedulePayload: payload,
      gifts: gifts || '',
      adminPassword: adminPassword || '',
      entryEnabled: Boolean(entryEnabled),
      allowRepeatWinners: allowRepeatWinners ? 1 : 0,
    })
    scheduleGame(game)
    return res.status(201).json({ game })
  } catch (error) {
    return res.status(400).json({ message: error.message })
  }
})

app.get('/api/admin/:slug', requireGameAdmin, (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  res.json({ game })
})

app.patch('/api/admin/:slug/config', requireGameAdmin, (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  const type = req.body?.scheduleType === 'once' ? 'once' : req.body?.scheduleType || game.scheduleType || 'repeat'
  const cronValue =
    type === 'once'
      ? req.body?.cron || RUN_ONCE_PLACEHOLDER_CRON
      : req.body?.cron || game.cron || DEFAULT_CRON
  const updated = updateGame(game.slug, {
    name: game.slug,
    cron: cronValue,
    timezone: DEFAULT_TZ,
    allowRepeatWinners: typeof req.body?.allowRepeatWinners === 'boolean' ? req.body.allowRepeatWinners : game.allowRepeatWinners,
    entryEnabled: typeof req.body?.entryEnabled === 'boolean' ? req.body.entryEnabled : game.entryEnabled,
    gifts: typeof req.body?.gifts === 'string' ? req.body.gifts : game.gifts,
    adminPassword: typeof req.body?.adminPassword === 'string' ? req.body.adminPassword : game.adminPassword,
    scheduleType: type,
    schedulePayload: req.body?.schedulePayload || null,
  })
  if (!game.allowRepeatWinners && updated.allowRepeatWinners) {
    activateAllEmployees(game.slug)
  }
  scheduleGame(updated)
  res.json({ game: updated })
})

app.get('/api/admin/:slug/employees', requireGameAdmin, (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  res.json({ employees: getEmployees(game.slug) })
})

app.patch('/api/admin/:slug/winners/:id', requireGameAdmin, (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  const gift = req.body?.gift ?? ''
  const updated = updateWinnerGift(req.params.id, gift)
  res.json({ winner: updated })
})

app.patch('/api/admin/:slug/winners', requireGameAdmin, (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  const updates = Array.isArray(req.body?.updates) ? req.body.updates : []
  if (!updates.length) {
    return res.status(400).json({ message: 'updates are required' })
  }
  updateWinnerGifts(game.slug, updates)
  res.status(204).end()
})

app.post('/api/admin/:slug/employees', requireGameAdmin, (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  const { firstName } = req.body || {}
  if (!firstName) {
    return res.status(400).json({ message: 'firstName is required' })
  }
  const employee = createEmployee(game.slug, req.body)
  res.status(201).json({ employee })
})

app.patch('/api/admin/:slug/employees/:id', requireGameAdmin, (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  const employee = updateEmployee(game.slug, Number(req.params.id), req.body || {})
  res.json({ employee })
})

app.delete('/api/admin/:slug/employees/:id', requireGameAdmin, (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  deleteEmployee(game.slug, Number(req.params.id))
  res.status(204).end()
})

app.put('/api/admin/:slug/employees', requireGameAdmin, (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  const roster = Array.isArray(req.body?.employees) ? req.body.employees : []
  const cleaned = roster
    .map((entry) => ({
      firstName: entry.firstName?.trim(),
      lastName: entry.lastName?.trim() || '',
    }))
    .filter((entry) => entry.firstName)
  const seen = new Set()
  for (const entry of cleaned) {
    const key = `${entry.firstName.toLowerCase()}|${entry.lastName.toLowerCase()}`
    if (seen.has(key)) {
      return res.status(400).json({ message: `Duplicate name: ${entry.firstName} ${entry.lastName}`.trim() })
    }
    seen.add(key)
  }
  const updated = replaceEmployees(game.slug, cleaned)
  res.json({ employees: updated })
})

app.post('/api/admin/:slug/winners/reset', requireGameAdmin, (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  deleteWinnersForGame(game.slug)
  activateAllEmployees(game.slug)
  res.status(204).end()
})

app.get('/api/admin/:slug/winners/export', requireGameAdmin, (req, res) => {
  const game = respondGame(req.params.slug, res)
  if (!game) return
  const limitRaw = parseInt(req.query.limit, 10)
  const limit = Number.isNaN(limitRaw) ? WINNER_HISTORY_LIMIT : Math.max(1, limitRaw)
  const winners = getRecentWinners(game.slug, limit)
  const escape = (value) => `"${String(value ?? '').replace(/\"/g, '""')}"`
  const rows = [
    ['drawn_at', 'first_name', 'last_name', 'gift', 'trigger'],
    ...winners.map((winner) => [
      winner.drawnAt,
      winner.employee?.firstName || '',
      winner.employee?.lastName || '',
      winner.gift || '',
      winner.trigger,
    ]),
  ]
  const csv = rows.map((row) => row.map(escape).join(',')).join('\n')
  res.setHeader('Content-Type', 'text/csv')
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${game.slug}-winners.csv"`,
  )
  res.send(csv)
})

const SPA_ROUTE = /^\/(?!api).*/

if (HAS_CLIENT_BUILD) {
  app.get(SPA_ROUTE, (req, res, next) => {
    if (req.method !== 'GET') return next()
    const indexFile = path.join(CLIENT_DIST, 'index.html')
    if (fs.existsSync(indexFile)) {
      return res.sendFile(indexFile)
    }
    return next()
  })
}

app.use((req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ message: 'Not found' })
  }
  if (HAS_CLIENT_BUILD) {
    const indexFile = path.join(CLIENT_DIST, 'index.html')
    if (fs.existsSync(indexFile)) {
      return res.sendFile(indexFile)
    }
  }
  return res.status(404).json({ message: 'Not found' })
})

if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log(`Fortune wheel server listening on port ${PORT}`)
  })
}

module.exports = app
