
const express = require("express");
const cors = require("cors");
const { google } = require("googleapis");

const app = express();
const PORT = process.env.PORT || 10000;

const FRONTEND_URL = "https://chou-paquito-battle-1.onrender.com";

app.use(cors({ origin: FRONTEND_URL }));
app.use(express.json());

let youtube = null;
let liveChatId = null;
let nextPageToken = null;
let pollingTimer = null;
let polling = false;
let connected = false;
let lastError = "";

let battle = createBattle();
const votedUsers = new Set();

function createBattle() {
  return {
    chouHP: 1000,
    paquitoHP: 1000,
    chouVotes: 0,
    paquitoVotes: 0,
    winner: null
  };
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

    if (pollingTimer) clearTimeout(pollingTimer);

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

    const details = response.data.items?.[0]?.liveStreamingDetails;
    const newLiveChatId = details?.activeLiveChatId;

    if (!newLiveChatId) {
      return res.status(400).json({
        error: "No active live chat found. Make sure your YouTube livestream is currently live."
      });
    }

    youtube = newYoutube;
    liveChatId = newLiveChatId;
    nextPageToken = null;

    battle = createBattle();
    votedUsers.clear();

    lastError = "";
    polling = true;
    connected = true;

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
        item.snippet?.displayMessage ||
        item.snippet?.textMessageDetails?.messageText ||
        ""
      ).trim().toUpperCase();

      const userId = item.authorDetails?.channelId;

      if (!message || !userId || votedUsers.has(userId)) continue;
      if (battle.winner) continue;

      if (message === "!CHOU") {
        votedUsers.add(userId);
        battle.chouVotes++;
        damage("paquito");
      } else if (message === "!PAQUITO") {
        votedUsers.add(userId);
        battle.paquitoVotes++;
        damage("chou");
      }
    }

    lastError = "";

    const delay = response.data.pollingIntervalMillis || 5000;
    pollingTimer = setTimeout(pollChat, delay);

  } catch (error) {
    lastError = error.message;
    console.error("YouTube chat error:", error.message);

    if (
      error.code === 401 ||
      error.code === 403
    ) {
      connected = false;
      polling = false;
      return;
    }

    pollingTimer = setTimeout(pollChat, 10000);
  }
}

function damage(target) {
  if (battle.winner) return;

  if (target === "chou") {
    battle.chouHP = Math.max(0, battle.chouHP - 5);
  } else {
    battle.paquitoHP = Math.max(0, battle.paquitoHP - 5);
  }

  if (battle.chouHP === 0) {
    battle.winner = "PAQUITO";
  } else if (battle.paquitoHP === 0) {
    battle.winner = "CHOU";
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

  if (pollingTimer) {
    clearTimeout(pollingTimer);
    pollingTimer = null;
  }

  res.json({ success: true, message: "Battle connection stopped." });
});

app.post("/api/reset", (req, res) => {
  battle = createBattle();
  votedUsers.clear();

  res.json({
    success: true,
    battle
  });
});

app.listen(PORT, () => {
  console.log(`Battle backend listening on port ${PORT}`);
});
