import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { Asset } from './project';
import { validateProject } from './project';
import { native, useProject } from './store';
import { attachMedia, mediaUrl, attachedFile } from './playback';
import { newId } from './timeline';

type Poster = { image?: string; peaks?: number[]; error?: string };
type Decoded = { duration: number; sampleRate: number; channels: number; peaks: number[] };
const decoded = new WeakMap<File, Decoded>();
async function audioInfo(file: File) {
  const cache = decoded.get(file);
  if (cache) return cache;
  const ctx = new OfflineAudioContext(1, 1, 24000);
  const audio = await ctx.decodeAudioData(await file.arrayBuffer());
  const peaks = new Array<number>(512).fill(0);
  for (let n = 0; n < audio.numberOfChannels; n++) {
    const data = audio.getChannelData(n);
    for (let i = 0; i < data.length; i++) {
      const b = Math.floor((i * peaks.length) / data.length);
      peaks[b] = Math.max(peaks[b], Math.min(1, Math.abs(data[i])));
    }
  }
  const info = {
    duration: audio.duration,
    sampleRate: audio.sampleRate,
    channels: audio.numberOfChannels,
    peaks,
  };
  decoded.set(file, info);
  return info;
}

async function readMedia(url: string, video: boolean, capture: boolean) {
  const media = document.createElement(video ? 'video' : 'audio');
  media.muted = true;
  media.preload = capture ? 'auto' : 'metadata';
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Media probe timed out.')), 12000);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      if (capture) media.onloadeddata = done;
      else media.onloadedmetadata = done;
      media.onerror = () => {
        clearTimeout(timer);
        reject(new Error('Unsupported browser codec. Try desktop import.'));
      };
      media.src = url;
    });
    const width = media instanceof HTMLVideoElement ? media.videoWidth : null;
    const height = media instanceof HTMLVideoElement ? media.videoHeight : null;
    let image: string | undefined;
    if (capture && width && height && media instanceof HTMLVideoElement) {
      const canvas = document.createElement('canvas');
      canvas.width = 200;
      canvas.height = Math.min(360, Math.max(1, Math.round((200 * height) / width)));
      canvas.getContext('2d')?.drawImage(media, 0, 0, canvas.width, canvas.height);
      image = canvas.toDataURL('image/jpeg', 0.8);
    }
    return { duration: media.duration, width, height, image };
  } finally {
    media.removeAttribute('src');
    media.load();
  }
}

async function probe(file: File): Promise<Asset> {
  if (!file.size || file.size > 64 * 1024 * 1024)
    throw new Error('Use a non-empty file up to 64 MB in browser preview.');
  const kind = file.type.split('/')[0];
  if (kind !== 'audio' && kind !== 'video' && !/^image\/(jpeg|png|webp)$/.test(file.type))
    throw new Error('Choose video, audio, PNG, JPEG or WebP.');
  const url = URL.createObjectURL(file);
  try {
    const asset: Asset = {
      id: newId(),
      name: file.name,
      sourcePath: 'browser/' + file.name,
      sizeBytes: file.size,
      modifiedNs: String(BigInt(file.lastModified) * 1000000n),
      kind: kind === 'audio' ? 'audio' : kind === 'video' ? 'video' : 'image',
      duration: null,
      width: null,
      height: null,
      fps: null,
      videoStream: kind === 'audio' ? null : 0,
      audioStream: null,
      videoCodec: null,
      audioCodec: null,
      sampleRate: null,
      channels: null,
      bin: '',
      createdAt: Date.now(),
    };
    if (asset.kind === 'image') {
      const image = new Image();
      image.src = url;
      await image.decode();
      asset.width = image.naturalWidth;
      asset.height = image.naturalHeight;
    } else {
      const info = await readMedia(url, kind === 'video', false);
      if (!Number.isFinite(info.duration) || info.duration <= 0 || info.duration > 180)
        throw new Error('Browser import supports clips up to 3 minutes. Use desktop for longer takes.');
      asset.duration = info.duration;
      asset.width = info.width;
      asset.height = info.height;
      const sound = await audioInfo(file).catch(() => null);
      if (sound) {
        asset.audioStream = kind === 'audio' ? 0 : 1;
        asset.channels = sound.channels;
        // The browser resamples audio and does not expose source stream metadata.
        // The desktop probes the real file during relink.
      } else if (kind === 'audio') throw new Error('Cannot decode audio in this browser.');
    }
    return asset;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function importBrowserFiles(files: File[]) {
  const { busy, project, recovery } = useProject.getState();
  if (native || busy || !project || recovery || !files.length) return;
  useProject.setState({ busy: true, playing: false, error: '' });
  const added: { asset: Asset; file: File }[] = [];
  const errors: string[] = [];
  try {
    for (const file of files) {
      try {
        const asset = await probe(file);
        if (asset.kind === 'video' && asset.audioStream === null)
          errors.push(file.name + ' · No decodable audio detected. Added picture only.');
        added.push({ asset, file });
      } catch (e) {
        errors.push(file.name + ' · ' + String(e));
      }
    }
    if (useProject.getState().project !== project) throw new Error('Project changed. Import again.');
    if (added.length) {
      const next = validateProject({
        ...project,
        schemaVersion: 6,
        revision: project.revision + 1,
        assets: [...project.assets, ...added.map((a) => a.asset)],
      });
      for (const { asset, file } of added) attachMedia(asset, file);
      useProject.setState({
        project: next,
        saved: false,
        message: added.length + ' files added. Reattach after reopening or relink on desktop.',
      });
    }
    useProject.setState({ error: errors.join(' ') });
  } catch (e) {
    useProject.setState({ error: String(e) });
  } finally {
    useProject.setState({ busy: false });
  }
}

async function loadPoster(asset: Asset): Promise<Poster> {
  if (native) {
    const { thumbnail, peaks } = await invoke<{ thumbnail: number[] | null; peaks: number[] | null }>(
      'media_preview',
      { id: asset.id },
    );
    return {
      image: thumbnail?.length
        ? URL.createObjectURL(new Blob([new Uint8Array(thumbnail)], { type: 'image/jpeg' }))
        : undefined,
      peaks: peaks ?? undefined,
    };
  }
  const url = await mediaUrl(asset);
  const image =
    asset.kind === 'image'
      ? url
      : asset.kind === 'video'
        ? (await readMedia(url, true, true)).image
        : undefined;
  const file = attachedFile(asset.id);
  const peaks =
    file &&
    file.size <= 64 * 1024 * 1024 &&
    asset.duration &&
    asset.duration <= 180 &&
    asset.audioStream !== null
      ? (await audioInfo(file).catch(() => null))?.peaks
      : undefined;
  return { image, peaks };
}

// Share a poster between the bin and all timeline instances, including
// filtered-out assets. A relink, reattachment or session change invalidates it.
type Entry = { promise: Promise<Poster>; refs: number };
const posters = new Map<string, Entry>();
export function usePoster(asset: Asset) {
  const session = useProject((s) => s.session);
  const [version, setVersion] = useState(0);
  const [poster, setPoster] = useState<Poster>({});
  useEffect(() => {
    if (native) return;
    const refresh = (e: Event) => {
      if ((e as CustomEvent).detail === asset.id) setVersion((v) => v + 1);
    };
    window.addEventListener('studiocut-media-attached', refresh);
    return () => window.removeEventListener('studiocut-media-attached', refresh);
  }, [asset.id]);
  const key = JSON.stringify([
    session,
    asset.id,
    asset.sourcePath,
    asset.modifiedNs,
    asset.sizeBytes,
    version,
  ]);
  useEffect(() => {
    let active = true;
    setPoster({});
    if (!native && !attachedFile(asset.id)) return;
    let entry = posters.get(key);
    if (!entry) {
      entry = { promise: loadPoster(asset).catch(() => ({ error: 'Preview unavailable' })), refs: 0 };
      posters.set(key, entry);
    }
    entry.refs++;
    void entry.promise.then((result) => {
      if (active) setPoster(result);
    });
    return () => {
      active = false;
      if (--entry.refs === 0) {
        posters.delete(key);
        if (native)
          void entry.promise.then((p) => {
            if (p.image) URL.revokeObjectURL(p.image);
          });
      }
    };
  }, [key]);
  return poster;
}
