// Core bot logic – score tracking for the 8-minute arcade session
const { ActivityHandler, MessageFactory, TurnContext } = require('botbuilder');

const DURATION_MS = 8 * 60 * 1000;

// Extract in-game name + per-game scores from a pasted score card.
// Expected format (from the game's scorecard):
//   USERNAME
//   5,569 points DEADLINE DRIVE
//   1,190 points NOTIFICATION INVADERS
//   100 points ICON JIGSAW
//   <ASCII art / flavour text ignored>
function parseScorePaste(text) {
  text = text.replace(/```[a-z]*/gi, '').trim();

  const scores = {};
  let inGameName = null;

  // Normal path: newlines preserved
  const lines = text.split(/\r?\n/)
    .map(l => l.trim())
    .map(l => l.replace(/^\d{1,3}\s{2,}/, ''))
    .filter(Boolean);

  if (lines.length >= 2) {
    inGameName = lines[0];
    for (const line of lines.slice(1)) {
      const m = line.match(/^([\d,]+)\s+points?\s+(.+)$/i);
      if (m) {
        const pts = parseInt(m[1].replace(/,/g, ''), 10);
        const game = m[2].trim().toUpperCase();
        scores[game] = (scores[game] || 0) + pts;
      }
    }
  }

  // Fallback: Teams strips newlines, leaving everything on one line.
  // e.g. "SAM2,755 points DEADLINE DRIVE2,147 points ICON JIGSAW370 points NOTIFICATION INVADERS   ___..."
  if (Object.keys(scores).length === 0) {
    const re = /([\d,]+)\s+points?\s+([A-Z][A-Z ]+?)(?=[\d,]+\s+points?|\s{2,}|$)/gi;
    let m, firstIdx = -1;
    while ((m = re.exec(text)) !== null) {
      if (firstIdx < 0) firstIdx = m.index;
      const pts = parseInt(m[1].replace(/,/g, ''), 10);
      const game = m[2].trim().toUpperCase();
      if (game) scores[game] = (scores[game] || 0) + pts;
    }
    inGameName = firstIdx > 0 ? text.slice(0, firstIdx).trim() : 'Unknown';
  }

  if (Object.keys(scores).length === 0) return null;
  return { inGameName: inGameName || 'Unknown', scores };
}

function fmt(n) {
  return n.toLocaleString('en');
}

// Show "InGameName (Teams Display Name)" only when names differ.
// This is what disambiguates two people who both set their in-game name to e.g. "SAP".
function displayName(player) {
  if (player.inGameName && player.inGameName !== player.teamsName) {
    return `${player.inGameName} (${player.teamsName})`;
  }
  return player.teamsName;
}

class ScoreBot extends ActivityHandler {
  constructor(adapter) {
    super();
    this.adapter = adapter;
    // One session per bot instance (single meeting at a time).
    // For multi-meeting support, key sessions by conversationId.
    this.session = null;

    this.onMessage(async (context, next) => {
      const raw = context.activity.text || '';
      // Log raw HTML so we can see exactly what Teams sends
      if (raw.includes('<') || raw.includes('`')) {
        console.log('[onMessage] raw:', JSON.stringify(raw.slice(0, 500)));
      }
      // Strip @BotName mention tags and any other HTML Teams may inject
      const text = raw
        .replace(/<at>[^<]*<\/at>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n')
        .replace(/<\/div>/gi, '\n')
        .replace(/&#10;/g, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
        .trim();
      console.log('[onMessage] text:', JSON.stringify(text.slice(0, 300)));
      const lower = text.toLowerCase();

      if (lower === 'start') {
        await this.handleStart(context);
      } else if (lower === 'stop') {
        await this.handleStop(context);
      } else if (lower === 'scores' || lower === 'score') {
        await this.handleScoreCheck(context);
      } else if (lower === 'help') {
        await this.handleHelp(context);
      } else if (this.session?.active) {
        // Any other message during a live session: try to parse as a score paste
        await this.tryParsePaste(context, text);
      }

      await next();
    });
  }

  // ── Commands ────────────────────────────────────────────────────────────────

  async handleStart(context) {
    if (this.session?.active) {
      await context.sendActivity('⚠️ A session is already running. Use `stop` to end it early.');
      return;
    }

    const convRef = TurnContext.getConversationReference(context.activity);
    this.session = {
      active: true,
      convRef,
      players: new Map(),
      startTime: Date.now(),
      timerHandle: setTimeout(() => this.endSession(), DURATION_MS),
      intervalHandle: setInterval(() => this.postTimeLeft(), 30000),
    };

    await context.sendActivity(MessageFactory.text(
      'Hello Everyone, lets have some fun! 🎮\n\n' +
      '1. Open the games and play: https://samwashere.github.io/Game/\n' +
      '2. Get your score card.\n' +
      '3. Paste to this chat with @ScoreBot mention so I can count them.\n\n' +
      'You have **8 minutes** to play starting now.\n\n' +
      '**HAVE FUN** 😄'
    ));
  }

  async handleStop(context) {
    if (!this.session?.active) {
      await context.sendActivity('No active session.');
      return;
    }
    clearTimeout(this.session.timerHandle);
    clearInterval(this.session.intervalHandle);
    await this.postResults(context, false);
    this.session = null;
  }

  async handleScoreCheck(context) {
    if (!this.session?.active) {
      await context.sendActivity('No active session. Use `start` to begin.');
      return;
    }
    if (this.session.players.size === 0) {
      await context.sendActivity('No scores recorded yet.');
      return;
    }
    await this.postResults(context, true);
  }

  async handleHelp(context) {
    await context.sendActivity(MessageFactory.text(
      '**ScoreBot commands**\n\n' +
      '• `start` — begin an 8-minute scoring session\n' +
      '• `stop` — end the session and show final results\n' +
      '• `scores` — show current standings mid-session\n\n' +
      'During a session, paste your score card from the game — the bot will parse it automatically.'
    ));
  }

  // ── Score paste handler ───────────────────────────────────────────────────

  async tryParsePaste(context, text) {
    console.log('[tryParsePaste] raw text:', JSON.stringify(text.slice(0, 200)));
    const parsed = parseScorePaste(text);
    if (!parsed) {
      console.log('[tryParsePaste] parse returned null');
      return;
    }

    // aadObjectId is the Azure AD object ID — stable and unique per org.
    // Falls back to the bot-scoped from.id which is still unique per user.
    const userId = context.activity.from.aadObjectId || context.activity.from.id;
    const teamsName = context.activity.from.name || 'Unknown';

    if (!this.session.players.has(userId)) {
      this.session.players.set(userId, {
        teamsName,
        inGameName: parsed.inGameName,
        games: {},
        total: 0,
      });
    }

    const player = this.session.players.get(userId);
    player.teamsName = teamsName; // keep display name current

    // Accumulate: each paste's scores are added to running totals
    for (const [game, pts] of Object.entries(parsed.scores)) {
      player.games[game] = (player.games[game] || 0) + pts;
      player.total += pts;
    }

    console.log(`[score recorded] ${teamsName} (${parsed.inGameName}):`, parsed.scores);

    const breakdown = Object.entries(parsed.scores)
      .map(([g, p]) => `${fmt(p)} pts — ${g}`)
      .join(' · ');
    await context.sendActivity(`✅ **${teamsName}**: ${breakdown}`);
  }

  // ── Periodic time-left announcement ──────────────────────────────────────

  async postTimeLeft() {
    if (!this.session?.active) return;
    const remaining = DURATION_MS - (Date.now() - this.session.startTime);
    if (remaining <= 0) return;

    const totalSecs = Math.ceil(remaining / 1000);
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    const label = mins > 0
      ? `${mins}m ${secs > 0 ? secs + 's' : ''}`.trim()
      : `${secs}s`;

    try {
      await this.adapter.continueConversation(this.session.convRef, async (ctx) => {
        await ctx.sendActivity(`⏱️ **${label} left**`);
      });
    } catch (err) {
      console.error('[ScoreBot] postTimeLeft error:', err);
    }
  }

  // ── Timer expiry (proactive message) ─────────────────────────────────────

  async endSession() {
    if (!this.session) return;
    this.session.active = false;
    clearInterval(this.session.intervalHandle);

    try {
      await this.adapter.continueConversation(this.session.convRef, async (turnContext) => {
        await this.postResults(turnContext, false);
      });
    } catch (err) {
      console.error('[ScoreBot] endSession error:', err);
    }
    this.session = null;
  }

  // ── Results formatter ────────────────────────────────────────────────────

  async postResults(context, interim) {
    const players = [...this.session.players.values()];
    const title = interim ? 'CURRENT STANDINGS' : "TIME'S UP — FINAL RESULTS";

    if (players.length === 0) {
      await context.sendActivity(interim ? 'No scores yet.' : '⏰ Time\'s up! No scores were submitted.');
      return;
    }

    // Collect all games seen across all players
    const allGames = [...new Set(players.flatMap(p => Object.keys(p.games)))].sort();

    // Per-game winner lines
    const gameWinnerLines = allGames.map(game => {
      const contenders = players
        .filter(p => p.games[game] > 0)
        .sort((a, b) => b.games[game] - a.games[game]);
      if (!contenders.length) return null;
      const w = contenders[0];
      return `  🥇 ${game}\n     ${displayName(w).padEnd(30)} ${fmt(w.games[game]).padStart(8)} pts`;
    }).filter(Boolean);

    // Overall ranking by total
    const ranked = [...players].sort((a, b) => b.total - a.total);
    const rankLines = ranked.map((p, i) => {
      const medal = ['🥇', '🥈', '🥉'][i] ?? `${i + 1}. `;
      return `  ${medal}  ${displayName(p).padEnd(32)} ${fmt(p.total).padStart(9)} pts`;
    });

    // Build the code-block output the bot pastes into chat
    const W = 46;
    const pad = (s) => s.padEnd(W).slice(0, W);

    let out = '```\n';
    out += `╔${'═'.repeat(W + 2)}╗\n`;
    out += `║ ${pad(title)} ║\n`;
    out += `╚${'═'.repeat(W + 2)}╝\n\n`;

    out += `── GAME WINNERS ${'─'.repeat(W - 14)}\n\n`;
    out += gameWinnerLines.join('\n\n') + '\n\n';

    out += `── OVERALL RANKING ${'─'.repeat(W - 18)}\n\n`;
    out += rankLines.join('\n') + '\n';
    out += '```';

    await context.sendActivity(MessageFactory.text(out));
  }
}

module.exports = { ScoreBot };
