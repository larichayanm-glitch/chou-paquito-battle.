const express = require("express");
const cors = require("cors");
const { google } = require("googleapis");
const crypto = require("crypto");

const app = express();
app.use(cors({
  origin: process.env.FRONTEND_URL || "https://chou-paquito-battle-1.onrender.com"
}));
app.use(express.json());

const PORT = process.env.PORT || 3000;
const CLIENT_ID = "833685924332-t7fnojd5ps29h0s8tplqs7pjlunepk9j.apps.googleusercontent.com";
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const REDIRECT_URI = process.env.REDIRECT_URI;

const oauth = new google.auth.OAuth2(
  CLIENT_ID,
  CLIENT_SECRET,
  REDIRECT_URI
);

const youtube = google.youtube({ version: "v3", auth: oauth });

let oauthState = null;
let liveChatId = null;
let pageToken = null;
let pollTimer = null;
let running = false;
let seenMessages = new Set();
let seenVoters = new Set();

let battle = {
  chouHP: 1000,
  paquitoHP: 1000,
  chouVotes: 0,
  paquitoVotes: 0,
  winner: null
};

app.get("/", (req, res) => {
  res.send("Chou vs Paquito backend is running.");
});

app.get("/auth", (req, res) => {
  if (!CLIENT_SECRET || !REDIRECT_URI) {
    return res.status(500).send("Backend OAuth settings are missing.");
  }

  oauthState = crypto.randomBytes(24).toString("hex");

  const url = oauth.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: ["https://www.googleapis.com/auth/youtube.readonly"],
    state: oauthState
  });

  res.redirect(url);
});

app.get("/oauth2callback", async (req, res) => {
  try {
    if (req.query.state !== oauthState) {
      return res.status(400).send("Authorization state did not match.");
    }

    const { tokens } = await oauth.getToken(req.query.code);
    oauth.setCredentials(tokens);
    oauthState = null;

    if (tokens.refresh_token) {
      res.send(
        "<h2>YouTube authorization successful</h2>" +
        "<p>Copy this refresh token and save it privately in Render as YOUTUBE_REFRESH_TOKEN.</p>" +
        "<textarea style='width:95%;height:120px'>" +
        tokens.refresh_token +
        "</textarea>"
      );
    } else {
      res.send("Authorized, but Google did not return a refresh token. We may need to reconnect.");
    }
  } catch (error) {
    console.error(error);
    res.status(500).send("YouTube authorization failed. Check the backend logs.");
  }
});

async function findLiveChat() {
  const result = await youtube.liveBroadcasts.list({
    part: ["snippet"],
    broadcastStatus: "active",
    mine: true,
    maxResults: 5
  });

  const broadcast = (result.data.items || []).find(
    item => item.snippet && item.snippet.liveChatId
  );

  if (!broadcast) {
    throw new Error("No active YouTube livestream with live chat was found.");
  }

  return broadcast.snippet.liveChatId;
}

function applyVote(message) {
  const author = message.authorDetails?.channelId;
  const text = (message.snippet?.textMessageDetails?.messageText || "")
    .trim()
    .toUpperCase();

  if (!author || seenVoters.has(author)) return;

  if (text === "!CHOU") {
    seenVoters.add(author);
    battle.chouVotes++;

    if (battle.chouVotes % 10 === 0) {
      battle.paquitoHP = Math.max(0, battle.paquitoHP - 50);
    }
  } else if (text === "!PAQUITO") {
    seenVoters.add(author);
    battle.paquitoVotes++;

    if (battle.paquitoVotes % 10 === 0) {
      battle.chouHP = Math.max(0, battle.chouHP - 50);
    }
  }

  if (battle.chouHP === 0) battle.winner = "PAQUITO";
  if (battle.paquitoHP === 0) battle.winner = "CHOU";
}

async function pollChat() {
  if (!running || !liveChatId) return;

  try {
    const result = await youtube.liveChatMessages.list({
      liveChatId,
      part: ["snippet", "authorDetails"],
      maxResults: 200,
      pageToken: pageToken || undefined
    });

    for (const message of result.data.items || []) {
      if (seenMessages.has(message.id)) continue;
      seenMessages.add(message.id);
      applyVote(message);
    }

    pageToken = result.data.nextPageToken || pageToken;

    const delay = Math.max(
      5000,
      Number(result.data.pollingIntervalMillis || 5000)
    );

    pollTimer = setTimeout(pollChat, delay);
  } catch (error) {
    console.error("Chat polling error:", error.message);
    pollTimer = setTimeout(pollChat, 10000);
  }
}

app.post("/api/start", async (req, res) => {
  try {
    if (!oauth.credentials.refresh_token) {
      if (process.env.YOUTUBE_REFRESH_TOKEN) {
        oauth.setCredentials({
          refresh_token: process.env.YOUTUBE_REFRESH_TOKEN
        });
      } else {
        return res.status(401).json({
          error: "Connect your YouTube account first using /auth."
        });
      }
    }

    if (running) {
      return res.json({ message: "Battle chat is already running." });
    }

    liveChatId = await findLiveChat();
    pageToken = null;
    running = true;
    pollChat();

    res.json({ message: "YouTube live chat connected." });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
});

app.post("/api/stop", (req, res) => {
  running = false;
  clearTimeout(pollTimer);
  res.json({ message: "Chat polling stopped." });
});

app.get("/api/status", (req, res) => {
  res.json({
    running,
    ...battle
  });
});

app.listen(PORT, () => {
  console.log(`Battle backend listening on port ${PORT}`);
});
