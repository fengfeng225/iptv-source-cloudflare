import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { hashPassword, verifyPassword } from '../src/security.ts';
import { applyChannelNumberMigration, applyPendingMigration } from './schema.ts';
import { parsePlaylist, normalizeKey, inferNetwork, similarity } from '../src/ingest.ts';
import { parseWhitelist, checkIP } from '../src/network.ts';
import { rewriteM3U8 } from '../src/proxy.ts';
import { renderPlaylist } from '../src/playlist.ts';
import { Store } from '../src/store.ts';

let mf: Miniflare;
let db: any;
let cookie = '';
const password = 'test-cloud-password-123';
const origin = 'http://localhost';
async function request(path: string, options: RequestInit & { cf?: any } = {}) {
  const headers = new Headers(options.headers);
  if (cookie) headers.set('cookie', cookie);
  return mf.dispatchFetch(origin + path, { redirect: 'manual', ...options, headers });
}
async function post(path: string, fields: Record<string, string | string[]> = {}, follow = false) {
  const body = new URLSearchParams();
  for (const [k, value] of Object.entries(fields))
    for (const v of Array.isArray(value) ? value : [value]) body.append(k, v);
  const response = await request(path, { method: 'POST', body, headers: { origin } });
  if (follow && response.status === 303) return request(response.headers.get('location')!);
  return response;
}
async function scalar(sql: string, ...args: any[]) {
  const row = await db
    .prepare(sql)
    .bind(...args)
    .first();
  return row ? Object.values(row)[0] : null;
}

before(async () => {
  await build({
    entryPoints: ['src/index.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    outfile: '.generated/worker-test.mjs',
    logLevel: 'silent',
  });
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: resolve('.generated/worker-test.mjs'),
      compatibilityDate: '2026-10-20',
      d1Databases: { DB: 'test-iptv' },
      bindings: {
        SESSION_SECRET: 'test-secret-with-more-than-thirty-two-characters',
        ENABLE_PLAY_PROXY: 'false',
      },
      outboundService: async (outboundRequest: Request) => {
        const url = new URL(outboundRequest.url);
        if (url.href !== 'https://example.com/auto-import.m3u')
          return new Response('Unexpected external request', { status: 502 });
        return new Response(
          '#EXTM3U\n#EXTINF:-1 group-title="自动导入",远程导入频道\nrtsp://example.com/remote-import',
          {
            headers: { 'Content-Type': 'application/x-mpegurl' },
          },
        );
      },
      cf: false,
    }),
  );
  db = await mf.getD1Database('DB');
  const schema = (await readFile('migrations/0001_schema.sql', 'utf8')).replace(/^\s*--.*$/gm, '');
  await db.batch(
    schema
      .split(';')
      .filter((sql) => sql.trim())
      .map((sql) => db.prepare(sql)),
  );
  const hashed = await hashPassword(password);
  await db
    .prepare('INSERT INTO admin_users(username,password_hash,must_change_password) VALUES(?,?,0)')
    .bind('admin', hashed)
    .run();
  await db.exec(`INSERT INTO app_settings(key,value) VALUES('db_version','1'),('ip_lookup_enabled','1');
INSERT INTO profiles(id,slug,name,config_json) VALUES(1,'full','全量','{"max_streams_per_channel":5,"numbering":"auto"}');
INSERT INTO viewers(id,name,carrier,supports_ipv4,supports_ipv6,supports_iptv,is_default) VALUES(1,'客厅电视','telecom',1,1,1,1);
INSERT INTO groups(id,name) VALUES(1,'央视');
INSERT INTO sources(id,name,origin,format,inline_text) VALUES(1,'fixture','inline','m3u','#EXTM3U');
INSERT INTO channels(id,key,name,group_id,reviewed) VALUES(1,'cctv5','CCTV5',1,1),(2,'cctv8','CCTV8',1,1),(3,'restricted','Restricted',1,1);
INSERT INTO streams(id,source_id,channel_id,fingerprint,url,network,carrier,region,tvg_logo) VALUES(1,1,1,'a','https://example.com/a.m3u8','ipv4','telecom','CN-GD','https://example.com/logo.png'),(2,1,2,'b','https://example.com/b.m3u8','ipv4','unicom','CN-GD',NULL),(3,1,3,'c','https://example.com/c.m3u8','ipv6','all','national',NULL),(4,1,3,'d','udp://239.0.0.1:1234','iptv','telecom','national',NULL);
INSERT INTO subscriptions(id,name,profile_id,viewer_id,path) VALUES(1,'固定',1,1,'living'),(2,'自动',1,NULL,'auto');`);
  await applyChannelNumberMigration(db);
  await applyPendingMigration(db);
});
after(async () => {
  await mf?.dispose();
});

test('password compatibility and safe text parsing', async () => {
  assert.ok(
    await verifyPassword(
      password,
      await hashPassword(password, '00112233445566778899aabbccddeeff', 200000),
    ),
  );
  assert.equal(await verifyPassword('wrong', await hashPassword(password)), false);
  assert.equal(normalizeKey('CCTV-5 体育 高清'), 'cctv5');
  assert.equal(inferNetwork('udp://239.0.0.1:1234'), 'iptv');
  assert.equal(inferNetwork('http://[240e::1]/a'), 'ipv6');
  assert.ok(similarity('cctv5', 'cctv5') === 100);
  const parsed = parsePlaylist(
    '#EXTM3U\n#EXTINF:-1 tvg-logo="https://example.com/a.png" group-title="央视",CCTV5\n#EXTVLCOPT:http-referrer=https://example.com\nhttps://example.com/a.m3u8',
  );
  assert.equal(parsed[0].attrs['tvg-logo'], 'https://example.com/a.png');
  assert.equal(parsed[0].vlc_opts.length, 1);
  assert.equal(
    parsePlaylist('少儿,#genre#\n动画,http://example.com/a#http://example.com/b', 'txt').length,
    2,
  );
});
test('IPv4 IPv6 CIDR whitelist remains an access control', () => {
  assert.ok(checkIP('192.168.1.*', '::ffff:192.168.1.2').allowed);
  assert.ok(checkIP('240e::/16', '240e::1').allowed);
  assert.ok(checkIP('10.0.0.1-10.0.0.10', '10.0.0.5').allowed);
  assert.equal(checkIP('garbage', '1.2.3.4').allowed, false);
  assert.equal(checkIP('# comment', '1.2.3.4').allowed, true);
  assert.equal(parseWhitelist('10.*.1.*').errors.length, 1);
});
test('health, unauthenticated API and login', async () => {
  assert.equal((await request('/health')).status, 200);
  assert.equal((await request('/_api/stats')).status, 401);
  assert.equal((await request('/_admin')).status, 303);
  assert.match(await (await request('/_admin/login')).text(), /欢迎回来/);
  const response = await post('/_admin/login', { username: 'admin', password });
  assert.equal(response.status, 303);
  cookie = response.headers.get('set-cookie')!.split(';')[0];
  assert.match(cookie, /iptv_cloud_session=/);
});
test('every management page renders the existing UI without runtime code generation', async () => {
  for (const path of [
    '/_admin',
    '/_admin/sources',
    '/_admin/channels',
    '/_admin/channels/1',
    '/_admin/review',
    '/_admin/profiles',
    '/_admin/profiles/full',
    '/_admin/profiles/full?preview=1',
    '/_admin/subscriptions',
    '/_admin/subscriptions/1/test',
    '/_admin/play',
    '/_admin/settings',
    '/_admin/logs',
  ]) {
    const response = await request(path),
      html = await response.text();
    assert.equal(response.status, 200, path + ' ' + html.slice(0, 180));
    assert.match(html, /主导航/, path);
  }
  const html = await (await request('/_admin/play')).text();
  assert.match(html, /channel-number-value/);
  assert.match(html, /data-channel-logo/);
  assert.match(html, /data-proxy-enabled="0"/);
  const channels = await (await request('/_admin/channels')).text();
  assert.match(channels, /CCTV5/);
  assert.match(channels, />1<\/td>/);
});
test('subscriptions emit identical content across IP versions, carriers and regions', async () => {
  const first = await request('/auto.m3u', {
    headers: { 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '8.8.8.8' },
    cf: { country: 'CN', regionCode: 'GD', asn: 4134, asOrganization: 'China Telecom' },
  });
  const playlist = await first.text();
  assert.equal(first.status, 200);
  assert.match(playlist, /,CCTV5\n/);
  assert.match(playlist, /,CCTV8\n/);
  assert.match(playlist, /,Restricted\n/);
  assert.match(playlist, /udp:\/\/239\.0\.0\.1:1234/);
  assert.equal(first.headers.get('x-viewer-carrier'), null);
  assert.equal(first.headers.get('x-viewer-ipv6'), null);
  assert.equal(first.headers.get('vary'), null);
  assert.match(first.headers.get('cache-control')!, /^private/);
  const second = await request('/auto', {
    headers: { 'cf-connecting-ip': '8.8.8.8', 'if-none-match': first.headers.get('etag')! },
    cf: { country: 'CN', regionCode: 'GD', asn: 4837, asOrganization: 'China Unicom' },
  });
  assert.equal(second.status, 304);
  const ipv6 = await request('/auto', {
    headers: { 'cf-connecting-ip': '240e::1' },
    cf: { country: 'CN', regionCode: 'SD', asn: 9808 },
  });
  assert.equal(await ipv6.text(), playlist);
  assert.equal(ipv6.headers.get('etag'), first.headers.get('etag'));
  const head = await request('/auto', { method: 'HEAD' });
  assert.equal(head.headers.get('etag'), first.headers.get('etag'));
  assert.equal(
    Number(head.headers.get('content-length')),
    new TextEncoder().encode(playlist).length,
  );
  assert.equal(await head.text(), '');
});
test('legacy environment bindings, rules and query overrides do not filter any protocols', async () => {
  const store = new Store(db);
  await store.write([store.settingStatement('ip_network_rules', '127.0.0.0/8,客厅电视')]);
  await db.prepare('UPDATE subscriptions SET allow_query_override=1 WHERE id=1').run();
  await db
    .prepare(
      `INSERT INTO streams(id,source_id,channel_id,fingerprint,url,network,carrier,region)
    VALUES(5,1,3,'rtsp','rtsp://223.99.188.13/PLTV/test','iptv','mobile','CN-SD'),
    (6,1,3,'rtp','rtp://239.1.1.1:1234','iptv','unicom','CN-LN')`,
    )
    .run();
  const original = await db
    .prepare('SELECT config_json FROM profiles WHERE id=1')
    .first('config_json');
  try {
    await store.write([
      store.statement('UPDATE profiles SET config_json=? WHERE id=1', [
        JSON.stringify({
          networks: ['ipv6'],
          carriers: ['other'],
          regions: ['overseas'],
          max_streams_per_channel: 0,
        }),
      ]),
    ]);
    const plain = await request('/living'),
      text = await plain.text();
    for (const url of [
      'https://example.com/a.m3u8',
      'https://example.com/b.m3u8',
      'https://example.com/c.m3u8',
      'udp://239.0.0.1:1234',
      'rtsp://223.99.188.13/PLTV/test',
      'rtp://239.1.1.1:1234',
    ])
      assert.ok(text.includes(url), url);
    const override = await request('/living?carrier=other&ipv4=0&ipv6=0&iptv=0&region=overseas');
    assert.equal(await override.text(), text);
    assert.equal(override.headers.get('etag'), plain.headers.get('etag'));
    const preview = (await (await request('/_api/subscriptions/1/test?viewer_id=1')).json()) as any;
    assert.equal(preview.stats.streams_emitted, 6);
    assert.equal(preview.viewer, undefined);
    assert.equal(preview.stats.viewer, undefined);
    assert.match(
      await (await request('/_admin/profiles/full?preview=1&viewer_id=1')).text(),
      /rtsp:\/\/223\.99\.188\.13/,
    );
    assert.match(
      await (await request('/_admin/play?viewer_id=1')).text(),
      /rtsp:\/\/223\.99\.188\.13/,
    );
  } finally {
    await store.write([
      store.statement('UPDATE profiles SET config_json=? WHERE id=1', [original]),
      store.statement('DELETE FROM streams WHERE id IN (5,6)'),
    ]);
  }
});
test('subscription access tokens, whitelist and private cache remain enforced', async () => {
  await post('/_admin/subscriptions/add', {
    name: '受保护',
    profile_id: '1',
    path: 'private',
    access_token: 'secret-token',
    cache_ttl: '30',
  });
  assert.equal((await request('/private')).status, 403);
  assert.equal((await request('/private?token=secret-token')).status, 200);
  await post('/_admin/settings/update', {
    playlist_ip_whitelist: '10.0.0.0/8',
    whitelist_deny_status: '403',
  });
  assert.equal((await request('/private?token=secret-token')).status, 403);
  await post('/_admin/settings/update', {
    playlist_ip_whitelist: '',
    whitelist_deny_status: '403',
  });
});
test('UA playback entries ignore network labels while signatures and content exclusions remain enforced', async () => {
  const store = new Store(db);
  await store.write([
    store.statement('UPDATE streams SET network=?,attrs_json=? WHERE id=1', [
      'iptv',
      JSON.stringify({ vlc_opts: ['#EXTVLCOPT:http-user-agent=fixture-UA'] }),
    ]),
  ]);
  try {
    const text = await (await request('/living')).text();
    const entry = text.split('\n').find((line) => line.includes('/_play/1/1/'));
    assert.ok(entry, 'an old IPTV label must not disable a public HTTP UA entry');
    const url = new URL(entry);
    url.searchParams.set('sig', '0'.repeat(64));
    assert.equal((await request(url.pathname + url.search)).status, 403);
    await store.write([
      store.statement('INSERT INTO profile_channels(profile_id,channel_id,include) VALUES(1,1,0)'),
    ]);
    const valid = new URL(entry);
    assert.equal((await request(valid.pathname + valid.search)).status, 403);
    assert.doesNotMatch(await (await request('/living')).text(), /,CCTV5\n/);
  } finally {
    await store.write([
      store.statement("UPDATE streams SET network='ipv4',attrs_json='{}' WHERE id=1"),
      store.statement('DELETE FROM profile_channels WHERE profile_id=1 AND channel_id=1'),
    ]);
  }
});
test('source ingestion is persisted, repeatable and preserves manual overrides', async () => {
  const body =
    '#EXTM3U\n#EXTINF:-1 tvg-logo="https://example.com/new.png" group-title="央视",CCTV5\nhttp://1.2.3.4/new.m3u8\n#EXTINF:-1 group-title="少儿",新动画\nhttp://1.2.3.4/child.m3u8';
  await post('/_admin/sources/add', {
    name: 'import-test',
    origin: 'inline',
    format: 'm3u',
    inline_text: body,
    headers_json: '{}',
  });
  const id = await scalar("SELECT id FROM sources WHERE name='import-test'");
  let response = await post(`/_admin/sources/${id}/fetch`);
  assert.equal(response.status, 303);
  assert.equal(new URL(response.headers.get('location')!, origin).searchParams.get('err'), null);
  assert.equal(await scalar('SELECT count(*) FROM streams WHERE source_id=?', id), 2);
  const stream = await db
    .prepare('SELECT * FROM streams WHERE source_id=? ORDER BY id LIMIT 1')
    .bind(id)
    .first();
  await post(`/_admin/streams/${stream.id}/update`, {
    network: 'ipv6',
    carrier: 'unicom',
    priority: '20',
    excluded: '1',
  });
  response = await post(`/_admin/sources/${id}/fetch`, { force: '1' });
  assert.equal(response.status, 303);
  const changed = await db.prepare('SELECT * FROM streams WHERE id=?').bind(stream.id).first();
  assert.equal(changed.network, 'ipv6');
  assert.equal(changed.carrier, 'unicom');
  assert.equal(changed.excluded, 1);
  assert.equal(await scalar('SELECT count(*) FROM streams WHERE source_id=?', id), 2);
});
test('channel numbers, pinned channels, defaults and merges', async () => {
  await post('/_admin/channels/1/chno', { chno: '101', return_to: '/_admin/channels' });
  assert.equal(await scalar('SELECT chno FROM channels WHERE id=1'), 101);
  await post('/_admin/profiles/full/channels', { channel_ids: ['1'] });
  assert.equal(
    await scalar('SELECT count(*) FROM profile_channels WHERE profile_id=1 AND include=1'),
    1,
  );
  const playlist = await (await request('/living')).text();
  assert.match(playlist, /,CCTV5\n/);
  assert.doesNotMatch(playlist, /,CCTV8\n/);
  await post('/_admin/profiles/full/channels/clear');
  assert.equal(
    await scalar('SELECT count(*) FROM profile_channels WHERE profile_id=1 AND include=1'),
    0,
  );
  await post('/_admin/streams/1/default');
  assert.equal(await scalar('SELECT is_default FROM streams WHERE id=1'), 1);
  await post('/_admin/channels/3/merge', { target_id: '1' });
  assert.equal(await scalar('SELECT count(*) FROM channels WHERE id=3'), 0);
  assert.equal(await scalar('SELECT channel_id FROM streams WHERE id=3'), 1);
});
test('CSRF, disabled proxy and HLS URL rewriting', async () => {
  assert.equal(
    (
      await request('/_admin/channels/1/delete', {
        method: 'POST',
        headers: { origin: 'https://evil.example' },
      })
    ).status,
    403,
  );
  assert.equal((await request('/_admin/play/proxy?url=https://example.com/a.m3u8')).status, 501);
  const rewritten = rewriteM3U8(
    '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\nsegment.ts\n',
    'https://example.com/path/list.m3u8',
  );
  assert.match(rewritten, /url=https%3A%2F%2Fexample.com%2Fpath%2Fkey.bin/);
  assert.match(rewritten, /url=https%3A%2F%2Fexample.com%2Fpath%2Fsegment.ts/);
});

test('network environment pages and controls are removed throughout management', async () => {
  for (const path of ['/_admin/viewers', '/_admin/network', '/_api/network/detect'])
    assert.equal((await request(path)).status, 404, path);
  for (const path of [
    '/_admin/viewers/add',
    '/_admin/viewers/1/update',
    '/_admin/viewers/1/delete',
    '/_admin/network/settings',
  ])
    assert.equal((await post(path)).status, 404, path);
  for (const path of [
    '/_admin',
    '/_admin/subscriptions',
    '/_admin/profiles/full',
    '/_admin/play',
    '/_admin/channels/1',
    '/_admin/logs',
  ]) {
    const html = await (await request(path)).text();
    assert.doesNotMatch(
      html,
      /网络环境|访问者识别|环境兼容性|有效环境|name="viewer_id"|name="allow_query_override"|name="networks"|name="carriers"|name="regions"/,
      path,
    );
  }
});

test('catalog and review pagination preserve filters, clamp pages and return after actions', async () => {
  await db.exec(
    "INSERT INTO groups(id,name) VALUES(9100,'分页正式分组'),(9101,'仅待确认分组'),(9102,'空分组');",
  );
  const items = Array.from({ length: 45 }, (_, i) => ({
    id: 9100 + i,
    name: '分页测试' + String(i).padStart(2, '0'),
  }));
  await db.batch(
    items.flatMap(({ id, name }) => [
      db
        .prepare('INSERT INTO channels(id,key,name,group_id,reviewed) VALUES(?,?,?,?,1)')
        .bind(id, name, name, 9100),
      db
        .prepare('INSERT INTO pending_channels(id,key,name,group_id) VALUES(?,?,?,?)')
        .bind(id, name, name, 9101),
    ]),
  );
  try {
    for (const [path, selector, group] of [
      ['channels', 'channel-select', '9100'],
      ['review', 'review-select', '9101'],
    ]) {
      const query = `q=${encodeURIComponent('分页测试')}&group_id=${group}&per_page=20`;
      const html = await (await request(`/_admin/${path}?${query}&page=2`)).text();
      assert.equal((html.match(new RegExp(`class="${selector}"`, 'g')) ?? []).length, 20);
      assert.match(html, /第 2 \/ 3 页/);
      assert.match(html, /aria-label="跳转页码"/);
      assert.match(html, /aria-current="page">2</);
      assert.match(html, /name="per_page"/);
      assert.match(html, /per_page=20/);
      assert.match(html, new RegExp(`group_id=${group}`));
      const last = await (await request(`/_admin/${path}?${query}&page=99999`)).text();
      assert.equal((last.match(new RegExp(`class="${selector}"`, 'g')) ?? []).length, 5);
      assert.match(last, /第 3 \/ 3 页/);
      const invalid = await (
        await request(
          `/_admin/${path}?q=${encodeURIComponent('分页测试')}&group_id=${group}&per_page=-5&page=bad`,
        )
      ).text();
      assert.match(invalid, /第 1 \//);
      for (const size of [500, 1000]) {
        const expanded = await (
          await request(
            `/_admin/${path}?q=${encodeURIComponent('分页测试')}&group_id=${group}&per_page=${size}`,
          )
        ).text();
        assert.match(expanded, new RegExp(`<option value="${size}" selected>`));
        assert.equal((expanded.match(new RegExp(`class="${selector}"`, 'g')) ?? []).length, 45);
      }
    }
    const catalog = await (await request('/_admin/channels')).text();
    assert.match(catalog, /分页正式分组/);
    assert.doesNotMatch(catalog, /仅待确认分组|空分组/);
    const back = '/_admin/review?q=test&group_id=9101&per_page=20&page=2';
    const deleted = await post('/_admin/review/9100/delete', { return_to: back });
    const location = new URL(deleted.headers.get('location')!, origin);
    assert.equal(location.pathname, '/_admin/review');
    for (const [key, value] of new URL(origin + back).searchParams)
      assert.equal(location.searchParams.get(key), value);
  } finally {
    await db.exec(
      'DELETE FROM pending_channels WHERE id>=9100; DELETE FROM channels WHERE id>=9100; DELETE FROM groups WHERE id>=9100;',
    );
  }
});

test('profiles can be created with complete rules and selected channels in one submission', async () => {
  const page = await (await request('/_admin/profiles/create/new')).text();
  assert.match(page, /新建内容视图/);
  for (const field of [
    'slug',
    'include_groups',
    'include_source_ids',
    'group_order',
    'epg_url',
    'channel_selection_mode',
  ])
    assert.match(page, new RegExp(`name="${field}"`));
  const options = (await (await request('/_admin/profiles/create/channel-options')).json()) as any;
  assert.ok(options.channels.some((ch: any) => ch.id === 1));
  assert.deepEqual(options.selected, []);
  const fields = {
    slug: 'one-step-profile',
    name: '一次创建完整视图',
    group_selection_mode: 'multiple',
    include_source_ids: ['1'],
    include_groups: ['央视'],
    group_order: ['央视'],
    epg_url: 'https://example.com/epg.xml\nhttps://example.com/extra.xml.gz',
    max_streams_per_channel: '0',
    cache_ttl: '0',
    channel_selection_mode: 'multiple',
    channel_ids: ['1', '2'],
  };
  const created = await post('/_admin/profiles/add', fields);
  assert.equal(new URL(created.headers.get('location')!, origin).searchParams.get('err'), null);
  const profile = await db.prepare("SELECT * FROM profiles WHERE slug='one-step-profile'").first();
  assert.ok(profile);
  assert.equal(profile.cache_ttl, 0);
  const config = JSON.parse(profile.config_json);
  assert.deepEqual(config.include_source_ids, [1]);
  assert.deepEqual(config.include_groups, ['央视']);
  assert.deepEqual(config.group_order, ['央视']);
  assert.equal(config.max_streams_per_channel, 0);
  assert.equal(config.epg_url, 'https://example.com/epg.xml,https://example.com/extra.xml.gz');
  const selected = () =>
    db
      .prepare(
        'SELECT channel_id FROM profile_channels WHERE profile_id=? AND include=1 ORDER BY channel_id',
      )
      .bind(profile.id)
      .all();
  assert.deepEqual(
    (await selected()).results.map((r: any) => r.channel_id),
    [1, 2],
  );
  const edited = await post('/_admin/profiles/one-step-profile/update', {
    ...fields,
    name: '已修改',
    channel_ids: ['2'],
  });
  assert.equal(new URL(edited.headers.get('location')!, origin).searchParams.get('err'), null);
  assert.deepEqual(
    (await selected()).results.map((r: any) => r.channel_id),
    [2],
  );
  await db.prepare('UPDATE channels SET enabled=0 WHERE id=2').run();
  try {
    const retained = await post('/_admin/profiles/one-step-profile/update', {
      ...fields,
      channel_ids: ['2'],
    });
    assert.equal(new URL(retained.headers.get('location')!, origin).searchParams.get('err'), null);
    assert.deepEqual(
      (await selected()).results.map((r: any) => r.channel_id),
      [2],
    );
    const disabled = await post('/_admin/profiles/add', {
      ...fields,
      slug: 'disabled-channel-profile',
      channel_ids: ['2'],
    });
    assert.ok(new URL(disabled.headers.get('location')!, origin).searchParams.get('err'));
    assert.equal(
      await scalar("SELECT count(*) FROM profiles WHERE slug='disabled-channel-profile'"),
      0,
    );
  } finally {
    await db.prepare('UPDATE channels SET enabled=1 WHERE id=2').run();
  }
  const invalid = await post('/_admin/profiles/add', {
    ...fields,
    slug: 'invalid-channel-profile',
    channel_ids: ['999999'],
  });
  assert.ok(new URL(invalid.headers.get('location')!, origin).searchParams.get('err'));
  assert.equal(
    await scalar("SELECT count(*) FROM profiles WHERE slug='invalid-channel-profile'"),
    0,
  );
  const badSource = await post('/_admin/profiles/add', {
    ...fields,
    slug: 'invalid-source-profile',
    include_source_ids: ['999999'],
  });
  assert.ok(new URL(badSource.headers.get('location')!, origin).searchParams.get('err'));
  assert.equal(
    await scalar("SELECT count(*) FROM profiles WHERE slug='invalid-source-profile'"),
    0,
  );
  // Older clients that submit only the name and slug retain the normal defaults.
  await post('/_admin/profiles/add', { slug: 'minimal-profile', name: '默认视图' });
  assert.equal(
    JSON.parse(
      (await db.prepare("SELECT config_json FROM profiles WHERE slug='minimal-profile'").first())
        .config_json,
    ).max_streams_per_channel,
    3,
  );
});

test('new sources automatically import inline and uploaded playlists and retain failed feeds for retry', async () => {
  const content =
    '#EXTM3U\n#EXTINF:-1 group-title="自动导入",自动导入频道\nrtsp://example.com/auto-import';
  for (const type of ['inline', 'upload', 'url']) {
    let response;
    if (type === 'upload') {
      const body = new FormData();
      body.set('name', '自动导入上传');
      body.set('origin', 'upload');
      body.set('format', 'auto');
      body.set('headers_json', '{}');
      body.set('playlist_file', new Blob([content], { type: 'text/plain' }), 'channels.m3u');
      const encoded = new Request(origin, { method: 'POST', body });
      response = await request('/_admin/sources/add', {
        method: 'POST',
        body: await encoded.arrayBuffer(),
        headers: { origin, 'content-type': encoded.headers.get('content-type')! },
      });
    } else if (type === 'url') {
      response = await post('/_admin/sources/add', {
        name: '自动导入网址',
        origin: 'url',
        url: 'https://example.com/auto-import.m3u',
        format: 'auto',
        headers_json: '{}',
      });
    } else {
      response = await post('/_admin/sources/add', {
        name: '自动导入文本',
        origin: type,
        format: 'm3u',
        inline_text: content,
        headers_json: '{}',
      });
    }
    assert.equal(new URL(response.headers.get('location')!, origin).searchParams.get('err'), null);
    const source = await db
      .prepare('SELECT * FROM sources WHERE name=?')
      .bind(type === 'upload' ? '自动导入上传' : type === 'url' ? '自动导入网址' : '自动导入文本')
      .first();
    const line = await db
      .prepare('SELECT * FROM streams WHERE source_id=?')
      .bind(source.id)
      .first();
    assert.ok(line?.pending_channel_id, 'new lines enter review without an extra fetch');
    assert.equal(line.channel_id, null);
    assert.ok(source.last_fetch_at);
    await post(`/_admin/sources/${source.id}/fetch`);
    assert.equal(await scalar('SELECT count(*) FROM streams WHERE source_id=?', source.id), 1);
  }
  const failed = await post('/_admin/sources/add', {
    name: '失败仍保留',
    origin: 'url',
    url: 'http://127.0.0.1/channels.m3u',
    format: 'auto',
    headers_json: '{}',
  });
  assert.match(
    new URL(failed.headers.get('location')!, origin).searchParams.get('err')!,
    /已保存.*导入失败/,
  );
  const saved = await db.prepare("SELECT * FROM sources WHERE name='失败仍保留'").first();
  assert.ok(saved?.last_error);
  assert.equal(await scalar('SELECT count(*) FROM streams WHERE source_id=?', saved.id), 0);
});

test('profile source selection isolates merged channel lines and groups support multiple selections', async () => {
  await db.exec(`INSERT INTO sources(id,name,origin) VALUES(9200,'来源甲','inline'),(9201,'来源乙','inline');
    INSERT INTO groups(id,name) VALUES(9200,'分组甲,高清'),(9201,'分组乙'),(9202,'未使用分组');
    INSERT INTO channels(id,key,name,group_id,reviewed) VALUES(9200,'shared-test','合并测试频道',9200,1),(9201,'only-b-test','乙独有频道',9201,1);
    INSERT INTO streams(id,source_id,channel_id,fingerprint,url,network,carrier) VALUES(9200,9200,9200,'source-a','https://example.com/source-a.m3u8','ipv4','all'),(9201,9201,9200,'source-b','https://example.com/source-b.m3u8','ipv4','all'),(9202,9201,9201,'source-b-only','https://example.com/source-b-only.m3u8','ipv4','all');
    INSERT INTO profiles(id,slug,name,config_json) VALUES(9200,'sources-test','来源测试','{}');
    INSERT INTO profile_channels(profile_id,channel_id,include) VALUES(9200,9200,1);`);
  try {
    const response = await post('/_admin/profiles/sources-test/update', {
      name: '来源测试',
      group_selection_mode: 'multiple',
      include_source_ids: ['9200'],
      include_groups: ['分组甲,高清', '分组乙'],
      exclude_groups: [],
    });
    assert.equal(new URL(response.headers.get('location')!, origin).searchParams.get('err'), null);
    const profile = await db.prepare('SELECT * FROM profiles WHERE id=9200').first();
    const config = JSON.parse(profile.config_json);
    assert.deepEqual(config.include_source_ids, [9200]);
    assert.deepEqual(config.include_groups, ['分组甲,高清', '分组乙']);
    const result = await renderPlaylist(new Store(db), { profile });
    assert.match(result.text, /source-a\.m3u8/);
    assert.doesNotMatch(result.text, /source-b/);
    assert.equal(result.stats.reasons['来源不符合'], 1);
    const html = await (await request('/_admin/profiles/sources-test')).text();
    assert.match(html, /data-multi-select/);
    assert.match(html, /name="include_groups" value="分组甲,高清" checked/);
    assert.match(html, /name="include_groups" value="分组乙" checked/);
    assert.match(html, /name="include_source_ids" value="9200" checked/);
    assert.doesNotMatch(html, /value="未使用分组"/);

    await post('/_admin/profiles/sources-test/update', { name: '来源测试' });
    const cleared = await db.prepare('SELECT * FROM profiles WHERE id=9200').first();
    assert.deepEqual(JSON.parse(cleared.config_json).include_source_ids, []);
    const allSources = await renderPlaylist(new Store(db), { profile: cleared });
    assert.match(allSources.text, /source-a\.m3u8/);
    assert.match(allSources.text, /source-b\.m3u8/);
    const rejected = await post('/_admin/profiles/sources-test/update', {
      include_source_ids: ['garbage'],
    });
    assert.ok(new URL(rejected.headers.get('location')!, origin).searchParams.get('err'));
  } finally {
    await db.exec(`DELETE FROM profiles WHERE id=9200; DELETE FROM channels WHERE id>=9200;
      DELETE FROM sources WHERE id>=9200; DELETE FROM groups WHERE id>=9200;`);
  }
});

test('profile group order preserves selected order and EPG supports multiple addresses and legacy values', async () => {
  await db.exec(`INSERT INTO profiles(id,slug,name,config_json) VALUES(9300,'ordering-epg','排序与节目单','{"epg_url":"https://example.com/legacy.xml"}');
    INSERT INTO groups(id,name) VALUES(9300,'排序甲,高清'),(9301,'排序乙');
    INSERT INTO channels(id,key,name,group_id,reviewed) VALUES(9300,'order-a','排序频道甲',9300,1),(9301,'order-b','排序频道乙',9301,1);
    INSERT INTO streams(id,source_id,channel_id,fingerprint,url,network,carrier) VALUES(9300,1,9300,'order-a','https://example.com/order-a.m3u8','all','all'),(9301,1,9301,'order-b','https://example.com/order-b.m3u8','all','all');`);
  try {
    const store = new Store(db);
    const legacy = await db.prepare('SELECT * FROM profiles WHERE id=9300').first();
    assert.match(
      (await renderPlaylist(store, { profile: legacy })).text,
      /^#EXTM3U x-tvg-url="https:\/\/example\.com\/legacy\.xml"\n/,
    );
    const response = await post('/_admin/profiles/ordering-epg/update', {
      name: '排序与节目单',
      group_selection_mode: 'multiple',
      include_groups: ['排序甲,高清', '排序乙'],
      group_order: ['排序乙', '排序甲,高清'],
      epg_url:
        ' https://example.com/all.xml \r\nhttps://example.com/all.xml.gz,https://example.com/all.xml\n',
    });
    assert.equal(new URL(response.headers.get('location')!, origin).searchParams.get('err'), null);
    const profile = await db.prepare('SELECT * FROM profiles WHERE id=9300').first(),
      config = JSON.parse(profile.config_json);
    assert.deepEqual(config.group_order, ['排序乙', '排序甲,高清']);
    assert.equal(config.epg_url, 'https://example.com/all.xml,https://example.com/all.xml.gz');
    const playlist = (await renderPlaylist(store, { profile })).text;
    assert.equal(
      playlist.split('\n')[0],
      '#EXTM3U x-tvg-url="https://example.com/all.xml,https://example.com/all.xml.gz"',
    );
    assert.ok(playlist.indexOf(',排序频道乙\n') < playlist.indexOf(',排序频道甲\n'));
    const html = await (await request('/_admin/profiles/ordering-epg')).text();
    assert.match(html, /data-multi-ordered/);
    assert.match(html, /name="group_order" value="排序甲,高清" checked/);
    assert.match(
      html,
      /<textarea[^>]*name="epg_url"[^>]*>https:\/\/example\.com\/all\.xml\nhttps:\/\/example\.com\/all\.xml\.gz<\/textarea>/,
    );
    const firstOrder = html.indexOf('name="group_order" value="排序乙"'),
      secondOrder = html.indexOf('name="group_order" value="排序甲,高清"');
    assert.ok(firstOrder >= 0 && firstOrder < secondOrder);
    await post('/_admin/profiles/ordering-epg/update', {
      name: '排序与节目单',
      group_selection_mode: 'multiple',
      group_order: [],
      epg_url: '',
    });
    const cleared = await db.prepare('SELECT * FROM profiles WHERE id=9300').first();
    assert.deepEqual(JSON.parse(cleared.config_json).group_order, []);
    assert.doesNotMatch((await renderPlaylist(store, { profile: cleared })).text, /x-tvg-url/);
  } finally {
    await db.exec(
      'DELETE FROM profiles WHERE id=9300; DELETE FROM channels WHERE id>=9300; DELETE FROM groups WHERE id>=9300;',
    );
  }
});
