// @ts-check
const { test, expect } = require('@playwright/test');
const { readFileSync } = require('fs');
const { join } = require('path');
const { bootApp } = require('./helpers');

test.describe('#39 — Account sync on boot (PullUserFromAPI args + resilient sync chain)', () => {
  test('main.js chunk-edit passes {} args to PullUserFromAPI and isolates boot sync steps', () => {
    const def = JSON.parse(readFileSync(join(__dirname, '..', 'patches', 'chunk-edits', 'main.chunk.js.json'), 'utf8'));

    const pullOp = def.ops.find((o) => o.find.includes('PullUserFromAPI'));
    expect(pullOp).toBeDefined();
    expect(pullOp.replace).toBe('syncUser:()=>e.dispatchAction("PullUserFromAPI",{})');

    const bootOp = def.ops.find((o) => o.find.includes('syncNotifications'));
    expect(bootOp).toBeDefined();
    expect(bootOp.replace).toContain('[n.syncUser,n.syncAddons,n.syncLibrary,n.syncNotifications].reduce');
    expect(bootOp.replace).toContain('[vidaa:sync] Ctx sync step failed:');
  });

  test('real WASM core rejects bare PullUserFromAPI and accepts args: {}', async ({ page }) => {
    await bootApp(page, { core: 'real' });

    const res = await page.evaluate(async () => {
      const out = {};
      try {
        await window.core.dispatch({ action: 'Ctx', args: { action: 'PullUserFromAPI' } }, 'ctx');
        out.withoutArgs = 'resolved';
      } catch (e) {
        out.withoutArgs = JSON.stringify(e);
      }
      try {
        await window.core.dispatch({ action: 'Ctx', args: { action: 'PullUserFromAPI', args: {} } }, 'ctx');
        out.withArgs = 'resolved';
      } catch (e) {
        out.withArgs = JSON.stringify(e);
      }
      return out;
    });

    expect(res.withoutArgs).toContain('missing field `args`');
    expect(res.withArgs).toBe('resolved');
  });

  test('authenticated boot runs getUser, addonCollectionGet, and library datastoreMeta syncs', async ({ page }) => {
    const apiCalls = [];
    const syncWarnings = [];

    page.on('console', (msg) => {
      if (msg.text().includes('[vidaa:sync]')) syncWarnings.push(msg.text());
    });

    await page.route('https://api.strem.io/**', async (route) => {
      const url = route.request().url();
      apiCalls.push(url);
      const headers = { 'Access-Control-Allow-Origin': '*' };

      if (url.includes('/api/loginWithToken')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers,
          body: JSON.stringify({
            result: {
              authKey: 'test-auth-key',
              user: {
                _id: 'test-user',
                email: 'test@example.com',
                fbId: null,
                fullname: 'Test User',
                avatar: null,
                anonymous: false,
                gdpr_consent: { tos: true, privacy: true, marketing: false, from: 'web' },
                taste: null,
                lang: null,
                dateRegistered: '2024-01-01T00:00:00.000Z',
                lastModified: '2024-01-01T00:00:00.000Z',
                trakt: null,
                stremio_vip: null,
                premium_expire: null,
              },
            },
          }),
        });
      }
      if (url.includes('/api/addonCollectionGet')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers,
          body: JSON.stringify({ result: { addons: [], lastModified: '2024-01-01T00:00:00.000Z' } }),
        });
      }
      if (url.includes('/api/datastoreGet') || url.includes('/api/datastoreMeta')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers,
          body: JSON.stringify({ result: [] }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers,
        body: JSON.stringify({ result: {} }),
      });
    });

    await bootApp(page, { core: 'real' });

    await page.evaluate(async () => {
      await window.core.dispatch(
        { action: 'Ctx', args: { action: 'Authenticate', args: { type: 'LoginWithToken', token: 'tok' } } },
        'ctx'
      );
    });
    await page.waitForFunction(() => !!localStorage.getItem('profile'), null, { timeout: 5000 });

    apiCalls.length = 0;
    syncWarnings.length = 0;

    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.__VIDAA_CORE_READY__ === true, null, { timeout: 25000 });

    await expect.poll(() => apiCalls.some((u) => u.includes('/api/getUser')), { timeout: 10000 }).toBe(true);
    await expect.poll(() => apiCalls.some((u) => u.includes('/api/addonCollectionGet')), { timeout: 10000 }).toBe(true);
    await expect.poll(() => apiCalls.some((u) => u.includes('/api/datastoreMeta')), { timeout: 10000 }).toBe(true);
    expect(syncWarnings).toEqual([]);
  });
});
