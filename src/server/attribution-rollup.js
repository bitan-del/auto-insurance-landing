export const ATTRIBUTION_VERSION = "meta-source-v1";

// Rebuild only derived source/traffic buckets, one day per tick. In particular,
// do not drop visit/order totals while correcting historical attribution.
export function attributionRollupRepair(db, builders, dayArgs) {
  const versionKey = "attribution_version";
  const cursorKey = "attribution_" + ATTRIBUTION_VERSION + "_cursor";
  const get = db.prepare("SELECT v FROM rollup_state WHERE k=?");
  const set = db.prepare("INSERT INTO rollup_state(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v");
  const next = db.prepare("SELECT MAX(day) AS day FROM visit_daily WHERE day < ?");
  const clear = db.prepare("DELETE FROM visit_daily_dim WHERE day=? AND dim IN ('source','traffic')");
  const done = () => get.get(versionKey)?.v === ATTRIBUTION_VERSION;
  return {
    done,
    step() {
      if (done()) return { done: true };
      const day = next.get(get.get(cursorKey)?.v || "9999-12-31").day;
      if (!day) {
        set.run(versionKey, ATTRIBUTION_VERSION);
        return { done: true };
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        clear.run(day);
        for (const build of builders) build.run(dayArgs(day));
        set.run(cursorKey, day);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return { done: false, day };
    },
  };
}
