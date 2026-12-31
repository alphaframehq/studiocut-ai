import { test, expect } from '@playwright/test';
import { compileEdl, summarize, type Edl, type Operation } from '../src/edl';
import type { Project } from '../src/project';

const id = (n: number) => '123e4567-e89b-42d3-a456-42661417400' + n;
const project = (): Project => ({
  id: id(0), schemaVersion: 5, name: 'Finishing test', createdAt: 1, revision: 3,
  settings: { width: 1920, height: 1080, fps: 25, audioSampleRate: 48000 }, markers: [],
  assets: [{ id: id(1), sourcePath: '/fixture.mov', name: 'Fixture', kind: 'video', duration: 4, width: 1920, height: 1080, fps: 25, sizeBytes: 100, modifiedNs: '1', videoStream: 0, audioStream: 1, videoCodec: 'h264', audioCodec: 'aac', channels: 2, sampleRate: 48000, createdAt: 1, bin: '' }],
  tracks: [
    { id: id(2), name: 'Picture', kind: 'video', muted: false, solo: false, locked: false, clips: [{ id: id(3), assetId: id(1), linkId: id(6), start: 0, sourceIn: 0, duration: 75, effects: { zoom: [], lut: 'warm', duck: [] } }] },
    { id: id(4), name: 'Sound', kind: 'audio', muted: false, solo: false, locked: false, clips: [{ id: id(5), assetId: id(1), linkId: id(6), start: 0, sourceIn: 0, duration: 75 }] },
  ],
});
const edl = (p: Project, operations: Operation[]): Edl => ({ version: 1, projectId: p.id, baseRevision: p.revision, summary: 'Film finish', operations });
const grade: Operation = { type: 'grade', clipId: id(3), brightness: 0.1, contrast: 1.2, saturation: 0.8, balance: [0.1, 0, -0.1] };
const transform: Operation = { type: 'transform', clipId: id(3), keys: [{ frame: 0, scale: 1.2, x: 0.1, y: 0, opacity: 0.6 }] };
const audio: Operation = { type: 'audioFinish', clipId: id(5), denoise: true, level: true, role: 'voice', autoDuck: false, gain: 0.8 };

test('AI finishing actions compile into real editable v6 settings and preserve unrelated effects and sync', () => {
  const p = project();
  const proposal = edl(p, [grade, transform, audio]);
  const output = compileEdl(p, proposal);
  expect(output.schemaVersion).toBe(6);
  expect(output.revision).toBe(p.revision + 1);
  expect(output.tracks[0].clips[0].effects?.lut).toBe('warm');
  expect(output.tracks[0].clips[0].effects?.finishing?.brightness).toBe(0.1);
  expect(output.tracks[0].clips[0].effects?.finishing?.transforms[0].opacity).toBe(0.6);
  expect(output.tracks[1].clips[0].effects?.finishing).toMatchObject({ role: 'voice', denoise: true, level: true, gain: 0.8 });
  expect(output.tracks[0].clips[0].linkId).toBe(output.tracks[1].clips[0].linkId);
  expect(p.tracks[0].clips[0].effects?.finishing).toBeUndefined();
  expect(summarize(proposal, p)).toHaveLength(3);
  expect(() => compileEdl(output, proposal)).toThrow(/stale revision/);
});

test('invalid AI finish commands fail atomically, including locked and out-of-source targets', () => {
  const p = project();
  expect(() => compileEdl(p, edl(p, [{ ...grade, brightness: 2 } as Operation]))).toThrow();
  expect(() => compileEdl(p, edl(p, [{ ...transform, keys: [{ frame: 101, scale: 1, x: 0, y: 0, opacity: 1 }] } as Operation]))).toThrow();
  expect(() => compileEdl(p, edl(p, [{ ...audio, autoDuck: true } as Operation]))).toThrow();
  expect(() => compileEdl(p, edl(p, [{ ...grade, clipId: id(5) } as Operation]))).toThrow(/matching track kind/);
  const locked = project();
  locked.tracks[0].locked = true;
  expect(() => compileEdl(locked, edl(locked, [grade]))).toThrow(/locked track/);
  expect(() => compileEdl(p, edl(p, [grade, { ...audio, gain: 9 } as Operation]))).toThrow();
  expect(p.tracks[0].clips[0].effects?.finishing).toBeUndefined();
});
