import { Store, json } from './store';
import type { Row } from './types';
import { withCatalogLock } from './catalog-lock';
import { catalogChannelIdentity, importedGroupName, playbackIdentity } from './ingest';
import { randomToken } from './security';

export const lineIdentity = (line: Row) =>
  playbackIdentity(line.url, json<Row>(line.attrs_json, {}));

export const rawGroupDiffers = (line: Row, groupName: string | null) =>
  (line.source_origin !== 'manual' || line.source_format === 'retained') &&
  importedGroupName(line) !== groupName;

export async function splitChannelGroups(store: Store, id: number, pending: boolean) {
  return withCatalogLock(store, async () => {
    const table = pending ? 'pending_channels' : 'channels',
      column = pending ? 'pending_channel_id' : 'channel_id',
      channel = await store.one(
        `SELECT c.*,g.name group_name FROM ${table} c LEFT JOIN groups g ON g.id=c.group_id WHERE c.id=?`,
        [id],
      );
    if (!channel) throw new Error('频道已变化，请刷新后重试');
    const lines = await store.all(
      `SELECT s.*,src.origin source_origin,src.format source_format FROM streams s
       JOIN sources src ON src.id=s.source_id WHERE s.${column}=? ORDER BY s.id`,
      [id],
    );
    const byGroup = new Map<string | null, number[]>();
    let moved = 0;
    for (const line of lines) {
      if (!rawGroupDiffers(line, channel.group_name)) continue;
      const group = importedGroupName(line);
      const candidates = byGroup.get(group) ?? [];
      candidates.push(line.id);
      byGroup.set(group, candidates);
      moved++;
    }
    if (!moved || moved === lines.length)
      throw new Error('需要保留至少一条当前分组的线路，才能拆分其他分组');

    const catalog = await store.all(
      `SELECT c.id,c.key,c.name,c.group_id,g.name group_name FROM ${table} c LEFT JOIN groups g ON g.id=c.group_id`,
    );
    const groups = new Map(
      (await store.all('SELECT id,name FROM groups')).map((group) => [group.name, group.id]),
    );
    const statements: D1PreparedStatement[] = [];
    for (const [group, ids] of byGroup) {
      const groupID = group ? groups.get(group) : null;
      const target = catalog.find(
        (entry) =>
          entry.group_name === group &&
          catalogChannelIdentity(entry.name, entry.group_id) ===
            catalogChannelIdentity(channel.name, groupID ?? null),
      );
      let targetSQL = '?',
        targetParam: string | number = target?.id;
      if (!target) {
        if (group && groupID == null)
          statements.push(
            store.statement('INSERT INTO groups(name) VALUES(?) ON CONFLICT(name) DO NOTHING', [
              group,
            ]),
          );
        const key = `split-${randomToken(16)}`;
        statements.push(
          store.statement(
            `INSERT INTO ${table}(key,name,group_id,logo,tvg_id,region,region_manual,adult,enabled,priority,notes${pending ? '' : ',auto_created,reviewed'})
             VALUES(?,?,(SELECT id FROM groups WHERE name=?),?,?,?,?,?,?,?,?${pending ? '' : ',?,?'})`,
            [
              key,
              channel.name,
              group,
              channel.logo,
              channel.tvg_id,
              channel.region,
              channel.region_manual,
              channel.adult,
              channel.enabled,
              channel.priority,
              channel.notes,
              ...(pending ? [] : [channel.auto_created, channel.reviewed]),
            ],
          ),
        );
        targetSQL = `(SELECT id FROM ${table} WHERE key=?)`;
        targetParam = key;
      }
      const payload = JSON.stringify(ids);
      if (!pending && target)
        statements.push(
          store.statement(
            `UPDATE streams SET is_default=0 WHERE channel_id=? AND is_default=1
             AND id IN (SELECT value FROM json_each(?))
             AND EXISTS(SELECT 1 FROM streams WHERE channel_id=? AND is_default=1)`,
            [id, payload, target.id],
          ),
        );
      statements.push(
        store.statement(
          `UPDATE streams SET ${column}=${targetSQL} WHERE ${column}=? AND id IN (SELECT value FROM json_each(?))`,
          [targetParam, id, payload],
        ),
      );
    }
    await store.write(statements);
    return moved;
  });
}

export function reviewSelection(values: unknown[], limit = 1000): number[] {
  if (!values.length || values.length > limit)
    throw new Error(`请至少选择一项，单次最多 ${limit} 项`);
  const ids = values.map((value) => {
    const text = String(value ?? '');
    if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text)))
      throw new Error('选择的数据 ID 无效，请刷新后重试');
    return Number(text);
  });
  return [...new Set(ids)];
}

export async function deletePendingChannels(store: Store, ids: number[]) {
  ids = reviewSelection(ids);
  return withCatalogLock(store, async () => {
    const payload = JSON.stringify(ids);
    const count = Number(
      await store.scalar(
        'SELECT count(*) FROM pending_channels WHERE id IN (SELECT value FROM json_each(?))',
        [payload],
      ),
    );
    if (count !== ids.length) throw new Error('待确认数据已变化，请刷新后重新选择；未删除任何数据');
    const streams = Number(
      await store.scalar(
        'SELECT count(*) FROM streams WHERE pending_channel_id IN (SELECT value FROM json_each(?)) AND channel_id IS NULL',
        [payload],
      ),
    );
    await store.write([
      store.statement(
        'DELETE FROM streams WHERE pending_channel_id IN (SELECT value FROM json_each(?)) AND channel_id IS NULL',
        [payload],
      ),
      store.statement('DELETE FROM pending_channels WHERE id IN (SELECT value FROM json_each(?))', [
        payload,
      ]),
    ]);
    return { channels: count, streams };
  });
}

export async function deleteAllPendingChannels(store: Store) {
  return withCatalogLock(store, async () => {
    const [streams, channels] = await store.write([
      store.statement(
        'DELETE FROM streams WHERE pending_channel_id IS NOT NULL AND channel_id IS NULL',
      ),
      store.statement('DELETE FROM pending_channels'),
    ]);
    return { channels: channels.meta.changes, streams: streams.meta.changes };
  });
}

export async function deletePendingLines(store: Store, pendingID: number, ids: number[]) {
  reviewSelection([pendingID], 1);
  ids = reviewSelection(ids, 5000);
  return withCatalogLock(store, async () => {
    if (!(await store.one('SELECT id FROM pending_channels WHERE id=?', [pendingID])))
      throw new Error('待确认频道已变化，请刷新后重试');
    const payload = JSON.stringify(ids);
    const count = Number(
      await store.scalar(
        'SELECT count(*) FROM streams WHERE pending_channel_id=? AND channel_id IS NULL AND id IN (SELECT value FROM json_each(?))',
        [pendingID, payload],
      ),
    );
    if (count !== ids.length) throw new Error('所选线路已变化或不属于此待确认频道；未删除任何线路');
    const total = Number(
      await store.scalar('SELECT count(*) FROM streams WHERE pending_channel_id=?', [pendingID]),
    );
    await store.write([
      store.statement(
        'DELETE FROM streams WHERE pending_channel_id=? AND channel_id IS NULL AND id IN (SELECT value FROM json_each(?))',
        [pendingID, payload],
      ),
      store.statement(
        'DELETE FROM pending_channels WHERE id=? AND NOT EXISTS(SELECT 1 FROM streams WHERE pending_channel_id=?)',
        [pendingID, pendingID],
      ),
    ]);
    return { streams: count, remaining: total - count };
  });
}

export async function pendingRows(store: Store, sourceID?: number): Promise<Row[]> {
  const filter =
    sourceID === undefined
      ? ''
      : 'WHERE EXISTS(SELECT 1 FROM streams line WHERE line.pending_channel_id=p.id AND line.source_id=?)';
  return (
    await store.all(
      `SELECT p.*,g.name group_name,count(s.id) stream_count,
      count(CASE WHEN (src.origin!='manual' OR src.format='retained') AND
        COALESCE(CASE WHEN json_valid(s.attrs_json) THEN NULLIF(trim(json_extract(s.attrs_json,'$.attrs."group-title"')),'') END,
          NULLIF(trim(s.group_title_raw),'')) IS NOT g.name THEN 1 END) split_count
    FROM pending_channels p LEFT JOIN groups g ON g.id=p.group_id
    LEFT JOIN streams s ON s.pending_channel_id=p.id LEFT JOIN sources src ON src.id=s.source_id
    ${filter} GROUP BY p.id ORDER BY p.name,p.id`,
      sourceID === undefined ? [] : [sourceID],
    )
  ).map((p) => ({ ...p, group: p.group_name ? { name: p.group_name } : null }));
}

export async function reviewLines(
  store: Store,
  column: 'channel_id' | 'pending_channel_id',
  id: number,
) {
  return store.all(
    `SELECT s.*,src.name source_name FROM streams s JOIN sources src ON src.id=s.source_id
    WHERE s.${column}=? ORDER BY s.is_default DESC,s.priority DESC,s.id`,
    [id],
  );
}

export function displayLines(lines: Row[], existing: Row[] = []) {
  const identities = new Set(existing.map(lineIdentity));
  return lines.map((s) => ({
    id: s.id,
    url: s.url,
    name: s.raw_name,
    source: s.source_name,
    network: s.network,
    carrier: s.carrier,
    region: s.region,
    enabled: !!s.enabled,
    excluded: !!s.excluded,
    is_default: !!s.is_default,
    duplicate: identities.has(lineIdentity(s)),
    options: json<Row>(s.attrs_json, {}).vlc_opts ?? [],
  }));
}

function legacyLinks(store: Store, pending: Row, target: number | string) {
  const metadata = json<Row>(pending.legacy_json, {}),
    statements: D1PreparedStatement[] = [];
  for (const alias of metadata.aliases ?? [])
    statements.push(
      store.statement(
        `INSERT OR IGNORE INTO channel_aliases(channel_id,alias,alias_norm) VALUES(${target},?,?)`,
        [alias.alias, alias.alias_norm],
      ),
    );
  for (const link of metadata.profiles ?? [])
    statements.push(
      store.statement(
        `INSERT OR IGNORE INTO profile_channels(channel_id,profile_id,include,chno_override,sort_override) VALUES(${target},?,?,?,?)`,
        [link.profile_id, link.include, link.chno_override, link.sort_override],
      ),
    );
  return statements;
}

export async function confirmPending(store: Store, ids: number[]) {
  return withCatalogLock(store, async () => {
    const rows = await store.all(
      'SELECT * FROM pending_channels WHERE id IN (SELECT value FROM json_each(?))',
      [JSON.stringify(ids)],
    );
    if (rows.length !== ids.length) throw new Error('待确认数据已变化，请刷新后重试');
    const official = await store.all('SELECT key,name,group_id,chno FROM channels');
    const keys = new Set(official.map((ch) => ch.key));
    const identities = new Set(official.map((ch) => catalogChannelIdentity(ch.name, ch.group_id)));
    const numbers = new Set(official.filter((ch) => ch.chno != null).map((ch) => ch.chno));
    for (const pending of rows) {
      const identity = catalogChannelIdentity(pending.name, pending.group_id);
      if (identities.has(identity))
        throw new Error(`同一分组已有「${pending.name}」，请选择线路合并`);
      if (keys.has(pending.key))
        throw new Error(`「${pending.name}」的标识已被使用，请先处理标识冲突`);
      identities.add(identity);
      if (pending.chno != null && numbers.has(pending.chno))
        throw new Error(`「${pending.name}」的台号已被占用，请先处理台号冲突`);
      if (pending.chno != null) numbers.add(pending.chno);
    }
    if (!rows.length) return 0;
    const payload = JSON.stringify(ids);
    const columns =
      'key,name,group_id,logo,tvg_id,chno,region,region_manual,adult,enabled,priority,notes,created_at,updated_at';
    const statements: D1PreparedStatement[] = [
      store.statement(
        `INSERT INTO channels(${columns},auto_created,reviewed)
        SELECT ${columns},1,1 FROM pending_channels WHERE id IN (SELECT value FROM json_each(?))`,
        [payload],
      ),
      store.statement(
        `UPDATE streams SET channel_id=(SELECT c.id FROM channels c JOIN pending_channels p ON p.key=c.key WHERE p.id=streams.pending_channel_id),pending_channel_id=NULL
        WHERE pending_channel_id IN (SELECT value FROM json_each(?))`,
        [payload],
      ),
    ];
    for (const pending of rows) {
      const target = `(SELECT c.id FROM channels c JOIN pending_channels p ON p.key=c.key WHERE p.id=${pending.id})`;
      statements.push(...legacyLinks(store, pending, target));
    }
    statements.push(
      store.statement('DELETE FROM pending_channels WHERE id IN (SELECT value FROM json_each(?))', [
        payload,
      ]),
    );
    await store.write(statements);
    return rows.length;
  });
}

export async function mergePending(
  store: Store,
  pendingID: number,
  targetID: number,
  ids: number[],
) {
  if (!ids.length || ids.length > 5000) throw new Error('请至少选择一条要合并的线路');
  return withCatalogLock(store, async () => {
    const pending = await store.one('SELECT * FROM pending_channels WHERE id=?', [pendingID]);
    const target = await store.one('SELECT * FROM channels WHERE id=?', [targetID]);
    if (!pending || !target) throw new Error('待确认频道或正式目标已变化，请刷新后重试');
    const lines = await reviewLines(store, 'pending_channel_id', pendingID);
    const chosen = lines.filter((s) => ids.includes(s.id));
    if (chosen.length !== ids.length)
      throw new Error('选中的线路已变化或不属于此待确认频道，请重新选择');
    const existing = new Set((await reviewLines(store, 'channel_id', targetID)).map(lineIdentity));
    for (const line of chosen) {
      const identity = lineIdentity(line);
      if (existing.has(identity)) throw new Error('所选线路与目标已有线路重复，请重新选择');
      existing.add(identity);
    }
    const statements = [
      store.statement(
        `UPDATE streams SET pending_channel_id=NULL,channel_id=?,is_default=0
      WHERE pending_channel_id=? AND id IN (SELECT value FROM json_each(?))`,
        [targetID, pendingID, JSON.stringify(ids)],
      ),
    ];
    statements.push(
      store.statement(
        `DELETE FROM pending_channels WHERE id=?
      AND NOT EXISTS(SELECT 1 FROM streams WHERE pending_channel_id=?)`,
        [pendingID, pendingID],
      ),
    );
    await store.write(statements);
    return { moved: chosen.length, remaining: lines.length - chosen.length };
  });
}
