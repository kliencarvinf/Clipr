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
//
// How it cuts a moment out of a long stream: it asks yt-dlp for the direct media
// address (no download), and when that address is an HLS playlist it fetches the
// playlist and keeps only the handful of segments around the moment. Twitch VODs
// are served as one long playlist, so asking ffmpeg to seek in the original
// playlist makes it pull the stream from the very beginning: minutes of video,
// then a failed job. Slicing the playlist first is what makes a cut take seconds.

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
const RESOLVE_MS = 60 * 1000;
const CUT_MS = 75 * 1000;
const CONCURRENCY = 2;
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

fs.mkdirSync(DIR, { recursive: true });

let running = 0;

function sweep() {
  const now = Date.now();
  for (const name of fs.readdirSync(DIR)) {
    const file = path.join(DIR, name);
    try {
      if (now - fs.statSync(file).mtimeMs > KEEP_MS) fs.rmSync(file, { recursive: true, force: true });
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

function run(command, args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout = (stdout + chunk.toString()).slice(-200000);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    child.on("error", (cause) => {
      clearTimeout(timer);
      resolve({
        code: -1,
        stdout,
        stderr:
          cause.code === "ENOENT" ? `${command} is not installed on this server` : String(cause.message || cause),
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function lastLine(text) {
  return (
    String(text || "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .pop() || ""
  );
}

function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function absolute(address, base) {
  try {
    return new URL(address, base).href;
  } catch {
    return "";
  }
}

function mediaUrls(stdout) {
  return String(stdout || "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^https?:\/\//i.test(line));
}

// Asks yt-dlp for the direct media address of a page, without downloading it.
async function resolveSources(url) {
  const single = await run(
    "yt-dlp",
    ["--no-playlist", "--no-warnings", "--quiet", "-g", "-f", "b[height<=720]/b", url],
    RESOLVE_MS
  );
  const direct = mediaUrls(single.stdout);
  if (direct.length) return direct;

  const split = await run(
    "yt-dlp",
    [
      "--no-playlist",
      "--no-warnings",
      "--quiet",
      "-g",
      "-f",
      "bv*[height<=720][ext=mp4]+ba[ext=m4a]/bv*[height<=720]+ba/b",
      url,
    ],
    RESOLVE_MS
  );
  const pair = mediaUrls(split.stdout);
  if (pair.length) return pair;

  const reason = lastLine(split.stderr) || lastLine(single.stderr);
  throw new Error(reason ? reason.slice(0, 240) : "the link could not be read");
}

function rewriteUris(tag, base) {
  return tag.replace(/URI="([^"]+)"/g, (whole, address) => {
    const resolved = absolute(address, base);
    return resolved ? `URI="${resolved}"` : whole;
  });
}

// Keeps only the segments covering the moment, with absolute addresses so the
// small playlist can be written to disk and handed to ffmpeg.
function slicePlaylist(text, base, start, duration) {
  const lines = text.split(/\r?\n/);
  const header = [];
  const segments = [];
  let pending = [];
  let length = 0;

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      length = Number(line.slice(8).split(",")[0]) || 0;
      pending = [line];
      continue;
    }
    if (line.startsWith("#")) {
      if (pending.length) pending.push(line);
      else header.push(line);
      continue;
    }
    const address = absolute(line, base);
    if (!address) continue;
    segments.push({ duration: length, address, tags: pending });
    pending = [];
    length = 0;
  }

  if (!segments.length) return null;

  let elapsed = 0;
  let first = -1;
  for (let index = 0; index < segments.length; index += 1) {
    if (elapsed + segments[index].duration > start) {
      first = index;
      break;
    }
    elapsed += segments[index].duration;
  }
  if (first < 0) return null;

  const offset = Math.max(0, start - elapsed);
  const carried = header
    .filter((line) => /^#EXT-X-(MAP|KEY|DISCONTINUITY-SEQUENCE)/.test(line))
    .map((line) => rewriteUris(line, base));

  const out = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-TARGETDURATION:12", ...carried];

  let covered = 0;
  let last = first;
  while (last < segments.length && covered < offset + duration + 2) {
    covered += segments[last].duration;
    last += 1;
  }

  for (let index = first; index < last; index += 1) {
    const segment = segments[index];
    out.push(...segment.tags.map((line) => rewriteUris(line, base)), segment.address);
  }
  out.push("#EXT-X-ENDLIST");

  return { text: out.join("\n"), offset, segments: last - first };
}

async function fetchText(address) {
  const response = await fetch(address, { headers: { "user-agent": UA } });
  if (!response.ok) return null;
  return response.text();
}

// Turns one media address into a small local playlist that starts at the moment.
async function sliceRemote(address, start, duration, workDir) {
  let playlist = address;
  let text = await fetchText(playlist);

  // A master playlist points at the qualities: follow the first one.
  if (text && text.includes("#EXT-X-STREAM-INF")) {
    const variant = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => absolute(line, playlist))
      .filter(Boolean)[0];
    if (!variant) return null;
    playlist = variant;
    text = await fetchText(playlist);
  }

  if (!text || !text.includes("#EXTINF")) return null;

  const sliced = slicePlaylist(text, playlist, start, duration);
  if (!sliced) return null;

  const file = path.join(workDir, `slice-${crypto.randomBytes(4).toString("hex")}.m3u8`);
  fs.writeFileSync(file, sliced.text);
  return { file, offset: sliced.offset };
}

async function ffmpeg(args, out) {
  const result = await run("ffmpeg", args, CUT_MS);
  if (result.code === 0 && sizeOf(out) > 20000) return;
  throw new Error(lastLine(result.stderr) || "ffmpeg could not cut that moment");
}

async function cutSource(source, start, duration, out, workDir) {
  let input = source;
  let seek = start;

  if (/\.m3u8(\?|$)/i.test(source)) {
    const sliced = await sliceRemote(source, start, duration, workDir).catch(() => null);
    if (sliced) {
      input = sliced.file;
      seek = sliced.offset;
    }
  }

  await ffmpeg(
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-y",
      "-user_agent",
      UA,
      ...(seek > 0.2 ? ["-ss", seek.toFixed(2)] : []),
      "-i",
      input,
      "-t",
      String(duration),
      "-c",
      "copy",
      "-avoid_negative_ts",
      "make_zero",
      "-movflags",
      "+faststart",
      "-f",
      "mp4",
      out,
    ],
    out
  );
}

async function cut(url, start, duration, out, workDir) {
  const sources = await resolveSources(url);
  if (!sources.length) throw new Error("that link has no video to cut");

  if (sources.length === 1) {
    await cutSource(sources[0], start, duration, out, workDir);
    return;
  }

  const video = path.join(workDir, "video.mp4");
  const audio = path.join(workDir, "audio.m4a");
  await cutSource(sources[0], start, duration, video, workDir);
  await cutSource(sources[1], start, duration, audio, workDir);
  await ffmpeg(
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-y",
      "-i",
      video,
      "-i",
      audio,
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c",
      "copy",
      "-movflags",
      "+faststart",
      "-f",
      "mp4",
      out,
    ],
    out
  );
}

// Last resort for links the direct address route cannot handle.
function clock(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const h = String(Math.floor(s / 3600)).padStart(2, "0");
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const sec = String(s % 60).padStart(2, "0");
  return `${h}:${m}:${sec}`;
}

async function slowDownload(url, start, duration, out) {
  const result = await run(
    "yt-dlp",
    [
      "--no-playlist",
      "--no-part",
      "--no-warnings",
      "--quiet",
      "--download-sections",
      `*${clock(start)}-${clock(start + duration)}`,
      "-f",
      "bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720]/b",
      "--merge-output-format",
      "mp4",
      "-o",
      out,
      url,
    ],
    CUT_MS
  );
  if (result.code === 0 && sizeOf(out) > 20000) return;
  throw new Error(lastLine(result.stderr) || "the download failed");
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
  const workDir = fs.mkdtempSync(path.join(DIR, "job-"));

  running += 1;
  try {
    try {
      await cut(source, start, duration, out, workDir);
    } catch (fast) {
      // A platform refusing this server outright will refuse the slow route too.
      if (/not a bot|sign in to confirm|cookies|private|subscriber/i.test(fast.message || "")) throw fast;
      try {
        await slowDownload(source, start, duration, out);
      } catch {
        throw fast;
      }
    }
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
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      /* the sweep will get it */
    }
  }
});

server.listen(PORT, () => {
  console.log(`downloader listening on ${PORT}`);
});