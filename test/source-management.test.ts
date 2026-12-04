import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { hashPassword } from '../src/security.ts';
import { applyChannelNumberMigration, applyPendingMigration } from './schema.ts';

async function fixture() {
  await build({
    entryPoints: ['src/index.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    outfile: '.generated/source-management-worker.mjs',
    logLevel: 'silent',
  });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: resolve('.generated/source-management-worker.mjs'),
      compatibilityDate: '2026-10-20',
      d1Databases: { DB: 'source-retention' },
      bindings: { SESSION_SECRET: 'source-retention-test-secret-with-more-than-32-characters' },
      cf: false,
    }),
  );
  try {
    const db = await mf.getD1Database('DB');
    const schema = (await readFile('migrations/0001_schema.sql', 'utf8')).replace(
      /^\s*--.*$/gm,
      '',
    );
    await db.batch(
      schema
        .split(';')
        .filter((s) => s.trim())
        .map((s) => db.prepare(s)),
    );
    await applyChannelNumberMigration(db);
    await applyPendingMigration(db);
    await db
      .prepare('INSERT INTO admin_users(username,password_hash,must_change_password) VALUES(?,?,0)')
      .bind('testadmin', await hashPassword('source-retention-password'))
      .run();
    let cookie = '';
    const request = (path: string, options: RequestInit = {}) =>
      mf.dispatchFetch('http://localhost' + path, {
        redirect: 'manual',
        ...options,
        headers: { cookie, origin: 'http://localhost', ...options.headers },
      });
    const post = (path: string, fields: Record<string, string | string[]> = {}) => {
      const body = new URLSearchParams();
      for (const [key, value] of Object.entries(fields))
        for (const item of Array.isArray(value) ? value : [value]) body.append(key, item);
      return request(path, { method: 'POST', body });
    };
    cookie = (
      await post('/_admin/login', { username: 'testadmin', password: 'source-retention-password' })
    ).headers
      .get('set-cookie')!
      .split(';')[0];
    return { mf, db, request, post };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}

test('deleting feeds retains their streams, subscription output and independent playback settings', async () => {
  const { mf, db, request, post } = await fixture();
  try {
    await db.exec(`INSERT INTO profiles(id,slug,name,config_json) VALUES(1,'full','全部频道','{}');
      INSERT INTO subscriptions(name,profile_id,path,access_token) VALUES('测试',1,'live','retention-token');
      INSERT INTO sources(id,name,origin,enabled,priority,headers_json) VALUES(1,'源甲','inline',1,7,'{"User-Agent":"fixture-A"}'),(2,'源乙','url',1,4,'{"User-Agent":"fixture-B"}'),(3,'未启用源','inline',0,0,'{}'),(4,'空源','url',1,0,'{}');
      INSERT INTO channels(id,key,name,reviewed,chno,logo) VALUES(1,'first','甲频道',1,9,'https://example.com/logo.png'),(2,'second','乙频道',1,12,NULL),(3,'disabled','停用线路频道',1,13,NULL);
      INSERT INTO streams(id,source_id,channel_id,fingerprint,url,raw_name,is_default,network,carrier,region,network_manual,carrier_manual,region_manual,attrs_json) VALUES(1,1,1,'shared-fp','https://example.com/a.m3u8','甲频道',1,'all','all','national',1,1,1,'{"vlc_opts":["#EXTVLCOPT:http-user-agent=fixture"]}'),(2,2,2,'shared-fp','https://example.com/b.m3u8','乙频道',1,'all','all','national',1,1,1,'{}'),(3,3,3,'shared-fp','https://example.com/disabled.m3u8','停用线路频道',1,'all','all','national',1,1,1,'{}');
      INSERT INTO channel_aliases(channel_id,alias,alias_norm) VALUES(1,'甲台','first-alias');
      INSERT INTO profile_channels(profile_id,channel_id,include) VALUES(1,1,1),(1,2,1),(1,3,1);`);
    const playlist = () => request('/live?token=retention-token');
    const before = await playlist();
    const beforeText = await before.text();
    const etag = before.headers.get('etag')!;
    const playback = beforeText.split('\n').find((line) => line.includes('/_play/1/1/live.m3u8?'));
    assert.ok(playback, 'a declared UA gets a playback entry');
    const playbackURL = new URL(playback);
    assert.match(playbackURL.searchParams.get('sig') ?? '', /^[a-f0-9]{64}$/);
    assert.equal(playbackURL.searchParams.has('token'), false);
    assert.match(beforeText, /example.com\/b.m3u8/);
    assert.doesNotMatch(beforeText, /disabled.m3u8/);
    const channels = (await db.prepare('SELECT * FROM channels ORDER BY id').all()).results;
    const streams = (await db.prepare('SELECT * FROM streams ORDER BY id').all()).results;
    const page = await (await request('/_admin/sources')).text();
    assert.match(page, /已导入的频道和播放线路会保留/);
    for (const id of [1, 2, 3, 4]) {
      const deleted = await post(`/_admin/sources/${id}/delete`);
      assert.equal(deleted.status, 303);
      assert.ok(
        new URL(deleted.headers.get('location')!, 'http://localhost').searchParams
          .get('msg')!
          .includes('线路已保留'),
      );
      assert.equal(await db.prepare('SELECT id FROM sources WHERE id=?').bind(id).first(), null);
    }
    assert.deepEqual(
      (await db.prepare('SELECT * FROM channels ORDER BY id').all()).results,
      channels,
    );
    const afterStreams = (await db.prepare('SELECT * FROM streams ORDER BY id').all()).results;
    assert.equal(afterStreams.length, streams.length);
    afterStreams.forEach((row, i) => {
      const { source_id: _new, ...after } = row;
      const { source_id: _old, ...previous } = streams[i];
      assert.deepEqual(after, previous);
    });
    assert.equal(await db.prepare('SELECT count(*) n FROM channel_aliases').first('n'), 1);
    assert.equal(await db.prepare('SELECT count(*) n FROM profile_channels').first('n'), 3);
    const retained = (
      await db.prepare("SELECT * FROM sources WHERE format='retained' ORDER BY id").all()
    ).results;
    assert.equal(retained.length, 3, 'an empty source needs no internal stream owner');
    assert.deepEqual(
      retained.map((r) => r.enabled),
      [1, 1, 0],
    );
    assert.deepEqual(
      retained.map((r) => r.headers_json),
      ['{"User-Agent":"fixture-A"}', '{"User-Agent":"fixture-B"}', '{}'],
    );
    assert.ok(
      retained.every(
        (r) =>
          r.origin === 'manual' &&
          r.url === null &&
          r.inline_text === null &&
          r.refresh_minutes === 0,
      ),
    );
    assert.deepEqual(await (await request('/_api/stats')).json(), {
      sources: 0,
      channels: 3,
      streams: 3,
      subscriptions: 1,
    });
    const updated = await request('/live?token=retention-token', {
      headers: { 'if-none-match': etag },
    });
    assert.equal(updated.status, 304, 'unchanged playlist content may reuse the same ETag');
    assert.equal(updated.headers.get('etag'), etag);
    assert.equal(await (await playlist()).text(), beforeText);
    const count = await db.prepare('SELECT count(*) n FROM sources').first('n');
    await post('/_admin/sources/1/delete');
    await post(`/_admin/sources/${retained[0].id}/delete`);
    assert.equal(await db.prepare('SELECT count(*) n FROM sources').first('n'), count);
    await post('/_admin/sources/add', {
      name: '源甲',
      origin: 'inline',
      format: 'm3u',
      inline_text: '#EXTM3U',
      headers_json: '{}',
    });
    assert.equal(
      await db
        .prepare("SELECT count(*) n FROM sources WHERE name='源甲' AND origin!='manual'")
        .first('n'),
      1,
    );
    const added = await post('/_admin/channels/add', {
      name: '新手动频道',
      url: 'https://example.com/new.m3u8',
    });
    assert.equal(added.status, 303);
    const manual = await db
      .prepare(
        "SELECT src.* FROM streams s JOIN sources src ON src.id=s.source_id WHERE s.url='https://example.com/new.m3u8'",
      )
      .first();
    assert.equal(manual!.format, 'single');
    assert.equal(manual!.headers_json, '{}');
    await db
      .prepare(
        "INSERT INTO profile_channels(profile_id,channel_id,include) SELECT 1,id,1 FROM channels WHERE name='新手动频道'",
      )
      .run();
    assert.match(await (await playlist()).text(), /example.com\/new.m3u8/);
    const invalid = await post('/_admin/sources/1.5/delete');
    assert.ok(
      new URL(invalid.headers.get('location')!, 'http://localhost').searchParams.get('err'),
    );
    const deleteChannel = await post('/_admin/channels/1/delete');
    assert.equal(deleteChannel.status, 303);
    assert.equal(
      await db.prepare('SELECT count(*) n FROM streams WHERE channel_id=1').first('n'),
      0,
    );
    assert.doesNotMatch(await (await playlist()).text(), /\/_play\/1\/1\/live\.m3u8/);
    assert.equal(
      await request(playbackURL.pathname + playbackURL.search).then((r) => r.status),
      404,
    );
    await db.exec(
      "INSERT INTO sources(id,name,origin) VALUES(50,'rollback-source','url'); INSERT INTO streams(source_id,channel_id,fingerprint,url) VALUES(50,2,'rollback-stream','https://example.com/rollback.m3u8');",
    );
    await db
      .prepare(
        "CREATE TRIGGER reject_source_delete BEFORE DELETE ON sources WHEN OLD.id=50 BEGIN SELECT RAISE(ABORT,'test rollback'); END",
      )
      .run();
    const beforeRollback = await db.prepare('SELECT count(*) n FROM sources').first('n');
    const failed = await post('/_admin/sources/50/delete');
    assert.ok(new URL(failed.headers.get('location')!, 'http://localhost').searchParams.get('err'));
    assert.equal(await db.prepare('SELECT count(*) n FROM sources').first('n'), beforeRollback);
    assert.equal(
      await db
        .prepare("SELECT source_id FROM streams WHERE fingerprint='rollback-stream'")
        .first('source_id'),
      50,
      'failed source deletion rolls back the ownership transfer',
    );
  } finally {
    await mf.dispose();
  }
});

test('deleting selected sources transfers profile filters atomically without widening subscriptions', async () => {
  const { mf, db, request, post } = await fixture();
  try {
    await db.exec(`INSERT INTO sources(id,name,origin) VALUES(1,'源甲','inline'),(2,'源乙','inline'),(3,'空源','inline');
      INSERT INTO channels(id,key,name,reviewed) VALUES(1,'a','甲频道',1),(2,'b','乙频道',1);
      INSERT INTO streams(source_id,channel_id,fingerprint,url) VALUES(1,1,'a','rtsp://example.com/a'),(2,2,'b','rtsp://example.com/b');
      INSERT INTO profiles(id,slug,name,config_json) VALUES(1,'only-a','只看甲','{"include_source_ids":[1],"max_streams_per_channel":0,"group_map":{"旧组":"新组"}}'),(2,'both','两个源','{"include_source_ids":[1,2,1]}'),(3,'all','全部','{}'),(4,'empty','空源','{"include_source_ids":[3]}');
      INSERT INTO subscriptions(profile_id,name,path,cache_ttl) VALUES(1,'甲','a',0),(2,'两个','both',0),(4,'空源','empty',0);`);
    const config = async (id: number) =>
      JSON.parse(
        (await db
          .prepare('SELECT config_json FROM profiles WHERE id=?')
          .bind(id)
          .first('config_json')) as string,
      );
    const before = await (await request('/a')).text();
    assert.match(before, /rtsp:\/\/example.com\/a/);
    assert.doesNotMatch(before, /example.com\/b/);
    const removed = await post('/_admin/sources/1/delete');
    assert.equal(
      new URL(removed.headers.get('location')!, 'http://localhost').searchParams.get('err'),
      null,
    );
    const retained = (await db
      .prepare('SELECT source_id FROM streams WHERE channel_id=1')
      .first('source_id')) as number;
    assert.notEqual(retained, 1);
    assert.deepEqual(await config(1), {
      include_source_ids: [retained],
      max_streams_per_channel: 0,
      group_map: { 旧组: '新组' },
    });
    assert.deepEqual((await config(2)).include_source_ids, [retained, 2]);
    assert.deepEqual(await config(3), {});
    assert.equal(await (await request('/a')).text(), before);
    assert.match(await (await request('/both')).text(), /example.com\/b/);
    const saved = await post('/_admin/profiles/only-a/update', {
      name: '只看甲',
      include_source_ids: String(retained),
    });
    assert.equal(
      new URL(saved.headers.get('location')!, 'http://localhost').searchParams.get('err'),
      null,
    );
    await post('/_admin/sources/3/delete');
    const emptySelection = (await config(4)).include_source_ids;
    assert.equal(
      emptySelection.length,
      1,
      'deleting the last selected empty feed must not mean all sources',
    );
    assert.notEqual(
      await db.prepare('SELECT id FROM sources WHERE id=?').bind(emptySelection[0]).first(),
      null,
    );
    assert.doesNotMatch(await (await request('/empty')).text(), /#EXTINF/);
    const snapshots = async () => ({
      profiles: (await db.prepare('SELECT * FROM profiles ORDER BY id').all()).results,
      streams: (await db.prepare('SELECT * FROM streams ORDER BY id').all()).results,
      sources: (await db.prepare('SELECT * FROM sources ORDER BY id').all()).results,
      version: await db
        .prepare("SELECT value FROM app_settings WHERE key='db_version'")
        .first('value'),
    });
    await db
      .prepare(
        "CREATE TRIGGER reject_selected_delete BEFORE DELETE ON sources WHEN OLD.id=2 BEGIN SELECT RAISE(ABORT,'rollback'); END",
      )
      .run();
    const previous = await snapshots();
    const failed = await post('/_admin/sources/2/delete');
    assert.ok(new URL(failed.headers.get('location')!, 'http://localhost').searchParams.get('err'));
    assert.deepEqual(
      await snapshots(),
      previous,
      'profile, source and line changes must all roll back',
    );
  } finally {
    await mf.dispose();
  }
});

test('profile source choices exclude missing feeds and reject stale submissions without clearing restrictions', async () => {
  const { mf, db, request, post } = await fixture();
  try {
    await db.exec(`INSERT INTO sources(id,name,origin) VALUES(1,'有效源','inline');
      INSERT INTO profiles(id,slug,name,config_json) VALUES(1,'stale','旧配置','{"include_source_ids":[999],"max_streams_per_channel":0}'),(2,'valid','有效配置','{"include_source_ids":[1]}'),(3,'mixed','混合配置','{"include_source_ids":[1,999]}');`);
    const config = (id: number) =>
      db.prepare('SELECT config_json FROM profiles WHERE id=?').bind(id).first('config_json');
    const page = await (await request('/_admin/profiles/stale')).text();
    assert.doesNotMatch(page, /已删除来源 #999/);
    assert.doesNotMatch(page, /name="include_source_ids" value="999"/);
    assert.match(page, /来源已失效/);
    const before = await config(1);
    const cleared = await post('/_admin/profiles/stale/update', { name: '不能静默放宽' });
    assert.match(
      new URL(cleared.headers.get('location')!, 'http://localhost').searchParams.get('err')!,
      /来源/,
    );
    assert.equal(await config(1), before);
    const invalid = await post('/_admin/profiles/valid/update', {
      name: '失效提交',
      include_source_ids: '999',
    });
    assert.match(
      new URL(invalid.headers.get('location')!, 'http://localhost').searchParams.get('err')!,
      /来源.*不存在|来源.*删除/,
    );
    assert.deepEqual(JSON.parse((await config(2)) as string), { include_source_ids: [1] });
    const valid = await post('/_admin/profiles/stale/update', {
      name: '已修复',
      include_source_ids: '1',
    });
    assert.equal(
      new URL(valid.headers.get('location')!, 'http://localhost').searchParams.get('err'),
      null,
    );
    assert.deepEqual(JSON.parse((await config(1)) as string).include_source_ids, [1]);
    await db.prepare('UPDATE profiles SET config_json=? WHERE id=1').bind(before).run();
    const explicit = await post('/_admin/profiles/stale/update', {
      name: '明确不限来源',
      clear_missing_sources: '1',
    });
    assert.equal(
      new URL(explicit.headers.get('location')!, 'http://localhost').searchParams.get('err'),
      null,
    );
    assert.deepEqual(JSON.parse((await config(1)) as string).include_source_ids, []);
    const mixed = await (await request('/_admin/profiles/mixed')).text();
    assert.match(mixed, /name="clear_missing_sources"/);
    const clearedMixed = await post('/_admin/profiles/mixed/update', {
      name: '混合配置明确不限',
      clear_missing_sources: '1',
    });
    assert.equal(
      new URL(clearedMixed.headers.get('location')!, 'http://localhost').searchParams.get('err'),
      null,
    );
    assert.deepEqual(JSON.parse((await config(3)) as string).include_source_ids, []);
    await db
      .prepare("INSERT INTO cloud_locks(name,token,expires_at) VALUES('ingest','fixture-lock',?)")
      .bind(Math.floor(Date.now() / 1000) + 120)
      .run();
    const guarded = await config(2);
    for (const path of ['/_admin/profiles/valid/update', '/_admin/sources/1/delete']) {
      const response = await post(path, { name: '并发操作', include_source_ids: '1' });
      assert.match(
        new URL(response.headers.get('location')!, 'http://localhost').searchParams.get('err')!,
        /数据正在更新/,
      );
    }
    assert.equal(await config(2), guarded);
    assert.notEqual(await db.prepare('SELECT id FROM sources WHERE id=1').first(), null);
    await db.exec("DELETE FROM cloud_locks WHERE name='ingest'");
    await post('/_admin/sources/1/delete');
    const transferred = await config(2);
    const staleTab = await post('/_admin/profiles/valid/update', {
      name: '旧页面提交',
      include_source_ids: '1',
    });
    assert.match(
      new URL(staleTab.headers.get('location')!, 'http://localhost').searchParams.get('err')!,
      /来源.*不存在|来源.*删除/,
    );
    assert.equal(await config(2), transferred);
  } finally {
    await mf.dispose();
  }
});

test('retained source choices require catalog channels and disappear after the last line is deleted', async () => {
  const { mf, db, request, post } = await fixture();
  try {
    await db.exec(`INSERT INTO sources(id,name,origin,format) VALUES(1,'正常空源','inline','m3u'),(2,'空的保留来源','manual','retained'),(3,'有正式频道的保留来源','manual','retained'),(4,'只有待确认的保留来源','manual','retained');
      INSERT INTO channels(id,key,name,reviewed) VALUES(1,'retained-channel','保留频道',1),(2,'retained-line','线路频道',1);
      INSERT INTO pending_channels(id,key,name) VALUES(1,'retained-pending','待确认频道');
      INSERT INTO streams(id,source_id,channel_id,pending_channel_id,fingerprint,url) VALUES(1,3,1,NULL,'retained-channel','https://example.com/retained.m3u8'),(2,4,NULL,1,'retained-pending','https://example.com/pending.m3u8'),(3,3,2,NULL,'retained-line','https://example.com/line.m3u8');
      INSERT INTO profiles(id,slug,name,config_json) VALUES(1,'retained','保留来源测试','{"include_source_ids":[3]}'),(2,'empty-retained','空保留来源测试','{"include_source_ids":[2]}');
      INSERT INTO subscriptions(name,profile_id,path,cache_ttl) VALUES('保留来源测试',1,'retained-live',0);`);
    const choices = () => request('/_admin/profiles/retained').then((r) => r.text());
    const option = (id: number) => new RegExp(`name="include_source_ids" value="${id}"`);
    const before = await choices();
    assert.match(before, option(1), 'regular feeds stay selectable before importing channels');
    assert.doesNotMatch(before, option(2), 'empty retained source rows are not choices');
    assert.match(before, option(3), 'retained catalog lines remain selectable');
    assert.doesNotMatch(
      before,
      option(4),
      'pending-only retained lines cannot enter subscriptions',
    );
    assert.match(await (await request('/_admin/review?source_id=4')).text(), /待确认频道/);

    await post('/_admin/channels/1/delete');
    assert.match(await choices(), option(3), 'another catalog line keeps the choice available');
    await post('/_admin/streams/3/delete');
    const after = await choices();
    assert.doesNotMatch(after, option(3), 'deleting the last line removes the retained choice');
    assert.match(after, /来源已失效/);
    assert.match(after, /请选择有效来源/);
    const saved = await db
      .prepare('SELECT config_json FROM profiles WHERE id=1')
      .first('config_json');
    assert.deepEqual(JSON.parse(saved as string).include_source_ids, [3]);
    assert.doesNotMatch(await (await request('/retained-live')).text(), /#EXTINF/);

    for (const id of ['2', '3', '4']) {
      const response = await post('/_admin/profiles/retained/update', {
        name: '无效保留来源',
        include_source_ids: id,
      });
      assert.ok(
        new URL(response.headers.get('location')!, 'http://localhost').searchParams.get('err'),
      );
      assert.equal(
        await db.prepare('SELECT config_json FROM profiles WHERE id=1').first('config_json'),
        saved,
      );
    }
    const implicit = await post('/_admin/profiles/retained/update', { name: '不能静默放宽' });
    assert.ok(
      new URL(implicit.headers.get('location')!, 'http://localhost').searchParams.get('err'),
    );
    const explicit = await post('/_admin/profiles/retained/update', {
      name: '明确移除限制',
      clear_missing_sources: '1',
    });
    assert.equal(
      new URL(explicit.headers.get('location')!, 'http://localhost').searchParams.get('err'),
      null,
    );

    await post('/_admin/review/1/confirm');
    assert.match(
      await choices(),
      option(4),
      'confirming retained pending channels restores the choice',
    );
  } finally {
    await mf.dispose();
  }
});
