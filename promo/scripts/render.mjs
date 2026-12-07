import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import ffmpegStatic from 'ffmpeg-static';
import { chromium } from 'playwright-core';

import rawTimeline from '../src/data/timeline.json' with { type: 'json' };
import { synthesizeScore } from '../src/audio/score.ts';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PROMO_DIR = resolve(__dirname, '..');
const DIST_DIR = join(PROMO_DIR, 'dist');
const OUT_DIR = join(PROMO_DIR, 'output');
const SNAP_DIR = join(OUT_DIR, 'snapshots');

const ffmpegPath = existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : ffmpegStatic;

const args = process.argv.slice(2);
const snapshotsOnly = args.includes('--snapshots-only');
const langIdx = args.indexOf('--lang');
const lang = langIdx >= 0 && args[langIdx + 1] === 'en' ? 'en' : 'zh';
const fpsIdx = args.indexOf('--fps');
const fps = fpsIdx >= 0 ? Math.max(24, Number(args[fpsIdx + 1]) || 60) : 60;
const workersIdx = args.indexOf('--workers');
const numWorkers = workersIdx >= 0 ? Math.max(1, Math.min(8, Number(args[workersIdx + 1]) || 4)) : 4;
const width = 1920;
const height = 1080;

const DURATION = rawTimeline.duration;
const CUES = rawTimeline.cues;
const BEATS = {
  chaosSlice: 10.65,
  ringReveal: 11.15,
  allApisStart: rawTimeline.acts[1].start,
  subsStart: rawTimeline.acts[2].start,
  subsSnap: 35.95,
  capsStart: rawTimeline.acts[3].start,
  capSlam: 49.65,
  dialectsStart: rawTimeline.acts[4].start,
  marketStart: rawTimeline.acts[5].start,
  marketCompare: 74.15,
  trustStart: rawTimeline.acts[6].start,
  attestLock: 88.2,
  finaleStart: 89.75,
};

const SNAPSHOT_TIMES = [
  { name: '01_chaos', t: 6.2 },
  { name: '02_slice', t: 10.85 },
  { name: '03_hero_reveal', t: 13.8 },
  { name: '04_all_apis', t: 25.4 },
  { name: '05_subs_snap', t: 38.6 },
  { name: '06_cap_rising', t: 48.1 },
  { name: '07_cap_slam_429', t: 50.4 },
  { name: '08_dialects', t: 61.5 },
  { name: '09_p2p_market', t: 71.2 },
  { name: '10_zero_markup', t: 77.6 },
  { name: '11_zdr_attest', t: 88.6 },
  { name: '12_finale', t: 95.2 },
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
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
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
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

function formatSrtTime(sec) {
  const msTotal = Math.max(0, Math.round(sec * 1000));
  const hrs = Math.floor(msTotal / 3600000);
  const mins = Math.floor((msTotal % 3600000) / 60000);
  const secs = Math.floor((msTotal % 60000) / 1000);
  const ms = msTotal % 1000;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function writeSrtFiles() {
  const enLines = [];
  const zhLines = [];
  CUES.forEach((cue, idx) => {
    const span = `${formatSrtTime(cue.start)} --> ${formatSrtTime(cue.end)}`;
    enLines.push(`${idx + 1}\n${span}\n${cue.en}\n`);
    zhLines.push(`${idx + 1}\n${span}\n${cue.zh}\n`);
  });
  const enSrt = join(OUT_DIR, 'norm-promo.en.srt');
  const zhSrt = join(OUT_DIR, 'norm-promo.zh.srt');
  writeFileSync(enSrt, enLines.join('\n'), 'utf8');
  writeFileSync(zhSrt, zhLines.join('\n'), 'utf8');
  return { enSrt, zhSrt };
}

function runProcess(cmd, cmdArgs) {
  return new Promise((resolveDone, rejectDone) => {
    const p = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let errBuf = '';
    p.stderr.on('data', (d) => {
      errBuf += d.toString();
    });
    p.on('error', rejectDone);
    p.on('close', (code) => {
      if (code === 0) resolveDone(errBuf);
      else rejectDone(new Error(`${cmd} exited ${code}:\n${errBuf.slice(-1200)}`));
    });
  });
}

async function launchBrowserPage(executablePath, url) {
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: [
      '--use-gl=angle',
      '--use-angle=metal',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--no-sandbox',
      `--window-size=${width},${height}`,
    ],
  });
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => Boolean(window.__NORM_PROMO__));
  await page.evaluate(({ w, h }) => window.__NORM_PROMO__.resize(w, h, 1), { w: width, h: height });
  const cdp = await context.newCDPSession(page);
  return { browser, page, cdp };
}

async function renderSegment(executablePath, url, segIdx, startFrame, endFrame, outPath) {
  const { browser, page, cdp } = await launchBrowserPage(executablePath, url);
  try {
    const ff = spawn(
      ffmpegPath,
      [
        '-y',
        '-f',
        'image2pipe',
        '-vcodec',
        'png',
        '-r',
        String(fps),
        '-i',
        'pipe:0',
        '-c:v',
        'libx264',
        '-preset',
        'medium',
        '-crf',
        '15',
        '-pix_fmt',
        'yuv420p',
        outPath,
      ],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );

    let ffErr = '';
    ff.stderr.on('data', (d) => {
      ffErr += d.toString();
    });

    const ffDone = new Promise((resolveDone, rejectDone) => {
      ff.on('error', rejectDone);
      ff.on('close', (code) => {
        if (code === 0) resolveDone();
        else rejectDone(new Error(`seg ${segIdx} ffmpeg exited ${code}: ${ffErr.slice(-600)}`));
      });
    });

    const count = endFrame - startFrame;
    const t0 = Date.now();
    for (let f = startFrame; f < endFrame; f++) {
      const t = f / fps;
      await page.evaluate((sec) => window.__NORM_PROMO__.seek(sec), t);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
      const buf = Buffer.from(data, 'base64');
      if (!ff.stdin.write(buf)) {
        await new Promise((r) => ff.stdin.once('drain', r));
      }
      const done = f - startFrame + 1;
      if (done % (fps * 4) === 0 || done === count) {
        const pct = ((done / count) * 100).toFixed(0);
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`  [worker ${segIdx}] ${pct}% (${done}/${count} frames, ${elapsed}s)`);
      }
    }

    ff.stdin.end();
    await ffDone;
  } finally {
    await browser.close();
  }
}

async function main() {
  if (!existsSync(join(DIST_DIR, 'index.html'))) {
    throw new Error('dist/ not built yet. Run `pnpm build` first.');
  }
  mkdirSync(OUT_DIR, { recursive: true });
  mkdirSync(SNAP_DIR, { recursive: true });

  const executablePath = findChromiumExecutable();
  const { server, port } = await startStaticServer(DIST_DIR);
  const url = `http://127.0.0.1:${port}/?capture=1&lang=${lang}`;

  try {
    console.log(`Capturing ${SNAPSHOT_TIMES.length} keyframe snapshots (lang=${lang})...`);
    const { browser, page } = await launchBrowserPage(executablePath, url);
    try {
      for (const snap of SNAPSHOT_TIMES) {
        await page.evaluate((sec) => window.__NORM_PROMO__.seek(sec), snap.t);
        const outFile = join(SNAP_DIR, `${snap.name}_${lang}.png`);
        await page.screenshot({ path: outFile });
        console.log(`  saved ${outFile} (t=${snap.t}s)`);
      }
    } finally {
      await browser.close();
    }

    if (snapshotsOnly) {
      console.log('Snapshots complete.');
      return;
    }

    // 1. Synthesize score WAV & mix with English VO (if available) + loudnorm -16 LUFS
    console.log('Synthesizing ducked 48kHz stereo soundtrack & Foley...');
    const pcm = synthesizeScore(DURATION, 48000, CUES, BEATS);
    const scoreWavPath = join(OUT_DIR, `score-${lang}.wav`);
    writeFileSync(scoreWavPath, encodeWav16Stereo(pcm));

    const voWav = join(OUT_DIR, 'narration.wav');
    const voMp3 = join(PROMO_DIR, 'public', 'audio', 'narration.mp3');
    const voSource = existsSync(voWav) ? voWav : existsSync(voMp3) ? voMp3 : null;
    const masterAudioPath = join(OUT_DIR, `master-audio-${lang}.m4a`);

    if (voSource) {
      console.log(`Mixing soundtrack + English VO (${voSource}) -> loudnorm -16 LUFS...`);
      await runProcess(ffmpegPath, [
        '-y',
        '-i',
        scoreWavPath,
        '-i',
        voSource,
        '-filter_complex',
        '[0:a]volume=0.52[bgm];[1:a]pan=stereo|c0=c0|c1=c0,volume=1.18[vo];[bgm][vo]amix=inputs=2:duration=longest:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11[out]',
        '-map',
        '[out]',
        '-c:a',
        'aac',
        '-b:a',
        '256k',
        '-ar',
        '48000',
        masterAudioPath,
      ]);
    } else {
      console.warn('No narration.wav/mp3 found; mastering score only.');
      await runProcess(ffmpegPath, [
        '-y',
        '-i',
        scoreWavPath,
        '-af',
        'loudnorm=I=-16:TP=-1.5:LRA=11',
        '-c:a',
        'aac',
        '-b:a',
        '256k',
        '-ar',
        '48000',
        masterAudioPath,
      ]);
    }

    // 2. Export SRT bilingual subtitle files
    const { enSrt, zhSrt } = writeSrtFiles();

    // 3. Parallel multi-worker WebGL frame capture
    const totalFrames = Math.ceil(DURATION * fps);
    const segDir = join(OUT_DIR, 'segments');
    mkdirSync(segDir, { recursive: true });
    console.log(`Rendering ${totalFrames} frames @ ${width}x${height} ${fps}fps across ${numWorkers} parallel workers...`);

    const segTasks = [];
    const segPaths = [];
    const framesPerWorker = Math.ceil(totalFrames / numWorkers);
    for (let w = 0; w < numWorkers; w++) {
      const s = w * framesPerWorker;
      const e = Math.min(totalFrames, s + framesPerWorker);
      if (s >= e) break;
      const segPath = join(segDir, `seg_${w}.mp4`);
      segPaths.push(segPath);
      segTasks.push(renderSegment(executablePath, url, w, s, e, segPath));
    }

    const renderT0 = Date.now();
    await Promise.all(segTasks);
    console.log(`All ${segPaths.length} video segments rendered in ${((Date.now() - renderT0) / 1000).toFixed(1)}s.`);

    // 4. Concatenate segments + mux mastered audio + embed zh/en soft subtitle tracks
    const concatList = join(segDir, 'concat.txt');
    writeFileSync(concatList, segPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'));

    const finalMp4 = join(OUT_DIR, `norm-promo-${lang}.mp4`);
    console.log(`Muxing final MP4 with audio & bilingual soft subtitle tracks -> ${finalMp4}`);
    await runProcess(ffmpegPath, [
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      concatList,
      '-i',
      masterAudioPath,
      '-i',
      zhSrt,
      '-i',
      enSrt,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-map',
      '2:0',
      '-map',
      '3:0',
      '-c:v',
      'copy',
      '-c:a',
      'copy',
      '-c:s',
      'mov_text',
      '-metadata:s:s:0',
      'language=zho',
      '-metadata:s:s:0',
      'title=中文',
      '-metadata:s:s:1',
      'language=eng',
      '-metadata:s:s:1',
      'title=English',
      '-movflags',
      '+faststart',
      finalMp4,
    ]);

    rmSync(segDir, { recursive: true, force: true });
    console.log(`DONE! Final video exported: ${finalMp4}`);
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
