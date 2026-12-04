import { Store } from './store';
import { withCatalogLock } from './catalog-lock';

const profileJSON =
  "CASE WHEN json_valid(profiles.config_json) THEN profiles.config_json ELSE '{}' END";

export function transferProfileSources(store: Store, sourceIDs: number[], target: number | string) {
  const targetID =
    typeof target === 'number'
      ? '?'
      : "(SELECT id FROM sources WHERE name=? AND origin='manual' AND format='retained')";
  // Run after moving streams. Partial reimports keep the remaining owner selected too.
  return store.statement(
    `UPDATE profiles SET config_json=json_set(config_json,'$.include_source_ids',json((
       SELECT json_group_array(DISTINCT replacement.value)
       FROM json_each(${profileJSON},'$.include_source_ids') selection
       CROSS JOIN json_each(CASE WHEN selection.value IN (SELECT value FROM json_each(?)) THEN
         CASE WHEN EXISTS(SELECT 1 FROM streams WHERE source_id=selection.value)
           THEN json_array(selection.value,${targetID}) ELSE json_array(${targetID}) END
         ELSE json_array(selection.value) END) replacement
     ))),updated_at=CURRENT_TIMESTAMP
     WHERE EXISTS(SELECT 1 FROM json_each(${profileJSON},'$.include_source_ids') WHERE value IN (SELECT value FROM json_each(?)))
       AND ${targetID} IS NOT NULL`,
    [JSON.stringify(sourceIDs), target, target, JSON.stringify(sourceIDs), target],
  );
}

export async function deleteSource(store: Store, id: number): Promise<boolean> {
  return withCatalogLock(store, async () => {
    const source = await store.one("SELECT name FROM sources WHERE id=? AND origin!='manual'", [
      id,
    ]);
    if (!source) return false;
    const retainedName = `保留线路 · ${String(source.name).slice(0, 64)} · ${id}-${crypto.randomUUID()}`;
    // Keep an owner for selected empty feeds as well: clearing the last ID would mean all feeds.
    await store.write([
      store.statement(
        `INSERT INTO sources(name,origin,format,enabled,priority,adult,default_network,default_carrier,default_region,headers_json,proxy)
         SELECT ?,'manual','retained',enabled,priority,adult,default_network,default_carrier,default_region,headers_json,proxy
         FROM sources WHERE id=? AND origin!='manual' AND (
           EXISTS(SELECT 1 FROM streams WHERE source_id=?) OR
           EXISTS(SELECT 1 FROM profiles,json_each(${profileJSON},'$.include_source_ids') WHERE value=?)
         )`,
        [retainedName, id, id, id],
      ),
      store.statement(
        `UPDATE streams SET source_id=(SELECT id FROM sources WHERE name=? AND origin='manual' AND format='retained')
         WHERE source_id=? AND EXISTS(SELECT 1 FROM sources WHERE name=? AND origin='manual' AND format='retained')`,
        [retainedName, id, retainedName],
      ),
      transferProfileSources(store, [id], retainedName),
      store.statement("DELETE FROM sources WHERE id=? AND origin!='manual'", [id]),
    ]);
    return true;
  });
}
