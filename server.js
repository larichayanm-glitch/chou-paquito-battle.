
const express = require("express");
const cors = require("cors");
const { google } = require("googleapis");

const app = express();
const PORT = process.env.PORT || 10000;
const FRONTEND_URL = "https://chou-paquito-battle-1.onrender.com";

const VOTE_COOLDOWN = 5 * 60 * 1000;

app.use(cors({ origin: FRONTEND_URL }));
app.use(express.json());

let youtube = null;
let liveChatId = null;
let nextPageToken = null;
let pollingTimer = null;
let eventTimer = null;
let polling = false;
let connected = false;
let lastError = "";

const userCooldowns = new Map();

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

function stopTimers() {
  if (pollingTimer) clearTimeout(pollingTimer);
  if (eventTimer) clearInterval(eventTimer);

  pollingTimer = null;
  eventTimer = null;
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

    const event = events[
      Math.floor(Math.random() * events.length)
    ];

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
  res.send("Chou vs Paquito backend is running.");
});

app.post("/api/connect", async (req, res) => {
  try {
    const { accessToken, videoId } = req.body;

    if (!accessToken || !videoId) {
      return res.status(400).json({
        error: "Access token and YouTube video ID are required."
      });
    }

    stopTimers();
    polling = false;
    connected = false;

    const auth = new google.auth.OAuth2();
    auth.setCredentials({ access_token: accessToken });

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
      return res.status(400).json({
        error: "No active live chat found. Make sure your livestream is live."
      });
    }

    youtube = newYoutube;
    liveChatId = newLiveChatId;
    nextPageToken = null;

    battle = createBattle(battle.roundNumber || 1);

    // New YouTube connection starts a fresh cooldown session.
    userCooldowns.clear();

    lastError = "";
    polling = true;
    connected = true;

    startEvents();
    pollChat();

    res.json({
      success: true,
      message: "Connected to YouTube live chat."
    });

  } catch (error) {
    lastError = error.message;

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

  // One comeback shield per battle for the trailing fighter.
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
  const lastVote = userCooldowns.get(userId) || 0;

  // Each viewer can vote once every five minutes.
  // The cooldown applies to both heroes and continues across rounds.
  if (now - lastVote < VOTE_COOLDOWN) return;

  userCooldowns.set(userId, now);

  damage(target, attacker);

  battle.recentMessages.unshift({ name, command });
  battle.recentMessages = battle.recentMessages.slice(0, 8);

  const existing = battle.leaderboard.find(v => v.id === userId);

  if (existing) {
    existing.score++;
    existing.name = name;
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
      maxResults: 200,
      pageToken: nextPageToken || undefined
    });

    nextPageToken = response.data.nextPageToken;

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

    pollingTimer = setTimeout(
      pollChat,
      response.data.pollingIntervalMillis || 5000
    );

  } catch (error) {
    lastError = error.message;
    console.error("YouTube chat error:", error.message);

    if (error.code === 401 || error.code === 403) {
      connected = false;
      polling = false;
      return;
    }

    pollingTimer = setTimeout(pollChat, 10000);
  }
}

function resetRound(nextRound = false) {
  const round = nextRound
    ? battle.roundNumber + 1
    : battle.roundNumber;

  // Preserve the YouTube page token and viewer cooldowns.
  // This prevents old messages from being counted again.
  battle = createBattle(round);

  if (connected && youtube && liveChatId) {
    polling = true;

    if (pollingTimer) clearTimeout(pollingTimer);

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
});
