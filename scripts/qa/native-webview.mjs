/**
 * Opt-in Windows qualification of the actual debug-built Tauri WebView.
 * No capability changes, IPC mocks, provider calls, or native dialog automation.
 * Run only on a fresh disposable Windows CI runner; debugging exposes the WebView
 * to local processes for the app's lifetime. The normal CI/release path never
 * enables this test or a debugging port.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';
import { qualifyLongForm } from './native-webview-long.mjs';
import { QA_PORT as port } from './native-webview-config.mjs';

assert.equal(process.platform, 'win32', 'Run on Windows WebView2');
assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Only use a disposable CI runner');
assert.equal(process.env.STUDIOCUT_NATIVE_QA, '1', 'Explicit native qualification opt-in required');
assert(process.env.RUNNER_TEMP && process.env.FFMPEG_PATH && process.env.FFPROBE_PATH);
const exe = path.resolve('src-tauri/target/debug/studiocut-ai.exe');
await fs.access(exe);
const root = await fs.mkdtemp(path.join(process.env.RUNNER_TEMP, 'studiocut-native-qa-'));
const outputArtifacts = path.resolve('native-qualification');
await fs.mkdir(outputArtifacts, { recursive: true });
const original = path.join(root, 'source.mp4');
const projectPath = path.join(root, 'native-qa.studiocut');
const master = path.join(root, 'master.mp4');
const title = 'Native qualification';
const fixture = {
  schemaVersion: 1, id: randomUUID(), name: title, revision: 0, createdAt: Date.now(),
  settings: { width: 1920, height: 1080, fps: 30, audioSampleRate: 48000 },
  assets: [], tracks: [], markers: [],
};
await fs.writeFile(projectPath, JSON.stringify(fixture), { flag: 'wx' });

function run(command, args) {
  const r = spawnSync(command, args, { windowsHide: true, encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, String(r.error ?? r.stderr));
  return r.stdout;
}
run(process.env.FFMPEG_PATH, [
  '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=2',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
  '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', original,
]);
const unchanged = await fs.readFile(original);
// The build-only config owns this loopback port. Fail closed if another
// process already owns it; there is no dynamic attachment to other apps.
const socket = net.createServer();
socket.listen(port, '127.0.0.1');
await once(socket, 'listening');
await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
const endpoint = `http://127.0.0.1:${port}`;
const child = spawn(exe, [], {
  windowsHide: false,
  stdio: ['ignore', 'pipe', 'pipe'],
});
const logs = [];
child.stdout?.on('data', chunk => logs.push(chunk.toString()));
child.stderr?.on('data', chunk => logs.push(chunk.toString()));
let spawnError;
child.on('error', error => { spawnError = error; });

async function until(check, timeout, label) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    assert.equal(child.exitCode, null, 'Native app exited');
    try {
      const answer = await check();
      if (answer) return answer;
    } catch (error) { last = error.cause ?? error; }
    await delay(300);
  }
  throw new Error(`${label} timed out${last ? ': ' + String(last) : ''}`);
}

let browser;
let page;
try {
  // The only CDP server allowed is the newly launched process's loopback WebView.
  await until(async () => {
    const r = await fetch(endpoint + '/json/version', { signal: AbortSignal.timeout(2000) });
    return r.ok;
  }, 90000, 'WebView2 CDP');
  const listeners = run('netstat.exe', ['-ano', '-p', 'tcp']).split(/\r?\n/).filter(line => {
    const columns = line.trim().split(/\s+/);
    return columns[0] === 'TCP' && columns[1]?.endsWith(':' + port) && columns[3] === 'LISTENING';
  });
  assert(listeners.length > 0, 'Cannot verify WebView debugging listener');
  assert(listeners.every(line => /(?:127\.0\.0\.1|\[::1\]):\d+/.test(line.trim().split(/\s+/)[1])),
    'Refusing a non-loopback debugging listener');
  browser = await chromium.connectOverCDP(endpoint, { timeout: 30000 });
  page = await until(() => browser.contexts().flatMap(c => c.pages())
    .find(p => /^https?:\/\/tauri\.localhost\//.test(p.url())), 30000, 'packaged Tauri target');
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible({ timeout: 30000 });
  await expect(page.getByText('Desktop studio', { exact: true })).toBeVisible();
  const invoke = (command, args = {}) =>
    page.evaluate(({ command, args }) => {
      if (!window.__TAURI_INTERNALS__?.invoke) throw new Error('Native IPC missing');
      return window.__TAURI_INTERNALS__.invoke(command, args);
    }, { command, args });

  // File dialogs are OS widgets and are not CDP targets. Use the real native
  // path-based commands to import from a generated fixture; no mocked response.
  let project = await invoke('open_project_path', { path: projectPath });
  assert.equal(project.id, fixture.id);
  const imported = await invoke('import_media', { paths: [original] });
  assert.deepEqual(imported.errors, []);
  project = imported.project;
  assert.equal(project.assets.length, 1);
  assert(project.assets[0].videoStream !== null && project.assets[0].audioStream !== null);
  await invoke('save_project_silent');
  await invoke('close_project', { projectId: project.id, revision: project.revision });

  // Seed only the ordinary Recent Projects list for the newly saved fixture.
  // Open/edit/save/close/reopen/export below use the real app UI and real IPC.
  await page.evaluate(({ path, name }) => localStorage.setItem(
    'studiocut.recentProjects', JSON.stringify([{ path, name, openedAt: Date.now() }])
  ), { path: projectPath, name: title });
  await page.reload({ waitUntil: 'domcontentloaded' });
  const recentButton = () => page.locator('button.project-row').filter({ hasText: title }).first();
  await recentButton().click();
  await expect(page.locator('.studio')).toBeVisible({ timeout: 30000 });
  await page.getByRole('button', { name: 'Append to timeline', exact: true }).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(2, { timeout: 30000 });
  await page.getByRole('link', { name: 'AI Director', exact: true }).click();
  const router = page.locator('details.model-router');
  await router.locator('summary').click();
  await router.getByLabel('API calls per run').selectOption('0');
  await router.getByRole('button', {name:'Check local tools'}).click();
  await expect(router.locator('.router-facts strong')).toContainText('GiB available', {timeout:15000});
  await expect(page.getByRole('button',{name:'Suggest titles & hooks'})).toBeDisabled();
  await expect(page.getByLabel(/I approve sending/)).toHaveCount(0);
  await router.getByLabel('Editing task').selectOption('assembly');
  await expect(router.getByRole('button',{name:'Review local assembly'})).toBeEnabled();
  await router.locator('summary').scrollIntoViewIfNeeded();
  await page.screenshot({path:path.join(outputArtifacts,'native-router.png')});
  await router.locator('summary').click();
  await page.getByRole('button', { name: 'Scan sequence (1)', exact: true }).click();
  await expect(page.locator('.scan-report')).toContainText('1 shot scanned', {timeout: 30000});
  await expect(page.locator('.scan-report')).not.toContainText('Unavailable');
  await page.getByRole('button', {name:'Draft assembly',exact:true}).click();
  await page.getByRole('button', {name:'Preview selected edits',exact:true}).click();
  const screening = page.getByRole('dialog',{name:'Draft screening'});
  await expect(screening).toBeVisible();
  await screening.getByLabel('Screening frame').fill('75');
  await expect(screening.locator('code').first()).toHaveText('00:00:02:15');
  await expect(screening.locator('video')).toHaveCount(1);
  await expect.poll(() => screening.locator('video').evaluate(v=>v.readyState),{timeout:15000}).toBeGreaterThanOrEqual(2);
  await page.screenshot({path:path.join(outputArtifacts,'native-draft.png')});
  await screening.getByRole('button',{name:'Close screening'}).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(2);
  await page.getByRole('link', {name:'Review',exact:true}).click();
  await expect(page.getByLabel('Sequence checks')).toContainText('Coverage gaps · 0');
  await page.getByRole('link', { name: 'Finish', exact: true }).click();
  await page.getByRole('link', { name: 'Mixer', exact: true }).click();
  const slider = page.getByRole('slider', { name: /Gain for Audio/ });
  await expect(slider).toHaveValue('0');
  // A real native audio analysis command via the visible mixer.
  await page.getByRole('button', { name: /Measure loudness/ }).click();
  await expect(page.getByText(/integrated .* LUFS/)).toBeVisible({ timeout: 30000 });
  for (let n = 0; n < 8; n++) await slider.press('ArrowLeft');
  await expect(slider).toHaveValue('-4');
  await page.getByRole('button', { name: 'Apply gain', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.file-title')).toContainText('Saved', { timeout: 30000 });
  const saved = await until(async () => {
    const candidate = JSON.parse(await fs.readFile(projectPath, 'utf8'));
    const gain = Object.values(candidate.renderSettings?.trackGains ?? {})[0];
    return candidate.tracks.length === 2 && gain === -4 ? candidate : null;
  }, 30000, 'atomic project save');
  assert.equal(saved.tracks[0].clips[0].linkId, saved.tracks[1].clips[0].linkId);
  assert(saved.tracks[0].clips[0].linkId, 'Must preserve linked audio and video');
  await page.screenshot({ path: path.join(outputArtifacts, 'native-editor.png') });
  await page.getByRole('button', { name: 'Close project session' }).click();
  await expect(page).toHaveURL(/#\/projects$/);
  await recentButton().click();
  await expect(page.locator('.timeline-clip')).toHaveCount(2);
  await page.getByRole('link', { name: 'Finish', exact: true }).click();
  await page.getByRole('link', { name: 'Mixer', exact: true }).click();
  await expect(slider).toHaveValue('-4');
  await page.screenshot({ path: path.join(outputArtifacts, 'native-reopened.png') });

  const license = await invoke('license_status');
  assert.equal(license.mode, 'dev', 'Use a debug qualification binary; do not inject a production license');
  assert.equal(license.licensed, true);
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Export your cut' })).toBeVisible();
  await page.getByLabel('Encoder', { exact: true }).selectOption('libx264');
  await page.getByLabel('Absolute output path', { exact: true }).fill(master);
  await page.getByRole('button', { name: 'Start export' }).click();
  const final = await until(async () => {
    const snapshot = await invoke('export_status', { id: null, after: null });
    if (snapshot && ['completed', 'failed', 'cancelled'].includes(snapshot.state)) return snapshot;
    return null;
  }, 180000, 'native export completion');
  assert.equal(final.state, 'completed', JSON.stringify(final));
  assert.equal(path.normalize(final.output), path.normalize(master));
  const probe = JSON.parse(run(process.env.FFPROBE_PATH, [
    '-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,duration,nb_read_frames:format=duration',
    '-of', 'json', master,
  ]));
  const picture = probe.streams.find(s => s.codec_type === 'video');
  const sound = probe.streams.find(s => s.codec_type === 'audio');
  assert(picture && sound, 'Output must include real picture and audio streams');
  assert.equal(Number(picture.nb_read_frames), 60);
  for (const stream of [picture, sound])
    assert(Math.abs(Number(stream.duration) - 2) < .1, 'Expected synchronized two-second stream');
  assert.deepEqual(await fs.readFile(original), unchanged, 'Original media was altered');
  const afterRender = JSON.parse(await fs.readFile(projectPath, 'utf8'));
  assert.deepEqual(afterRender, saved, 'Rendering must not modify project state');
  await expect(page.locator('.export-progress strong')).toContainText('completed', { timeout: 30000 });
  await page.screenshot({ path: path.join(outputArtifacts, 'native-delivered.png') });
  await fs.writeFile(path.join(outputArtifacts, 'result.json'), JSON.stringify({
    source: 'Generated test pattern and 440Hz test tone, no personal media',
    fixtureProjectId: fixture.id, savedRevision: saved.revision, exported: final, probe,
    evidence: 'debug native WebView2 + real Tauri IPC; OS dialogs were bypassed only by native path commands',
  }, null, 2));
  console.log('Native WebView2 qualification passed: import/analysis/edit/save/reopen/render.');

  // The batch must advance from the native observer even without a model or external account.
  const batchPaths = ['first.mp4','second.mp4'].map(file=>path.join(root,file));
  for (const file of batchPaths) {
    await page.getByLabel('Absolute output path',{exact:true}).fill(file);
    await page.getByRole('button',{name:'Add to queue',exact:true}).click();
  }
  const stemPath=path.join(root,'dialogue.wav');
  await page.getByText('Audio stems and subtitles',{exact:true}).click();
  const stemId=saved.tracks.find(t=>t.kind==='audio').id;
  await page.getByLabel('Stem track',{exact:true}).selectOption(stemId);
  await page.getByLabel('Stem output path',{exact:true}).fill(stemPath);
  await page.getByRole('button',{name:'Queue stem',exact:true}).click();
  await page.getByRole('button',{name:'Start queue',exact:true}).click();
  await expect(page.getByLabel('Delivery queue')).toContainText('3 queued outputs completed.',{timeout:180000});
  const batchFinal = await invoke('export_status',{id:null,after:null});
  assert.equal(batchFinal.state,'completed');
  assert.equal(path.normalize(batchFinal.output),path.normalize(stemPath));
  const stem=JSON.parse(run(process.env.FFPROBE_PATH,['-v','error','-show_streams','-of','json',stemPath]));
  assert.equal(stem.streams.length,1);
  assert.equal(stem.streams[0].codec_name,'pcm_f32le');
  assert.equal(stem.streams[0].channels,2);
  assert.equal(Number(stem.streams[0].duration_ts),96000);
  const queued = batchPaths.map(file=>JSON.parse(run(process.env.FFPROBE_PATH,[
    '-v','error','-count_frames','-show_entries','stream=codec_type,duration,nb_read_frames','-of','json',file
  ])));
  for(const info of queued) {
    assert.equal(Number(info.streams.find(s=>s.codec_type==='video').nb_read_frames),60);
    assert(Math.abs(Number(info.streams.find(s=>s.codec_type==='audio').duration)-2)<.1);
  }
  assert.deepEqual(JSON.parse(await fs.readFile(projectPath,'utf8')),saved);
  await fs.writeFile(path.join(outputArtifacts,'queue-result.json'),JSON.stringify({queued,stem},null,2));

  // The final delivery exercises the dynamic 3D scene in the same real editor.
  // Generate a moving object in the inspector over the existing picture,
  // save/reopen without flattening it, and compare composited native output
  // to the baseline output above at corresponding source frames.
  const sceneOutput = path.join(root, 'scene-master.mp4');
  await page.getByRole('button', { name: 'Close export', exact: true }).click();
  await page.getByRole('link', { name: 'Finish', exact: true }).click();
  await page.getByRole('link', { name: '3D Scene', exact: true }).click();
  const inspector = page.getByRole('region', { name: '3D scene inspector' });
  await expect(inspector).toBeVisible();
  await inspector.getByLabel('Scene name', { exact: true }).fill('Native dynamic scene');
  await inspector.getByLabel('Scene duration (frames)', { exact: true }).fill('31');
  await inspector.getByLabel('Primitive').selectOption('box');
  await inspector.getByLabel('Object color').fill('#ff2610');
  await expect(inspector.getByLabel('Transparent background')).toBeChecked();
  await inspector.getByLabel('Scene source frame', { exact: true }).fill('30');
  await expect(inspector.getByLabel('Scene source frame')).toHaveValue('30');
  await inspector.getByRole('button', { name: 'Add key at source frame', exact: true }).click();
  await inspector.getByLabel('Position X', { exact: true }).fill('2.5');
  await inspector.getByRole('button', { name: 'Create 3D scene', exact: true }).click();
  await expect(inspector.getByText('Scene created.', { exact: false })).toBeVisible({ timeout: 30000 });
  await page.getByLabel('Playhead frame').fill('0');
  await inspector.getByRole('button', { name: 'Place scene at playhead', exact: true }).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(3);
  // Newly placed picture layers may start below an existing track. Use the
  // visible layer-order control so this test really composites over the cut.
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.file-title')).toContainText('Saved', { timeout: 30000 });
  let sceneSaved = JSON.parse(await fs.readFile(projectPath, 'utf8'));
  const sceneAsset = sceneSaved.assets.find(a => a.kind === 'scene3d');
  assert(sceneAsset?.scene3d && sceneAsset.sourcePath.startsWith('scene3d:'), '3D scene must remain an editable virtual source');
  assert.equal(sceneAsset.scene3d.durationFrames, 31);
  assert.equal(sceneAsset.scene3d.objects[0].keyframes[0].frame, 30);
  const sceneTrack = sceneSaved.tracks.find(t => t.clips.some(c => c.assetId === sceneAsset.id));
  assert(sceneTrack);
  if (sceneSaved.tracks.find(t => t.kind === 'video').id !== sceneTrack.id) {
    await page.getByRole('button', { name: `Raise ${sceneTrack.name}`, exact: true }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('.file-title')).toContainText('Saved', { timeout: 30000 });
    sceneSaved = await until(async () => {
      const candidate=JSON.parse(await fs.readFile(projectPath,'utf8'));
      return candidate.tracks.find(t=>t.kind==='video').id===sceneTrack.id?candidate:null;
    }, 30000, 'saved 3D layer order');
  }
  await expect(page.getByLabel('Live 3D layer Native dynamic scene')).toBeVisible();
  await page.screenshot({ path: path.join(outputArtifacts, 'native-3d-editor.png') });
  await page.getByRole('button', { name: 'Close project session' }).click();
  await expect(page).toHaveURL(/#\/projects$/);
  await recentButton().click();
  await expect(page.locator('.timeline-clip')).toHaveCount(3);
  await page.getByLabel('Playhead frame').fill('0');
  await expect(page.getByLabel('Live 3D layer Native dynamic scene')).toBeVisible();
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Export your cut' })).toBeVisible();
  await page.getByLabel('Encoder', { exact: true }).selectOption('libx264');
  await page.getByLabel('Absolute output path', { exact: true }).fill(sceneOutput);
  await page.getByRole('button', { name: 'Start export', exact: true }).click();
  const sceneFinal = await until(async () => {
    const snapshot=await invoke('export_status',{id:null,after:null});
    if(snapshot && snapshot.id!==batchFinal.id && snapshot.id!==final.id && ['completed','failed','cancelled'].includes(snapshot.state)) return snapshot;
    // Fail immediately if preparation failed before native export started.
    const alert = await page.locator('.export-dialog [role="alert"]').first().textContent({ timeout: 500 }).catch(()=>null);
    if(alert?.trim()) throw new Error(alert);
    return null;
  }, 180000, '3D scene export completion');
  assert.equal(sceneFinal.state,'completed',JSON.stringify(sceneFinal));
  assert.equal(path.normalize(sceneFinal.output),path.normalize(sceneOutput));
  const sceneProbe = JSON.parse(run(process.env.FFPROBE_PATH, [
    '-v','error','-count_frames','-show_entries','stream=codec_type,duration,nb_read_frames:format=duration',
    '-of','json',sceneOutput,
  ]));
  assert.equal(Number(sceneProbe.streams.find(s=>s.codec_type==='video').nb_read_frames),60);
  assert(Math.abs(Number(sceneProbe.streams.find(s=>s.codec_type==='audio').duration)-2)<.1);
  function sampleFrame(file, n) {
    const proc=spawnSync(process.env.FFMPEG_PATH,
      ['-v','error','-i',file,'-vf',`select=eq(n\\,${n}),scale=96:54`,'-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','-'],
      { windowsHide:true,timeout:30000,maxBuffer:1024*1024 });
    assert.equal(proc.status,0,String(proc.error??proc.stderr));
    assert.equal(proc.stdout.length,96*54*3);
    return proc.stdout;
  }
  function diff(base,composite) {
    const changed=new Set();
    for(let i=0;i<base.length;i+=3) if(Math.max(...[0,1,2].map(k=>Math.abs(base[i+k]-composite[i+k])))>45)changed.add(i/3);
    return changed;
  }
  const changedFirst=diff(sampleFrame(master,0),sampleFrame(sceneOutput,0));
  // Frame 30 is the first source frame after the 30-frame alpha chunk.
  const changedLast=diff(sampleFrame(master,30),sampleFrame(sceneOutput,30));
  const afterEnd=diff(sampleFrame(master,40),sampleFrame(sceneOutput,40));
  assert(changedFirst.size>60&&changedLast.size>60,'Actual 3D pixels must appear over picture at both frames');
  assert(changedFirst.size<96*54*.55&&changedLast.size<96*54*.55,'Transparent background must preserve the underlying picture');
  const motion=[...changedFirst].filter(i=>!changedLast.has(i)).length+[...changedLast].filter(i=>!changedFirst.has(i)).length;
  assert(motion>60,'Foreground composition must change over the animated source frames');
  assert(afterEnd.size<96*54*.04,'After the scene ends the original picture must remain');
  assert.deepEqual(JSON.parse(await fs.readFile(projectPath,'utf8')),sceneSaved,'3D delivery must not flatten or mutate the saved scene');
  assert.deepEqual(await fs.readFile(original),unchanged);
  await expect(page.locator('.export-progress strong')).toContainText('completed',{timeout:30000});
  await page.screenshot({path:path.join(outputArtifacts,'native-3d-delivered.png')});
  await fs.writeFile(path.join(outputArtifacts,'scene-result.json'),JSON.stringify({
    sceneAssetId:sceneAsset.id,sourceFrames:31,outputFrames:60,changedFirst:changedFirst.size,
    changedLast:changedLast.size,motion,afterEnd:afterEnd.size,probe:sceneProbe,exported:sceneFinal,
    evidence:'Actual native WebView2 editable scene and same scene renderer frame stream, FFmpeg compositing, baseline comparison',
  },null,2));
  console.log('Native dynamic 3D qualification passed: editable scene, keyframes, reopen, streamed export, measured transparency and motion.');
  await page.getByRole('button',{name:'Close export',exact:true}).click();
  await page.getByRole('button',{name:'Close project session'}).click();
  await expect(page).toHaveURL(/#\/projects$/);
  await qualifyLongForm({root,run,invoke,until,outputArtifacts});
} catch (error) {
  console.error('Native journey failed:', error);
  // Useful evidence when the endpoint never opens (no DOM screenshot exists).
  const diagnostics = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-Process studiocut-ai,msedgewebview2 -ErrorAction SilentlyContinue | Select-Object Id,MainWindowHandle,Path | Format-Table -AutoSize | Out-String"
  ], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
  await fs.writeFile(path.join(outputArtifacts, 'native-startup.txt'),
    String(error.stack ?? error) + '\n' + (diagnostics.stdout ?? '')).catch(() => {});
  if (page) await page.screenshot({ path: path.join(outputArtifacts, 'native-failure.png') }).catch(() => {});
  throw error;
} finally {
  if (browser) await browser.close().catch(() => {});
  if (child.pid && child.exitCode === null)
    spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  await fs.writeFile(path.join(outputArtifacts, 'native-app.log'), logs.join('')).catch(() => {});
}
