// 運営用DBタスク内の競技在庫。呼出元のトランザクションで動作する。金額・予約・販売実績は更新しない。
// ECS コマンドにはこの関数本体と固定データを入れる。外部ファイルやAWS資格情報は使用しない。
module.exports = async function inventoryCatalog(c, data, step) {
  const { rooms, dates, campaigns, fingerprint, digest, team, mode, start, reset, deadline, saleStart, saleEnd } = data;
  function requireOK(test, message) {
    if (!test) throw Error("inventory: " + message);
  }
  const now = Date.now();
  requireOK(process.env.RESET_MODE === mode && process.env.DB_HOST?.startsWith("tp-" + team + "-db."), "target");
  requireOK(mode === "check" || (mode === "prepare" ? now < start : mode === "reset" && now >= reset && now < deadline), "window");
  if (step === "guard") {
    await c.query("LOCK TABLE reservations IN SHARE ROW EXCLUSIVE MODE");
    requireOK(!(await c.query("SELECT EXISTS (SELECT 1 FROM reservations WHERE email ~* '^d[0-9]+@demand[.]example[.]com$') AS found")).rows[0].found, "official booking");
    if (mode === "reset") {
      // 台数停止後の事前照合と実削除の間に混入した予約も、同じロック内で拒否する。
      const {columns,rows} = (await import("/app/src/seed.ts")).reviewSeed();
      const samples = new Set(rows.map(r=>r[columns.indexOf("code")]));
      requireOK(rows.length===2000 && samples.size===rows.length && !samples.has(undefined),"sample");
      await c.query("DECLARE locked_bookings NO SCROLL CURSOR FOR SELECT code,email,idempotency_key FROM reservations");
      for (;;) {
        const page = await c.query("FETCH 2000 FROM locked_bookings");
        requireOK(page.rowCount===page.rows.length,"bookings");
        if (!page.rowCount) break;
        for (const r of page.rows) {
          if (r.idempotency_key===null && samples.delete(r.code)) continue;
          const id = /^(k[0-9]{6,})@demand[.]example[.]com$/.exec(r.email);
          requireOK(id && r.idempotency_key==="tp-"+require("node:crypto").createHash("sha256")
            .update("rehearsal-20261214-0000/"+team+"/"+id[1].toUpperCase()).digest("hex").slice(0,40),"foreign booking");
        }
      }
      await c.query("CLOSE locked_bookings");
      requireOK(!samples.size,"missing sample");
    }
    return;
  }
  const cells = [];
  for (const [day,vec] of dates) {
    for (let i=0; i<rooms.length; i++) if (vec[i]) {
      cells.push({ h:rooms[i][0], r:rooms[i][1], d:day, n:vec[i] });
    }
  }
  const args = [JSON.stringify(cells)];
  const from = `jsonb_to_recordset($1::jsonb) AS x(h text, r text, d date, n int)
    JOIN hotels h ON h.code=x.h JOIN room_types rt ON rt.hotel_id=h.id AND rt.code=x.r`;
  const match = "i.room_type_id=rt.id AND i.stay_date=x.d";
  if (step === "apply") {
    requireOK(mode !== "check", "read only");
    // 予行準備時には過去の予約は残したまま空室数を合わせる。初期化時には見本投入直後の予約数で同じ式を適用。
    await c.query(`UPDATE inventory i SET total=i.booked+x.n FROM ${from} WHERE ${match}
      AND i.total=rt.default_rooms AND i.total < i.booked+x.n`, args);
    for (const [code,hotel,room,price,oldDate,oldQuota,date,quota] of campaigns) {
      await c.query(`UPDATE campaigns c SET stay_date=$4, quota=$5 WHERE code=$1 AND stay_date=$2 AND quota=$3 AND sold=0
        AND (stay_date<>$4 OR quota<>$5)`, [code,oldDate,oldQuota,date,quota]);
    }
  }
  const stock = (await c.query(`SELECT x.h, x.r, to_char(x.d,'YYYY-MM-DD') AS d, rt.name, i.price, i.total-i.booked AS free
    FROM ${from} JOIN inventory i ON ${match}`, args)).rows;
  const items = (await c.query(`SELECT c.code, h.code AS h, rt.code AS r, c.price, to_char(c.stay_date,'YYYY-MM-DD') AS d, c.quota
    FROM campaigns c JOIN room_types rt ON rt.id=c.room_type_id JOIN hotels h ON h.id=rt.hotel_id
    WHERE c.code=ANY($1::text[]) AND c.sold=0 AND c.starts_at=$2::timestamptz AND c.ends_at=$3::timestamptz`,
    [campaigns.map(v=>v[0]),saleStart,saleEnd])).rows;
  const values = [stock.map(v=>[v.h,v.r,v.d,v.name,v.price,v.free]).sort(),
    items.map(v=>[v.code,v.h,v.r,v.price,v.d,v.quota]).sort()];
  const actual = require("node:crypto").createHash("sha256").update(JSON.stringify(values)).digest("hex");
  requireOK(actual === fingerprint, "stock, room, price or campaign mismatch");
  requireOK(mode === "check" || Date.now() < (mode === "prepare" ? start : deadline), "end");
  return { inventory_catalog_sha256:actual, inventory_release_sha256:digest, inventory_verified:true };
};
