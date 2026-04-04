require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { Pool } = require('pg');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── Database Setup ──────────────────────────────────────────────────────────

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false }
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS teams (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      locked INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS players (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      team_id TEXT NOT NULL REFERENCES teams(id),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS puzzles (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      available INTEGER DEFAULT 0,
      video_url TEXT DEFAULT '',
      sort_order INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS submissions (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL REFERENCES teams(id),
      puzzle_id INTEGER NOT NULL REFERENCES puzzles(id),
      player_id TEXT NOT NULL REFERENCES players(id),
      answer TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      host_reply TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS solved_puzzles (
      team_id TEXT NOT NULL REFERENCES teams(id),
      puzzle_id INTEGER NOT NULL REFERENCES puzzles(id),
      solved_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (team_id, puzzle_id)
    );

    CREATE TABLE IF NOT EXISTS broadcasts (
      id SERIAL PRIMARY KEY,
      message TEXT NOT NULL,
      team_id TEXT DEFAULT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS hint_requests (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL REFERENCES teams(id),
      player_id TEXT NOT NULL REFERENCES players(id),
      message TEXT NOT NULL,
      host_reply TEXT DEFAULT '',
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  const { rows } = await pool.query('SELECT COUNT(*) AS c FROM puzzles');
  if (parseInt(rows[0].c) === 0) {
    const values = [];
    const placeholders = [];
    for (let i = 1; i <= 6; i++) {
      placeholders.push(`($${(i - 1) * 2 + 1}, $${(i - 1) * 2 + 2})`);
      values.push(`Puzzle ${i}`, i);
    }
    await pool.query(`INSERT INTO puzzles (title, sort_order) VALUES ${placeholders.join(', ')}`, values);
  }

  await pool.query('DELETE FROM puzzles WHERE sort_order > 6');
}

const ADMIN_SECRET = process.env.ADMIN_SECRET || 'easteradmin2026';
const ENTRY_CODE = process.env.ENTRY_CODE || 'easter';
const MAX_TEAM_SIZE = 5;
const MAX_HINTS_PER_TEAM = 3;
const POINTS_PER_PUZZLE = 5;

// ─── Helper ──────────────────────────────────────────────────────────────────

async function getLeaderboard() {
  const { rows } = await pool.query(`
    SELECT t.id, t.name,
           COUNT(sp.puzzle_id)::int AS solved,
           (COUNT(sp.puzzle_id) * ${POINTS_PER_PUZZLE})::int AS score
    FROM teams t
    LEFT JOIN solved_puzzles sp ON sp.team_id = t.id
    GROUP BY t.id
    ORDER BY score DESC, t.created_at ASC
  `);
  return rows;
}

async function broadcastLeaderboard() {
  io.emit('leaderboard', await getLeaderboard());
}

// ─── Player API ──────────────────────────────────────────────────────────────

app.post('/api/verify-code', (req, res) => {
  const { code } = req.body;
  if (code?.toLowerCase().trim() === ENTRY_CODE) {
    return res.json({ success: true });
  }
  res.status(401).json({ success: false, message: 'Invalid entry code.' });
});

app.get('/api/teams', async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT t.*, COUNT(p.id)::int AS member_count
    FROM teams t LEFT JOIN players p ON p.team_id = t.id
    GROUP BY t.id ORDER BY t.name
  `);
  res.json(rows);
});

app.post('/api/teams', async (req, res) => {
  const { name } = req.body;
  if (!name?.trim()) return res.status(400).json({ message: 'Team name required.' });

  const { rows } = await pool.query('SELECT id FROM teams WHERE LOWER(name) = LOWER($1)', [name.trim()]);
  if (rows.length) return res.status(409).json({ message: 'Team name already taken.' });

  const id = uuidv4();
  await pool.query('INSERT INTO teams (id, name) VALUES ($1, $2)', [id, name.trim()]);
  res.json({ id, name: name.trim() });
});

app.post('/api/join', async (req, res) => {
  const { playerName, phone, teamId, newTeamName } = req.body;
  if (!playerName?.trim() || !phone?.trim()) {
    return res.status(400).json({ message: 'Name and phone are required.' });
  }

  let team;
  if (newTeamName?.trim()) {
    const { rows } = await pool.query('SELECT id FROM teams WHERE LOWER(name) = LOWER($1)', [newTeamName.trim()]);
    if (rows.length) return res.status(409).json({ message: 'Team name already taken.' });
    const id = uuidv4();
    await pool.query('INSERT INTO teams (id, name) VALUES ($1, $2)', [id, newTeamName.trim()]);
    team = { id, name: newTeamName.trim() };
  } else if (teamId) {
    const { rows } = await pool.query('SELECT * FROM teams WHERE id = $1', [teamId]);
    team = rows[0];
    if (!team) return res.status(404).json({ message: 'Team not found.' });
    if (team.locked) return res.status(403).json({ message: 'This team is locked and not accepting new members.' });
    const countRes = await pool.query('SELECT COUNT(*)::int AS c FROM players WHERE team_id = $1', [teamId]);
    if (countRes.rows[0].c >= MAX_TEAM_SIZE) return res.status(403).json({ message: `Team is full (max ${MAX_TEAM_SIZE} members).` });
  } else {
    return res.status(400).json({ message: 'Must join or create a team.' });
  }

  const playerId = uuidv4();
  await pool.query('INSERT INTO players (id, name, phone, team_id) VALUES ($1, $2, $3, $4)', [
    playerId, playerName.trim(), phone.trim(), team.id
  ]);

  const countRes = await pool.query('SELECT COUNT(*)::int AS c FROM players WHERE team_id = $1', [team.id]);
  if (countRes.rows[0].c >= MAX_TEAM_SIZE) {
    await pool.query('UPDATE teams SET locked = 1 WHERE id = $1', [team.id]);
  }

  await broadcastLeaderboard();
  io.emit('teams-updated');
  res.json({ playerId, teamId: team.id, teamName: team.name });
});

app.get('/api/player/:playerId', async (req, res) => {
  const { rows } = await pool.query(`
    SELECT p.*, t.name AS team_name, t.locked AS team_locked
    FROM players p JOIN teams t ON t.id = p.team_id
    WHERE p.id = $1
  `, [req.params.playerId]);
  if (!rows.length) return res.status(404).json({ message: 'Player not found.' });
  res.json(rows[0]);
});

app.get('/api/team/:teamId/members', async (req, res) => {
  const { rows } = await pool.query('SELECT id, name FROM players WHERE team_id = $1', [req.params.teamId]);
  res.json(rows);
});

app.get('/api/team/:teamId/puzzles', async (req, res) => {
  const { rows } = await pool.query(`
    SELECT p.id, p.title, p.description, p.available, p.video_url,
           CASE WHEN sp.team_id IS NOT NULL THEN 1 ELSE 0 END AS solved
    FROM puzzles p
    LEFT JOIN solved_puzzles sp ON sp.puzzle_id = p.id AND sp.team_id = $1
    ORDER BY p.sort_order
  `, [req.params.teamId]);
  res.json(rows);
});

app.post('/api/submit', async (req, res) => {
  const { teamId, puzzleId, playerId, answer } = req.body;
  if (!answer?.trim()) return res.status(400).json({ message: 'Answer is required.' });

  const puzzleRes = await pool.query('SELECT * FROM puzzles WHERE id = $1', [puzzleId]);
  const puzzle = puzzleRes.rows[0];
  if (!puzzle || !puzzle.available) return res.status(400).json({ message: 'Puzzle is not available.' });

  const solvedRes = await pool.query('SELECT 1 FROM solved_puzzles WHERE team_id = $1 AND puzzle_id = $2', [teamId, puzzleId]);
  if (solvedRes.rows.length) return res.status(400).json({ message: 'Already solved!' });

  const id = uuidv4();
  await pool.query('INSERT INTO submissions (id, team_id, puzzle_id, player_id, answer) VALUES ($1, $2, $3, $4, $5)', [
    id, teamId, puzzleId, playerId, answer.trim()
  ]);

  io.emit('new-submission', { id, teamId, puzzleId, answer: answer.trim(), playerId });
  res.json({ submissionId: id, message: 'Submitted! Waiting for host review.' });
});

app.get('/api/team/:teamId/submissions', async (req, res) => {
  const { rows } = await pool.query(`
    SELECT s.*, p.title AS puzzle_title, pl.name AS player_name
    FROM submissions s
    JOIN puzzles p ON p.id = s.puzzle_id
    JOIN players pl ON pl.id = s.player_id
    WHERE s.team_id = $1
    ORDER BY s.created_at DESC
  `, [req.params.teamId]);
  res.json(rows);
});

app.get('/api/leaderboard', async (_req, res) => {
  res.json(await getLeaderboard());
});

app.get('/api/broadcasts', async (req, res) => {
  const teamId = req.query.teamId;
  const { rows } = await pool.query(
    'SELECT * FROM broadcasts WHERE team_id IS NULL OR team_id = $1 ORDER BY created_at DESC',
    [teamId || '']
  );
  res.json(rows);
});

app.get('/api/team/:teamId/hints', async (req, res) => {
  const { rows: hints } = await pool.query(`
    SELECT h.*, pl.name AS player_name
    FROM hint_requests h
    JOIN players pl ON pl.id = h.player_id
    WHERE h.team_id = $1
    ORDER BY h.created_at DESC
  `, [req.params.teamId]);
  const countRes = await pool.query('SELECT COUNT(*)::int AS c FROM hint_requests WHERE team_id = $1', [req.params.teamId]);
  const used = countRes.rows[0].c;
  res.json({ hints, used, remaining: MAX_HINTS_PER_TEAM - used });
});

app.post('/api/hint', async (req, res) => {
  const { teamId, playerId, message } = req.body;
  if (!message?.trim()) return res.status(400).json({ message: 'Please describe what you need help with.' });

  const countRes = await pool.query('SELECT COUNT(*)::int AS c FROM hint_requests WHERE team_id = $1', [teamId]);
  const used = countRes.rows[0].c;
  if (used >= MAX_HINTS_PER_TEAM) {
    return res.status(403).json({ message: 'Your team has used all 3 hints.' });
  }

  const playerRes = await pool.query('SELECT name FROM players WHERE id = $1', [playerId]);
  if (!playerRes.rows.length) return res.status(404).json({ message: 'Player not found.' });

  const id = uuidv4();
  await pool.query('INSERT INTO hint_requests (id, team_id, player_id, message) VALUES ($1, $2, $3, $4)', [
    id, teamId, playerId, message.trim()
  ]);

  const teamRes = await pool.query('SELECT name FROM teams WHERE id = $1', [teamId]);
  io.emit('new-hint-request', { id, teamId, teamName: teamRes.rows[0]?.name, playerName: playerRes.rows[0].name, message: message.trim() });
  res.json({ id, remaining: MAX_HINTS_PER_TEAM - used - 1, message: 'Hint request sent! The host will reply soon.' });
});

// ─── Admin API ───────────────────────────────────────────────────────────────

function adminAuth(req, res, next) {
  const secret = req.headers['x-admin-secret'];
  if (secret !== ADMIN_SECRET) return res.status(403).json({ message: 'Unauthorized.' });
  next();
}

app.get('/api/admin/puzzles', adminAuth, async (_req, res) => {
  const { rows } = await pool.query('SELECT * FROM puzzles ORDER BY sort_order');
  res.json(rows);
});

app.put('/api/admin/puzzles/:id', adminAuth, async (req, res) => {
  const { title, description, available, video_url } = req.body;
  const puzzleRes = await pool.query('SELECT * FROM puzzles WHERE id = $1', [req.params.id]);
  const puzzle = puzzleRes.rows[0];
  if (!puzzle) return res.status(404).json({ message: 'Not found.' });

  await pool.query(
    'UPDATE puzzles SET title = $1, description = $2, available = $3, video_url = $4 WHERE id = $5',
    [
      title ?? puzzle.title,
      description ?? puzzle.description,
      available !== undefined ? (available ? 1 : 0) : puzzle.available,
      video_url ?? puzzle.video_url,
      req.params.id
    ]
  );

  io.emit('puzzles-updated');
  res.json({ success: true });
});

app.get('/api/admin/submissions', adminAuth, async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT s.*, t.name AS team_name, p.title AS puzzle_title, pl.name AS player_name
    FROM submissions s
    JOIN teams t ON t.id = s.team_id
    JOIN puzzles p ON p.id = s.puzzle_id
    JOIN players pl ON pl.id = s.player_id
    ORDER BY s.created_at DESC
  `);
  res.json(rows);
});

app.post('/api/admin/submissions/:id/review', adminAuth, async (req, res) => {
  const { status, reply } = req.body;
  if (!['correct', 'incorrect'].includes(status)) {
    return res.status(400).json({ message: 'Status must be correct or incorrect.' });
  }

  const subRes = await pool.query('SELECT * FROM submissions WHERE id = $1', [req.params.id]);
  const sub = subRes.rows[0];
  if (!sub) return res.status(404).json({ message: 'Submission not found.' });

  await pool.query('UPDATE submissions SET status = $1, host_reply = $2 WHERE id = $3', [
    status, reply || '', req.params.id
  ]);

  if (status === 'correct') {
    const alreadyRes = await pool.query('SELECT 1 FROM solved_puzzles WHERE team_id = $1 AND puzzle_id = $2', [sub.team_id, sub.puzzle_id]);
    if (!alreadyRes.rows.length) {
      await pool.query('INSERT INTO solved_puzzles (team_id, puzzle_id) VALUES ($1, $2)', [sub.team_id, sub.puzzle_id]);
    }
    await broadcastLeaderboard();
  }

  io.emit('submission-reviewed', {
    submissionId: req.params.id,
    teamId: sub.team_id,
    puzzleId: sub.puzzle_id,
    status,
    reply: reply || ''
  });
  io.emit('puzzles-updated');

  res.json({ success: true });
});

app.get('/api/admin/teams', adminAuth, async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT t.*, COUNT(p.id)::int AS member_count
    FROM teams t LEFT JOIN players p ON p.team_id = t.id
    GROUP BY t.id ORDER BY t.name
  `);
  res.json(rows);
});

app.get('/api/admin/teams/:id/members', adminAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT id, name, phone, created_at FROM players WHERE team_id = $1', [req.params.id]);
  res.json(rows);
});

app.post('/api/admin/broadcast', adminAuth, async (req, res) => {
  const { message, teamId } = req.body;
  if (!message?.trim()) return res.status(400).json({ message: 'Message is required.' });

  const { rows } = await pool.query(
    'INSERT INTO broadcasts (message, team_id) VALUES ($1, $2) RETURNING *',
    [message.trim(), teamId || null]
  );
  const broadcast = rows[0];

  if (teamId) {
    const teamRes = await pool.query('SELECT name FROM teams WHERE id = $1', [teamId]);
    broadcast.team_name = teamRes.rows[0]?.name;
  }

  io.emit('broadcast', broadcast);
  res.json(broadcast);
});

app.delete('/api/admin/broadcast/:id', adminAuth, async (req, res) => {
  await pool.query('DELETE FROM broadcasts WHERE id = $1', [req.params.id]);
  io.emit('broadcasts-updated');
  res.json({ success: true });
});

app.get('/api/admin/broadcasts', adminAuth, async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT b.*, t.name AS team_name
    FROM broadcasts b LEFT JOIN teams t ON t.id = b.team_id
    ORDER BY b.created_at DESC
  `);
  res.json(rows);
});

app.get('/api/admin/hints', adminAuth, async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT h.*, t.name AS team_name, pl.name AS player_name
    FROM hint_requests h
    JOIN teams t ON t.id = h.team_id
    JOIN players pl ON pl.id = h.player_id
    ORDER BY h.created_at DESC
  `);
  res.json(rows);
});

app.post('/api/admin/hints/:id/reply', adminAuth, async (req, res) => {
  const { reply } = req.body;
  if (!reply?.trim()) return res.status(400).json({ message: 'Reply is required.' });

  const hintRes = await pool.query('SELECT * FROM hint_requests WHERE id = $1', [req.params.id]);
  const hint = hintRes.rows[0];
  if (!hint) return res.status(404).json({ message: 'Hint request not found.' });

  await pool.query('UPDATE hint_requests SET host_reply = $1, status = $2 WHERE id = $3', [reply.trim(), 'replied', req.params.id]);

  io.emit('hint-replied', { id: req.params.id, teamId: hint.team_id, reply: reply.trim() });
  res.json({ success: true });
});

app.put('/api/admin/teams/:id/lock', adminAuth, async (req, res) => {
  const { locked } = req.body;
  await pool.query('UPDATE teams SET locked = $1 WHERE id = $2', [locked ? 1 : 0, req.params.id]);
  res.json({ success: true });
});

app.post('/api/admin/reset', adminAuth, async (_req, res) => {
  await pool.query(`
    DELETE FROM hint_requests;
    DELETE FROM submissions;
    DELETE FROM solved_puzzles;
    DELETE FROM broadcasts;
    DELETE FROM players;
    DELETE FROM teams;
    UPDATE puzzles SET available = 0, description = '', video_url = '';
  `);
  await broadcastLeaderboard();
  io.emit('teams-updated');
  io.emit('puzzles-updated');
  io.emit('broadcasts-updated');
  res.json({ success: true });
});

// ─── Serve Pages ─────────────────────────────────────────────────────────────

app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/{*splat}', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ─── Socket.io ───────────────────────────────────────────────────────────────

io.on('connection', async (socket) => {
  socket.emit('leaderboard', await getLeaderboard());
});

// ─── Start ───────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;

initDb().then(() => {
  server.listen(PORT, () => {
    console.log(`Easter Games running on http://localhost:${PORT}`);
    console.log(`Admin panel: http://localhost:${PORT}/admin`);
  });
}).catch(err => {
  console.error('Failed to initialize database:', err);
  process.exit(1);
});
