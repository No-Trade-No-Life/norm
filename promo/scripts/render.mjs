import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import ffmpegPath from 'ffmpeg-static';
import { chromium } from 'playwright-core';

import { synthesizeScore } from '../src/audio/score.ts';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PROMO_DIR = resolve(__dirname, '..');
const DIST_DIR = join(PROMO_DIR, 'dist');
const OUT_DIR = join(PROMO_DIR, 'output');
const SNAP_DIR = join(OUT_DIR, 'snapshots');

const args = process.argv.slice(2);
const snapshotsOnly = args.includes('--snapshots-only');
const langIdx = args.indexOf('--lang');
const lang = langIdx >= 0 && args[langIdx + 1] === 'en' ? 'en' : 'zh';
const fpsIdx = args.indexOf('--fps');
const fps = fpsIdx >= 0 ? Math.max(24, Number(args[fpsIdx + 1]) || 60) : 60;
const width = 1920;
const height = 1080;

const SNAPSHOT_TIMES = [
  { name: '01_blackbox', t: 2.6 },
  { name: '02_shatter', t: 5.55 },
  { name: '03_reveal', t: 11.4 },
  { name: '04_identity', t: 19.6 },
  { name: '05_dialects', t: 28.8 },
  { name: '06_p2p_market', t: 38.4 },
  { name: '07_zdr_tunnel', t: 45.8 },
  { name: '08_economics', t: 52.4 },
  { name: '09_attestation', t: 56.6 },
  { name: '10_finale', t: 62.4 },
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
};

function findChromiumExecutable() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const cacheDir = join(homedir(), 'Library', 'Caches', 'ms-playwright');
  if (existsSync(cacheDir)) {
    const dirs = readdirSync(cacheDir)
      .filter((d) => d.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const d of dirs) {
      for (const arch of ['chrome-mac-arm64', 'chrome-mac-x64']) {
        const candidate = join(
          cacheDir,
          d,
          arch,
          'Google Chrome for Testing.app',
          'Contents',
          'MacOS',
          'Google Chrome for Testing',
        );
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (existsSync(macChrome)) return macChrome;
  throw new Error('Could not find Chromium or Chrome executable. Set CHROME_PATH.');
}

function startStaticServer(rootDir) {
  return new Promise((resolveServer) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const fullPath = join(rootDir, rel);
      if (!existsSync(fullPath)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[extname(fullPath)] || 'application/octet-stream' });
      res.end(readFileSync(fullPath));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveServer({ server, port: addr.port });
    });
  });
}

function encodeWav16Stereo(pcm) {
  const numSamples = pcm.left.length;
  const dataSize = numSamples * 4;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(pcm.sampleRate, 24);
  buf.writeUInt32LE(pcm.sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const l = Math.max(-1, Math.min(1, pcm.left[i]));
    const r = Math.max(-1, Math.min(1, pcm.right[i]));
    buf.writeInt16LE(Math.round(l * 32767), offset);
    buf.writeInt16LE(Math.round(r * 32767), offset + 2);
    offset += 4;
  }
  return buf;
}

async function main() {
  if (!existsSync(join(DIST_DIR, 'index.html'))) {
    throw new Error('promo/dist not found. Run `pnpm build` inside promo/ first.');
  }
  mkdirSync(OUT_DIR, { recursive: true });
  mkdirSync(SNAP_DIR, { recursive: true });

  const { server, port } = await startStaticServer(DIST_DIR);
  const executablePath = findChromiumExecutable();

  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: [
      '--use-gl=angle',
      '--use-angle=metal',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--disable-gpu-sandbox',
      `--window-size=${width},${height}`,
      '--hide-scrollbars',
    ],
  });

  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    page.on('pageerror', (err) => console.error('[pageerror]', err));

    await page.goto(`http://127.0.0.1:${port}/?capture=1&lang=${lang}`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(window.__NORM_PROMO__));
    await page.evaluate(({ w, h }) => window.__NORM_PROMO__.resize(w, h, 1), { w: width, h: height });

    const cdp = await page.context().newCDPSession(page);

    if (snapshotsOnly) {
      for (const snap of SNAPSHOT_TIMES) {
        await page.evaluate((t) => window.__NORM_PROMO__.seek(t), snap.t);
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
        const outPath = join(SNAP_DIR, `${snap.name}.png`);
        writeFileSync(outPath, Buffer.from(data, 'base64'));
        console.log(`Captured ${outPath} (t=${snap.t}s)`);
      }
      return;
    }

    const duration = await page.evaluate(() => window.__NORM_PROMO__.duration);
    const totalFrames = Math.round(duration * fps);
    const wavPath = join(OUT_DIR, `score-${lang}.wav`);
    const mp4Path = join(OUT_DIR, `norm-promo-1080p-${lang}.mp4`);

    console.log(`Synthesizing ${duration}s 48kHz stereo score...`);
    const pcm = synthesizeScore(duration, 48000);
    writeFileSync(wavPath, encodeWav16Stereo(pcm));

    console.log(`Rendering ${totalFrames} frames (${width}x${height} @ ${fps}fps) -> ${mp4Path}`);
    const ff = spawn(
      ffmpegPath,
      [
        '-y',
        '-f',
        'image2pipe',
        '-vcodec',
        'png',
        '-framerate',
        String(fps),
        '-i',
        'pipe:0',
        '-i',
        wavPath,
        '-c:v',
        'libx264',
        '-preset',
        'medium',
        '-crf',
        '15',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '256k',
        '-movflags',
        '+faststart',
        '-shortest',
        mp4Path,
      ],
      { stdio: ['pipe', 'inherit', 'inherit'] },
    );

    const ffDone = new Promise((resolveDone, rejectDone) => {
      ff.on('error', rejectDone);
      ff.on('close', (code) => {
        if (code === 0) resolveDone();
        else rejectDone(new Error(`ffmpeg exited with code ${code}`));
      });
    });

    const t0 = Date.now();
    for (let f = 0; f < totalFrames; f++) {
      const t = f / fps;
      await page.evaluate((sec) => window.__NORM_PROMO__.seek(sec), t);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
      const buf = Buffer.from(data, 'base64');
      if (!ff.stdin.write(buf)) {
        await new Promise((r) => ff.stdin.once('drain', r));
      }
      if (f % (fps * 4) === 0 || f === totalFrames - 1) {
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        const pct = (((f + 1) / totalFrames) * 100).toFixed(1);
        console.log(`  [${pct}%] frame ${f + 1}/${totalFrames} (t=${t.toFixed(2)}s, ${elapsed}s elapsed)`);
      }
    }

    ff.stdin.end();
    await ffDone;
    console.log(`Done! Exported: ${mp4Path}`);
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
