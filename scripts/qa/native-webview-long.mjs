import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';

// A repeatable duration and segmentation check on native IPC. Source clips
// are deliberately small so a hosted runner can generate them on every push.
export async function qualifyLongForm({ root, run, invoke, until, outputArtifacts }) {
  const file = path.join(root, 'long-form.studiocut');
  const output = path.join(root, 'long-review.mp4');
  const fps = 24,
    seconds = 20,
    shots = 65;
  const seed = {
    schemaVersion: 1,
    id: randomUUID(),
    name: 'Long-form review',
    revision: 0,
    createdAt: Date.now(),
    settings: { width: 1080, height: 1080, fps, audioSampleRate: 48000 },
    assets: [],
    tracks: [],
    markers: [],
  };
  await fs.writeFile(file, JSON.stringify(seed), { flag: 'wx' });
  await invoke('open_project_path', { path: file });
  const paths = ['red', 'blue'].map((color) => {
    const source = path.join(root, color + '.mov');
    run(process.env.FFMPEG_PATH, [
      '-v',
      'error',
      '-nostdin',
      '-f',
      'lavfi',
      '-i',
      'color=c=' + color + ':s=64x64:r=24:d=21',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=21',
      '-c:v',
      'libx264',
      '-threads',
      '1',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'pcm_s16le',
      '-shortest',
      source,
    ]);
    return source;
  });
  const originals = await Promise.all(paths.map((f) => fs.readFile(f)));
  const { project, errors } = await invoke('import_media', { paths });
  assert.deepEqual(errors, []);
  const ids = ['red.mov', 'blue.mov'].map((name) => project.assets.find((a) => a.name === name).id);
  const links = Array.from({ length: shots }, () => randomUUID());
  const tracks = ['video', 'audio'].map((kind) => ({
    kind,
    id: randomUUID(),
    name: kind,
    locked: false,
    muted: false,
    solo: false,
    clips: links.map((linkId, i) => ({
      id: randomUUID(),
      assetId: ids[i % 2],
      linkId,
      start: i * seconds * fps,
      duration: seconds * fps,
      sourceIn: 0,
      caption: null,
      effects: null,
    })),
  }));
  const edited = await invoke('edit_timeline', { projectId: project.id, revision: project.revision, tracks });
  await invoke('save_project_silent');
  await invoke('close_project', { projectId: edited.id, revision: edited.revision });
  const reopened = await invoke('open_project_path', { path: file });
  assert.deepEqual(reopened.tracks, edited.tracks);
  const saved = await fs.readFile(file);
  const started = Date.now();
  const job = await invoke('export_start', {
    projectId: reopened.id,
    revision: reopened.revision,
    output,
    settings: {
      height: 360,
      aspect: 'square',
      fill: 'fit',
      fps,
      container: 'mp4',
      encoder: 'libx264',
      useProxy: false,
    },
  });
  let bucket = -1;
  const result = await until(
    async () => {
      const status = await invoke('export_status', { id: job.id, after: null });
      if (status?.id !== job.id) return null;
      if (Math.floor(status.progress * 10) > bucket) {
        bucket = Math.floor(status.progress * 10);
        console.log('Long-form render', status.state, Math.round(status.progress * 100) + '%');
      }
      return ['completed', 'failed', 'cancelled'].includes(status.state) ? status : null;
    },
    25 * 60 * 1000,
    '21 min 40 s native review export',
  );
  assert.equal(result.state, 'completed', JSON.stringify(result));
  const renderMs = Date.now() - started;
  const probe = JSON.parse(
    run(process.env.FFPROBE_PATH, [
      '-v',
      'error',
      '-count_frames',
      '-show_entries',
      'stream=codec_type,width,height,duration,nb_read_frames',
      '-of',
      'json',
      output,
    ]),
  );
  const video = probe.streams.find((s) => s.codec_type === 'video');
  assert.equal(video.height, 360);
  assert.equal(video.width, 360);
  assert.equal(Number(video.nb_read_frames), fps * seconds * shots);
  const audio = probe.streams.find((s) => s.codec_type === 'audio');
  for (const stream of [video, audio]) assert(Math.abs(Number(stream.duration) - seconds * shots) < 0.1);
  function sample(at, args) {
    const r = spawnSync(
      process.env.FFMPEG_PATH,
      ['-v', 'error', '-nostdin', '-ss', String(at), '-i', output, ...args, 'pipe:1'],
      { windowsHide: true, timeout: 30000 },
    );
    assert.equal(r.status, 0, String(r.error ?? r.stderr));
    return r.stdout;
  }
  // The 32-entry target partitions this linked timeline every 16 shots.
  const checks = [];
  for (const boundary of [320, 640, 960, 1280]) {
    for (const delta of [-0.25, 0.25]) {
      const rgb = sample(boundary + delta, [
        '-an',
        '-frames:v',
        '1',
        '-vf',
        'scale=1:1',
        '-pix_fmt',
        'rgb24',
        '-f',
        'rawvideo',
      ]);
      assert.equal(rgb.length, 3);
      assert(
        delta < 0 ? rgb[2] > 200 && rgb[0] < 40 : rgb[0] > 200 && rgb[2] < 40,
        'Unexpected picture across range',
      );
    }
    const pcm = sample(boundary - 0.1, ['-vn', '-t', '0.2', '-ac', '1', '-ar', '48000', '-f', 'f32le']);
    assert.equal(pcm.length, 9600 * 4);
    let quietest = Infinity;
    for (let i = 0; i < 9600; i += 480) {
      let power = 0;
      for (let j = 0; j < 480; j++) power += pcm.readFloatLE(4 * (i + j)) ** 2;
      quietest = Math.min(quietest, Math.sqrt(power / 480));
    }
    assert(quietest > 0.02, 'Audio dropout around section boundary');
    checks.push({ boundary, quietest });
  }
  assert.deepEqual(await fs.readFile(file), saved);
  for (const [i, source] of paths.entries()) assert.deepEqual(await fs.readFile(source), originals[i]);
  await fs.writeFile(
    path.join(outputArtifacts, 'long-result.json'),
    JSON.stringify(
      {
        evidence: 'Generated alternating red and blue clips with test tone. 360p native review copy.',
        activeClips: shots * 2,
        seconds: seconds * shots,
        renderMs,
        checks,
        probe,
        result,
      },
      null,
      2,
    ),
  );
  console.log('Long-form qualification passed', renderMs, 'ms');
}
