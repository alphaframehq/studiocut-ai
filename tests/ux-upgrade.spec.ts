import { expect, test } from '@playwright/test';

test('keeps project-scoped workflow and guards foreign deep links and close', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Project name').fill('Scoped film');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/#\/studio\/[^/]+\/media$/);
  const href = await page.locator('.tool-nav a[href$="/director"]').getAttribute('href');
  await page.getByRole('link', { name: 'AI Director' }).click();
  await page.getByRole('link', { name: 'APIs' }).click();
  await expect(page).toHaveURL(/\/director\?panel=connections$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/director$/);
  await expect(page.locator('.dock-panel:visible')).toHaveCount(1);
  await page.evaluate(() => { location.hash = '/inspector'; });
  await expect(page).toHaveURL(/\/finish$/);
  await page.evaluate(() => { location.hash = '/studio/foreign-id/director'; });
  await expect(page.getByRole('status').filter({ hasText: 'another or unopened project' })).toBeVisible();
  await expect(page.getByText('Scoped film', {exact:true})).toBeVisible();
  await page.evaluate((href) => { location.hash = href!; }, href);
  await expect(page.getByRole('link', { name: 'AI Director' })).toHaveAttribute('aria-current', 'page');
  await page.getByRole('link', { name: 'Deliver' }).click();
  await page.getByRole('button', { name: 'Output settings & render jobs' }).click();
  await expect(page.getByRole('heading', { name: 'Export your cut' })).toBeVisible();
  await page.getByRole('button', { name: 'Close export' }).click();
  page.once('dialog', dialog => dialog.dismiss());
  await page.getByRole('button', { name: 'Close project session' }).click();
  await expect(page.locator('.studio')).toBeVisible();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Close project session' }).click();
  await expect(page).toHaveURL(/#\/projects$/);
  await expect(page.getByText('Scoped film', {exact:true})).toHaveCount(0);
});

const fixture = {
  schemaVersion: 6, id: '123e4567-e89b-42d3-a456-426614174000', name: 'Layer test', revision: 0, createdAt: 1,
  settings: {width:1920,height:1080,fps:25,audioSampleRate:48000}, tracks: [], markers: [],
  assets: [{id:'123e4567-e89b-42d3-a456-426614174001',sourcePath:'/media/take.mov',name:'take.mov',kind:'video',duration:4,width:1920,height:1080,fps:25,sizeBytes:100,modifiedNs:'1',videoStream:0,audioStream:1,videoCodec:'h264',audioCodec:'aac',channels:2,sampleRate:48000,createdAt:1,bin:''}],
};
test('place overlays while boundary insertion ripples linked tracks and can be undone', async ({page}) => {
  await page.goto('/');
  await page.getByLabel('Open project file').setInputFiles({name:'test.studiocut',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(fixture))});
  await page.getByRole('button',{name:'Append to timeline',exact:true}).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(2);
  await page.getByRole('button',{name:'Place at playhead',exact:true}).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(4);
  await expect(page.getByRole('button',{name:'Select take.mov on Video 2 at frame 0'})).toBeVisible();
  await page.getByRole('button',{name:'Raise Video 2'}).click();
  await expect(page.locator('.track-row').first().getByRole('textbox')).toHaveValue('Video 2');
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(2);
  await page.getByLabel('Playhead frame',{exact:true}).fill('10');
  await page.getByRole('button',{name:'Insert & ripple',exact:true}).click();
  await expect(page.getByRole('alert').filter({hasText:'clear boundary'})).toBeVisible();
  await expect(page.locator('.timeline-clip')).toHaveCount(2);
  await page.getByLabel('Playhead frame',{exact:true}).fill('0');
  await page.getByRole('button',{name:'Lock Audio 1'}).click();
  await page.getByRole('button',{name:'Insert & ripple',exact:true}).click();
  await expect(page.getByRole('alert').filter({hasText:'Unlock downstream tracks'})).toBeVisible();
  await page.getByRole('button',{name:'Lock Audio 1'}).click();
  await page.getByRole('button',{name:'Insert & ripple',exact:true}).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(4);
  await expect(page.getByRole('button',{name:'Select take.mov on Video 1 at frame 100'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Select take.mov on Audio 1 at frame 100'})).toBeVisible();
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(2);
  await expect(page.getByRole('button',{name:'Select take.mov on Video 1 at frame 0'})).toBeVisible();
});

// Synthetic source fixture (original solid blue picture + silence), generated with:
// ffmpeg -f lavfi -i color=c=blue:s=64x64:r=25:d=4 -f lavfi -i anullsrc=r=48000:cl=mono -t 4 -c:v libvpx -b:v 20k -c:a libopus -b:a 8k source-solid.webm
import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
const sourceFile = readFileSync(new URL('./fixtures/source-solid.webm', import.meta.url));
async function downloadCut(page: Page) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', {name:'Download project'}).click()]);
  return JSON.parse(readFileSync((await download.path())!, 'utf8'));
}
test('source monitor plays original, marks an exact range, cancels safely and inserts linked source offsets', async ({page}) => {
  const p=structuredClone(fixture);
  p.assets[0] = {...p.assets[0],name:'source-solid.webm',sourcePath:'/media/source-solid.webm',sizeBytes:sourceFile.length,width:64,height:64,videoCodec:'vp8',audioCodec:'opus',channels:1};
  await page.goto('/');
  await page.getByLabel('Open project file').setInputFiles({name:'test.studiocut',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(p))});
  await page.getByLabel('Reattach source-solid.webm').setInputFiles({name:'source-solid.webm',mimeType:'video/webm',buffer:sourceFile});
  await page.getByRole('button',{name:'Open source monitor'}).click();
  const d=page.getByRole('dialog',{name:'Source monitor'});
  await expect(d).toBeVisible();
  await expect(d.locator('video')).toBeVisible();
  await d.getByRole('button',{name:'Play source'}).click();
  await expect.poll(() => d.locator('video').evaluate((v: HTMLVideoElement)=>v.currentTime)).toBeGreaterThan(0);
  await d.getByRole('button',{name:'Pause source'}).click();
  await d.getByLabel('Source playhead frame').fill('13');
  await d.getByLabel('Original source preview').focus();
  await page.keyboard.press('i');
  await expect(d.getByLabel('Source In frame')).toHaveValue('13');
  await d.getByLabel('Source playhead frame').fill('35');
  await d.getByLabel('Original source preview').focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('o');
  await expect(d.getByLabel('Source Out frame (exclusive)')).toHaveValue('36');
  await d.getByRole('button',{name:'Close source'}).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(0);
  expect((await downloadCut(page)).revision).toBe(0);
  await page.getByRole('button',{name:'Open source monitor'}).click();
  await d.getByLabel('Source In frame').fill('13');
  await d.getByLabel('Source Out frame (exclusive)').fill('101');
  await expect(d.getByRole('button',{name:'Place marked range'})).toBeDisabled();
  await d.getByLabel('Source Out frame (exclusive)').fill('36');
  await d.getByRole('button',{name:'Place marked range'}).click();
  await expect(d).toHaveCount(0);
  let cut=await downloadCut(page); let clips=cut.tracks.flatMap((t:any)=>t.clips);
  expect(clips.map((c:any)=>[c.sourceIn,c.duration,c.start])).toEqual([[13,23,0],[13,23,0]]);
  expect(clips[0].linkId).toBeTruthy(); expect(clips[0].linkId).toBe(clips[1].linkId);
  await page.getByLabel('Playhead frame',{exact:true}).fill('10');
  await page.getByRole('button',{name:'Open source monitor'}).click();
  await d.getByLabel('Source In frame').fill('3'); await d.getByLabel('Source Out frame (exclusive)').fill('8');
  await d.getByRole('button',{name:'Insert marked range'}).click();
  await expect(d.getByRole('alert')).toContainText('clear boundary');
  await d.getByRole('button',{name:'Close source'}).click();
  await page.getByLabel('Playhead frame',{exact:true}).fill('0');
  await page.getByRole('button',{name:'Lock Audio 1'}).click();
  await page.getByRole('button',{name:'Open source monitor'}).click();
  await d.getByLabel('Source In frame').fill('3'); await d.getByLabel('Source Out frame (exclusive)').fill('8');
  await d.getByRole('button',{name:'Insert marked range'}).click();
  await expect(d.getByRole('alert')).toContainText('Unlock downstream tracks');
  await d.getByRole('button',{name:'Close source'}).click();
  await page.getByRole('button',{name:'Lock Audio 1'}).click();
  await page.getByRole('button',{name:'Open source monitor'}).click();
  await d.getByLabel('Source In frame').fill('3'); await d.getByLabel('Source Out frame (exclusive)').fill('8');
  await d.getByRole('button',{name:'Insert marked range'}).click();
  await expect(d).toHaveCount(0);
  cut=await downloadCut(page); clips=cut.tracks.flatMap((t:any)=>t.clips);
  expect(clips.map((c:any)=>[c.sourceIn,c.duration,c.start])).toEqual([[3,5,0],[13,23,5],[3,5,0],[13,23,5]]);
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  cut=await downloadCut(page); expect(cut.tracks.flatMap((t:any)=>t.clips).map((c:any)=>[c.sourceIn,c.duration,c.start])).toEqual([[13,23,0],[13,23,0]]);
});

test('multi-select moves and deletes linked groups atomically, guards locks and collisions, supports undo', async ({page}) => {
  await page.goto('/');
  await page.getByLabel('Open project file').setInputFiles({name:'test.studiocut',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(fixture))});
  await page.getByRole('button',{name:'Append to timeline',exact:true}).click();
  await page.getByRole('button',{name:'Append to timeline',exact:true}).click();
  await page.getByRole('button',{name:'Append to timeline',exact:true}).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(6);
  await page.getByRole('button',{name:'Multi-select clips'}).click();
  await page.getByRole('button',{name:'Select take.mov on Video 1 at frame 0',exact:true}).click();
  await page.getByRole('button',{name:'Select take.mov on Audio 1 at frame 100',exact:true}).click();
  await expect(page.getByText('4 selected (linked pairs included)')).toBeVisible();
  await page.getByLabel('Batch offset frames').fill('1');
  await page.getByRole('button',{name:'Move selected',exact:true}).click();
  await expect(page.locator('.studio-status').getByRole('alert')).toContainText('overlaps');
  await expect(page.getByRole('button',{name:'Select take.mov on Video 1 at frame 0',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Select take.mov on Video 1 at frame 200',exact:true}).click();
  await expect(page.getByText('6 selected (linked pairs included)')).toBeVisible();
  await page.getByRole('button',{name:'Lock Audio 1'}).click();
  await page.getByRole('button',{name:'Move selected',exact:true}).click();
  await expect(page.locator('.studio-status').getByRole('alert')).toContainText('Unlock every selected');
  await page.getByRole('button',{name:'Lock Audio 1'}).click();
  await page.getByLabel('Batch offset frames').fill('10');
  await page.getByRole('button',{name:'Move selected',exact:true}).click();
  await expect(page.getByRole('button',{name:'Select take.mov on Video 1 at frame 10',exact:true})).toBeVisible();
  let cut=await downloadCut(page); expect(cut.tracks.flatMap((t:any)=>t.clips).map((c:any)=>c.start)).toEqual([10,110,210,10,110,210]);
  page.once('dialog',d=>d.dismiss());
  await page.getByRole('button',{name:'Delete selected clips',exact:true}).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(6);
  page.once('dialog',d=>d.accept());
  await page.getByRole('button',{name:'Delete selected clips',exact:true}).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(0);
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(page.locator('.timeline-clip')).toHaveCount(6);
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  cut=await downloadCut(page); expect(cut.tracks.flatMap((t:any)=>t.clips).map((c:any)=>c.start)).toEqual([0,100,200,0,100,200]);
});

test('source monitor dismisses on project navigation without modifying timeline', async ({page}) => {
  await page.goto('/');
  await page.getByLabel('Open project file').setInputFiles({name:'test.studiocut',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(fixture))});
  await page.getByRole('button',{name:'Open source monitor'}).click();
  await expect(page.getByRole('dialog',{name:'Source monitor'})).toBeVisible();
  await page.evaluate(() => { location.hash='/director'; });
  await expect(page.getByRole('dialog',{name:'Source monitor'})).toHaveCount(0);
  await expect(page.getByRole('link',{name:'AI Director'})).toHaveAttribute('aria-current','page');
  expect((await downloadCut(page)).revision).toBe(0);
});
