
const express = require("express");
const cors = require("cors");
const { google } = require("googleapis");

const app = express();

app.use(cors({
  origin: "https://chou-paquito-battle-1.onrender.com"
}));
app.use(express.json());

const PORT = process.env.PORT || 3000;

let youtube = null;
let liveChatId = null;
let nextPageToken = null;
let pollingTimer = null;
let polling = false;

let battle = {
  chouHP: 1000,
  paquitoHP: 1000,
  chouVotes: 0,
  paquitoVotes: 0,
  winner: null,
  messages: []
};

const votedUsers = new Set();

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

    const auth = new google.auth.OAuth2();
    auth.setCredentials({ access_token: accessToken });

    youtube = google.youtube({
      version: "v3",
      auth
    });

    const response = await youtube.videos.list({
      part: ["liveStreamingDetails"],
      id: [videoId]
    });

    const details = response.data.items?.[0]?.liveStreamingDetails;
    liveChatId = details?.activeLiveChatId;

    if (!liveChatId) {
      return res.status(400).json({
        error: "No active live chat found. Check that the video is currently live."
      });
    }

    nextPageToken = null;
    votedUsers.clear();

    if (pollingTimer) clearTimeout(pollingTimer);

    polling = true;
    pollChat();

    res.json({
      success: true,
      message: "Connected to YouTube live chat."
    });

  } catch (error) {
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
      const message =
        item.snippet?.displayMessage?.trim().toUpperCase();

      const userId = item.authorDetails?.channelId;

      if (!message || !userId || votedUsers.has(userId)) continue;

      if (message === "!CHOU") {
        votedUsers.add(userId);
        battle.chouVotes++;
        damage("paquito");
      }

      if (message === "!PAQUITO") {
        votedUsers.add(userId);
        battle.paquitoVotes++;
        damage("chou");
      }
    }

    const delay = response.data.pollingIntervalMillis || 5000;
    pollingTimer = setTimeout(pollChat, delay);

  } catch (error) {
    console.error("Live chat error:", error.message);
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

  if (battle.chouHP === 0) battle.winner = "PAQUITO";
  if (battle.paquitoHP === 0) battle.winner = "CHOU";
}

app.get("/api/state", (req, res) => {
  res.json({
    ...battle,
    connected: Boolean(youtube && liveChatId)
  });
});

app.post("/api/reset", (req, res) => {
  battle = {
    chouHP: 1000,
    paquitoHP: 1000,
    chouVotes: 0,
    paquitoVotes: 0,
    winner: null,
    messages: []
  };

  votedUsers.clear();
  res.json({ success: true, battle });
});

app.listen(PORT, () => {
  console.log(`Battle backend listening on port ${PORT}`);
});
