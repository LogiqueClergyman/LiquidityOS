import Database from 'better-sqlite3';
const db = new Database('data/liquidityos.db', { readonly: true, fileMustExist: true });
const rows = db.prepare("select name, sql from sqlite_master where type='table'").all() as any[];
for (const r of rows) console.log(r.sql);
