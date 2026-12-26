// Clipper Studio downloader.
// Turns a Twitch or YouTube link plus one moment into a small mp4 the renderer
// can cut, then serves that file over https.
//
//   POST /cut   { "url": "...", "start": 4310, "duration": 30 }
//            -> { "url": "https://your-service/files/<id>.mp4" }
//   GET  /files/<id>.mp4   (supports Range requests, which the renderer needs)
//
// Needs yt-dlp and ffmpeg on the machine. The Dockerfile in this folder installs
// both, so the deploy step is one click.

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.DOWNLOADER_TOKEN || "";
const PUBLIC_URL = String(process.env.PUBLIC_URL || "").replace(/\/+$/, "");
const DIR = path.join("/tmp", "clipper-clips");
const MAX_SECONDS = 120;
const KEEP_MS = 30 * 60 * 1000;
const JOB_TIMEOUT_MS = 6 * 60 * 1000;
const CONCURRENCY = 2;

fs.mkdirSync(DIR, { recursive: true });

let running = 0;

function clock(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const h = String(Math.floor(s / 3600)).padStart(2, "0");
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const sec = String(s % 60).padStart(2, "0");
  return `${h}:${m}:${sec}`;
}

function sweep() {
  const now = Date.now();
  for (const name of fs.readdirSync(DIR)) {
    const file = path.join(DIR, name);
    try {
      if (now - fs.statSync(file).mtimeMs > KEEP_MS) fs.unlinkSync(file);
    } catch {
      /* a file another request is reading: leave it */
    }
  }
}

function baseUrl(request) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = String(request.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
  const host = String(request.headers["x-forwarded-host"] || request.headers.host || "").split(",")[0].trim();
  return `${proto}://${host}`;
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 20000) {
        reject(new Error("body too large"));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("body is not JSON"));
      }
    });
    request.on("error", reject);
  });
}

function download(url, start, duration, out) {
  return new Promise((resolve, reject) => {
    const args = [
      "--no-playlist",
      "--no-part",
      "--no-warnings",
      "--quiet",
      "--download-sections",
      `*${clock(start)}-${clock(start + duration)}`,
      "--force-keyframes-at-cuts",
      "-f",
      "bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720]/b",
      "--js-runtimes",
      "node",
      "--merge-output-format",
      "mp4",
      "-o",
      out,
      url,
    ];

    const child = spawn("yt-dlp", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), JOB_TIMEOUT_MS);

    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });

    child.on("error", (cause) => {
      clearTimeout(timer);
      reject(new Error(cause.code === "ENOENT" ? "yt-dlp is not installed on this server" : cause.message));
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && fs.existsSync(out) && fs.statSync(out).size > 20000) return resolve(out);
      const reason = stderr.split("\n").filter(Boolean).pop() || "the download failed";
      reject(new Error(reason.slice(0, 240)));
    });
  });
}

function serveFile(request, response, name) {
  const file = path.join(DIR, path.basename(name));
  if (!file.startsWith(DIR) || !fs.existsSync(file)) {
    response.writeHead(404, { "content-type": "application/json" });
    return response.end(JSON.stringify({ error: "that clip has expired" }));
  }

  const size = fs.statSync(file).size;
  const range = request.headers.range;
  const headers = {
    "content-type": "video/mp4",
    "accept-ranges": "bytes",
    "cache-control": "public, max-age=3600",
  };

  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range) || [];
    const from = match[1] ? Number(match[1]) : 0;
    const to = match[2] ? Number(match[2]) : size - 1;
    response.writeHead(206, {
      ...headers,
      "content-range": `bytes ${from}-${to}/${size}`,
      "content-length": to - from + 1,
    });
    return fs.createReadStream(file, { start: from, end: to }).pipe(response);
  }

  response.writeHead(200, { ...headers, "content-length": size });
  fs.createReadStream(file).pipe(response);
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url || "/", "http://localhost");
  sweep();

  if (request.method === "GET" && url.pathname === "/") {
    response.writeHead(200, { "content-type": "application/json" });
    return response.end(JSON.stringify({ ok: true, busy: running }));
  }

  if (request.method === "GET" && url.pathname.startsWith("/files/")) {
    return serveFile(request, response, url.pathname.slice("/files/".length));
  }

  if (request.method !== "POST" || url.pathname !== "/cut") {
    response.writeHead(404, { "content-type": "application/json" });
    return response.end(JSON.stringify({ error: "not found" }));
  }

  if (TOKEN && request.headers.authorization !== `Bearer ${TOKEN}`) {
    response.writeHead(401, { "content-type": "application/json" });
    return response.end(JSON.stringify({ error: "unauthorized" }));
  }

  if (running >= CONCURRENCY) {
    response.writeHead(429, { "content-type": "application/json" });
    return response.end(JSON.stringify({ error: "busy, try again in a moment" }));
  }

  let body;
  try {
    body = await readBody(request);
  } catch (cause) {
    response.writeHead(400, { "content-type": "application/json" });
    return response.end(JSON.stringify({ error: cause.message }));
  }

  const source = String(body.url || "");
  if (!/^https:\/\//i.test(source)) {
    response.writeHead(400, { "content-type": "application/json" });
    return response.end(JSON.stringify({ error: "url must be an https link" }));
  }

  const start = Math.max(0, Math.floor(Number(body.start) || 0));
  const duration = Math.min(MAX_SECONDS, Math.max(5, Math.round(Number(body.duration) || 30)));
  const id = crypto.randomBytes(8).toString("hex");
  const out = path.join(DIR, `${id}.mp4`);

  running += 1;
  try {
    await download(source, start, duration, out);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ url: `${baseUrl(request)}/files/${id}.mp4`, seconds: duration }));
  } catch (cause) {
    try {
      if (fs.existsSync(out)) fs.unlinkSync(out);
    } catch {
      /* nothing to clean */
    }
    response.writeHead(502, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: cause.message || "the download failed" }));
  } finally {
    running -= 1;
  }
});

server.listen(PORT, () => {
  console.log(`downloader listening on ${PORT}`);
});