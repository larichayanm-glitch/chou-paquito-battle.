const express = require("express");
const cors = require("cors");
const { google } = require("googleapis");

const app = express();
const PORT = process.env.PORT || 10000;
const FRONTEND_URL = "https://chou-paquito-battle-1.onrender.com";

const VOTE_COOLDOWN_MS = 5 * 60 * 1000;
const MIN_POLL_INTERVAL_MS = 45000;
const RECONNECT_INTERVAL_MS = 5 * 60 * 1000;
const OFFLINE_RETRY_MS = 60 * 1000;
const QUOTA_RETRY_MS = 60 * 60 * 1000;

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI;
const GOOGLE_REFRESH_TOKEN = process.env.GOOGLE_REFRESH_TOKEN;
const YOUTUBE_VIDEO_ID = process.env.YOUTUBE_VIDEO_ID;

app.use(cors({ origin: FRONTEND_URL }));
app.use(express.json());

function createOAuthClient() {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REDIRECT_URI) {
    throw new Error("Missing Google OAuth environment variables in Render.");
  }

  return new google.auth.OAuth2(
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URI
  );
}

app.get("/auth/google", (req, res) => {
  try {
    const auth = createOAuthClient();

    const url = auth.generateAuthUrl({
      access_type: "offline",
      prompt: "consent",
      scope: ["https://www.googleapis.com/auth/youtube.readonly"]
    });

    res.redirect(url);
  } catch (error) {
    res.status(500).send(error.message);
  }
});

app.get("/auth/google/callback", async (req, res) => {
  try {
    if (req.query.error) {
      return res.status(400).send(
        `Google authorization failed: ${req.query.error}`
      );
    }

    if (!req.query.code) {
      return res.status(400).send(
        "Google did not return an authorization code."
      );
    }

    const auth = createOAuthClient();
    const { tokens } = await auth.getToken(String(req.query.code));

    if (!tokens.refresh_token) {
      return res.status(400).send(
        "Google did not return a refresh token. Try authorization again."
      );
    }

    res.type("html").send(`<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Google authorization complete</title>
</head>
<body style="font-family:Arial,sans-serif;padding:24px;line-height:1.5">
<h2>Google authorization complete</h2>
<p>Copy this refresh token and add it to Render as GOOGLE_REFRESH_TOKEN.</p>
<textarea id="token" readonly style="width:100%;height:130px;overflow-wrap:anywhere">${tokens.refresh_token}</textarea>
<p><button onclick="document.getElementById('token').select();document.execCommand('copy')">Copy refresh token</button></p>
<p><strong>Keep this token private. Do not put it in GitHub or send it in chat.</strong></p>
</body>
</html>`);
  } catch (error) {
    console.error("Google OAuth callback error:", error.message);
    res.status(500).send("Google authorization failed.");
  }
});

let youtube = null;
let liveChatId = null;
let nextPageToken = null;

let pollingTimer = null;
let eventTimer = null;
let reconnectTimer = null;

let polling = false;
let connected = false;
let autoReconnectEnabled = true;
let lastError = "";

const voterCooldowns = new Map();

function createBattle(roundNumber = 1) {
  return {
    roundNumber,
    chouHP: 1000,
    paquitoHP: 1000,
    chouVotes: 0,
    paquitoVotes: 0,
    chouSpecials: 0,
    paquitoSpecials: 0,
    chouShield: 0,
    paquitoShield: 0,
    winner: null,
    currentEvent: "",
    recentMessages: [],
    leaderboard: [],
    lastAction: null,
    actionId: 0
  };
}

let battle = createBattle();

function getErrorCode(error) {
  return error.code || error.response?.status || 0;
}

function isQuotaExceeded(error) {
  const message = String(error.message || "").toLowerCase();

  const errors = [
    ...(error.errors || []),
    ...(error.response?.data?.error?.errors || [])
  ];

  const reason = errors[0]?.reason || "";

  return (
    reason === "quotaExceeded" ||
    message.includes("quota exceeded") ||
    message.includes("quotaexceeded")
  );
}

function stopTimers() {
  if (pollingTimer) clearTimeout(pollingTimer);
  if (eventTimer) clearInterval(eventTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);

  pollingTimer = null;
  eventTimer = null;
  reconnectTimer = null;
}

function startEvents() {
  if (eventTimer) clearInterval(eventTimer);

  eventTimer = setInterval(() => {
    if (!connected || battle.winner) return;

    const events = [
      "DOUBLE DAMAGE",
      "HEALING SURGE",
      "RAGE MODE"
    ];

    const event = events[Math.floor(Math.random() * events.length)];
    battle.currentEvent = event;

    if (event === "HEALING SURGE") {
      if (battle.chouHP < battle.paquitoHP) {
        battle.chouHP = Math.min(1000, battle.chouHP + 100);
      } else {
        battle.paquitoHP = Math.min(1000, battle.paquitoHP + 100);
      }
    }

    setTimeout(() => {
      if (battle.currentEvent === event) {
        battle.currentEvent = "";
      }
    }, 30000);

  }, 90000);
}

app.get("/", (req, res) => {
  res.send("Chou vs Paquito battle backend is running.");
});

async function connectToYouTube(videoId, accessToken, resetBattle = true) {
  if (!videoId) {
    throw new Error("YouTube video ID is required.");
  }

  let auth;

  if (GOOGLE_REFRESH_TOKEN) {
    auth = createOAuthClient();
    auth.setCredentials({
      refresh_token: GOOGLE_REFRESH_TOKEN
    });
  } else if (accessToken) {
    auth = new google.auth.OAuth2();
    auth.setCredentials({
      access_token: accessToken
    });
  } else {
    throw new Error("Google refresh token is not configured in Render.");
  }

  const newYoutube = google.youtube({
    version: "v3",
    auth
  });

  const response = await newYoutube.videos.list({
    part: ["liveStreamingDetails"],
    id: [videoId]
  });

  const newLiveChatId =
    response.data.items?.[0]?.liveStreamingDetails?.activeLiveChatId;

  if (!newLiveChatId) {
    throw new Error(
      "No active live chat found. The livestream may not be live yet."
    );
  }

  youtube = newYoutube;
  liveChatId = newLiveChatId;
  nextPageToken = null;

  if (resetBattle) {
    battle = createBattle(battle.roundNumber || 1);
    voterCooldowns.clear();
  }

  lastError = "";
  polling = true;
  connected = true;

  startEvents();
  pollChat();

  return {
    success: true,
    message: "Connected to YouTube live chat."
  };
}

function scheduleReconnect(delay = RECONNECT_INTERVAL_MS) {
  if (!autoReconnectEnabled || !GOOGLE_REFRESH_TOKEN || !YOUTUBE_VIDEO_ID) {
    return;
  }

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }

  connected = false;
  polling = false;

  if (pollingTimer) {
    clearTimeout(pollingTimer);
    pollingTimer = null;
  }

  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;

    if (!autoReconnectEnabled) return;

    try {
      console.log("Attempting to reconnect to YouTube...");

      await connectToYouTube(YOUTUBE_VIDEO_ID, null, false);

      console.log("YouTube reconnection successful.");

    } catch (error) {
      lastError = error.message;

      console.error("YouTube reconnect failed:", error.message);

      if (isQuotaExceeded(error)) {
        console.error("Quota exhausted. Retrying in 60 minutes.");
        scheduleReconnect(QUOTA_RETRY_MS);
      } else if (
        error.message.includes("No active live chat found")
      ) {
        console.log("Livestream not active. Checking again in 60 seconds.");
        scheduleReconnect(OFFLINE_RETRY_MS);
      } else {
        scheduleReconnect(RECONNECT_INTERVAL_MS);
      }
    }
  }, delay);
}

app.post("/api/connect", async (req, res) => {
  try {
    const videoId = req.body?.videoId || YOUTUBE_VIDEO_ID;
    const accessToken = req.body?.accessToken;

    autoReconnectEnabled = true;

    if (pollingTimer) clearTimeout(pollingTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);

    pollingTimer = null;
    reconnectTimer = null;
    polling = false;
    connected = false;

    const result = await connectToYouTube(videoId, accessToken, true);

    res.json(result);

  } catch (error) {
    lastError = error.message;

    console.error("YouTube connection error:", error.message);

    if (GOOGLE_REFRESH_TOKEN && YOUTUBE_VIDEO_ID) {
      if (isQuotaExceeded(error)) {
        scheduleReconnect(QUOTA_RETRY_MS);
      } else if (
        error.message.includes("No active live chat found")
      ) {
        scheduleReconnect(OFFLINE_RETRY_MS);
      } else {
        scheduleReconnect(RECONNECT_INTERVAL_MS);
      }
    }

    res.status(500).json({
      error: error.message
    });
  }
});

function applyDamage(target, amount) {
  const shieldKey = target + "Shield";
  const hpKey = target + "HP";

  const absorbed = Math.min(battle[shieldKey], amount);
  battle[shieldKey] -= absorbed;

  battle[hpKey] = Math.max(
    0,
    battle[hpKey] - (amount - absorbed)
  );
}

function damage(target, attacker) {
  if (battle.winner) return;

  const voteKey = attacker + "Votes";
  const specialKey = attacker + "Specials";

  battle[voteKey]++;

  let amount = battle.currentEvent === "DOUBLE DAMAGE" ? 10 : 5;
  let type = "attack";

  if (Math.random() < 0.08) {
    amount *= 2;
    type = "critical";
  }

  if (battle[voteKey] % 100 === 0) {
    battle[specialKey]++;
    applyDamage(target, 50);
    amount += 50;
    type = "special";
  } else {
    applyDamage(target, amount);
  }

  if (
    battle.currentEvent === "RAGE MODE" &&
    battle[voteKey] % 3 === 0
  ) {
    applyDamage(target, 10);
    amount += 10;
    type = "rage";
  }

  if (
    battle.chouHP <= 400 &&
    battle.chouShield === 0 &&
    battle.paquitoHP > battle.chouHP
  ) {
    battle.chouShield = 100;
  }

  if (
    battle.paquitoHP <= 400 &&
    battle.paquitoShield === 0 &&
    battle.chouHP > battle.paquitoHP
  ) {
    battle.paquitoShield = 100;
  }

  battle.actionId++;

  battle.lastAction = {
    id: battle.actionId,
    attacker,
    type,
    damage: amount
  };

  if (battle.chouHP <= 0) battle.winner = "PAQUITO";
  if (battle.paquitoHP <= 0) battle.winner = "CHOU";
}

function recordVote(item, command, attacker, target) {
  const userId = item.authorDetails?.channelId;
  const name = item.authorDetails?.displayName || "Viewer";

  if (!userId || battle.winner) return;

  const now = Date.now();
  const lastVote = voterCooldowns.get(userId) || 0;

  if (now - lastVote < VOTE_COOLDOWN_MS) return;

  voterCooldowns.set(userId, now);

  damage(target, attacker);

  battle.recentMessages.unshift({ name, command });
  battle.recentMessages = battle.recentMessages.slice(0, 8);

  const existing = battle.leaderboard.find(v => v.id === userId);

  if (existing) {
    existing.score++;
  } else {
    battle.leaderboard.push({
      id: userId,
      name,
      score: 1
    });
  }

  battle.leaderboard.sort((a, b) => b.score - a.score);
  battle.leaderboard = battle.leaderboard.slice(0, 10);
}

async function pollChat() {
  if (!polling || !youtube || !liveChatId) return;

  try {
    const response = await youtube.liveChatMessages.list({
      liveChatId,
      part: ["snippet", "authorDetails"],
      maxResults: 2000,
      pageToken: nextPageToken || undefined
    });

    nextPageToken = response.data.nextPageToken || null;

    for (const item of response.data.items || []) {
      const message = (
        item.snippet?.displayMessage || ""
      ).trim().toUpperCase();

      if (message === "!CHOU") {
        recordVote(item, "!CHOU", "chou", "paquito");
      } else if (message === "!PAQUITO") {
        recordVote(item, "!PAQUITO", "paquito", "chou");
      }
    }

    lastError = "";

    if (battle.winner) {
      polling = false;
      return;
    }

    const youtubeInterval =
      response.data.pollingIntervalMillis || 5000;

    const nextInterval = Math.max(
      youtubeInterval,
      MIN_POLL_INTERVAL_MS
    );

    pollingTimer = setTimeout(pollChat, nextInterval);

  } catch (error) {
    lastError = error.message;

    console.error("YouTube chat error:", error.message);

    if (isQuotaExceeded(error)) {
      console.error("Quota exhausted. Pausing for 60 minutes.");

      scheduleReconnect(QUOTA_RETRY_MS);
      return;
    }

    const code = getErrorCode(error);

    if (code === 401 || code === 403 || code === 404) {
      scheduleReconnect(RECONNECT_INTERVAL_MS);
      return;
    }

    pollingTimer = setTimeout(pollChat, MIN_POLL_INTERVAL_MS);
  }
}

function resetRound(nextRound = false) {
  const round = nextRound
    ? battle.roundNumber + 1
    : battle.roundNumber;

  battle = createBattle(round);

  if (connected && youtube && liveChatId) {
    polling = true;

    if (pollingTimer) clearTimeout(pollingTimer);

    pollingTimer = null;
    pollChat();
  }
}

app.get("/api/state", (req, res) => {
  res.json({
    ...battle,
    connected,
    error: lastError
  });
});

app.post("/api/stop", (req, res) => {
  autoReconnectEnabled = false;
  polling = false;
  connected = false;

  stopTimers();

  res.json({
    success: true,
    message: "Battle connection stopped."
  });
});

app.post("/api/reset", (req, res) => {
  resetRound(false);
  res.json({ success: true, battle });
});

app.post("/api/next-round", (req, res) => {
  resetRound(true);
  res.json({ success: true, battle });
});

app.listen(PORT, () => {
  console.log(`Battle backend listening on port ${PORT}`);

  if (GOOGLE_REFRESH_TOKEN && YOUTUBE_VIDEO_ID) {
    console.log("Automatic YouTube connection scheduled.");

    setTimeout(async () => {
      try {
        await connectToYouTube(YOUTUBE_VIDEO_ID, null, false);

        console.log("Automatic YouTube connection successful.");

      } catch (error) {
        lastError = error.message;

        console.error(
          "Initial YouTube connection failed:",
          error.message
        );

        if (isQuotaExceeded(error)) {
          scheduleReconnect(QUOTA_RETRY_MS);
        } else if (
          error.message.includes("No active live chat found")
        ) {
          scheduleReconnect(OFFLINE_RETRY_MS);
        } else {
          scheduleReconnect(RECONNECT_INTERVAL_MS);
        }
      }
    }, 5000);
  } else {
    console.log(
      "Automatic connection not configured. Check GOOGLE_REFRESH_TOKEN and YOUTUBE_VIDEO_ID."
    );
  }
});
