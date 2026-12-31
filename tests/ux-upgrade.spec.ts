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
