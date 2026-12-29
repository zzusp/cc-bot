import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

export type ChangeScope = "tasks" | "channels" | "schedules" | "execution" | "connections";
export type ChangeListener = (scopes: readonly ChangeScope[]) => void;
type Revision = { scope: ChangeScope; revision: number };

// These revisions belong to committed database facts, including writes by a
// separate Control connection. They exclude ingestion cursors, material
// caches, learning tables and other state not exposed by these resources.
type RevisionTable = { table: string; scope: ChangeScope; columns: readonly string[]; filter?: (row: string) => string };
const databases: { file: string; tables: RevisionTable[] }[] = [
  {file:"tasks.sqlite",tables:[
    {table:"tasks",scope:"tasks",columns:["id","body"]},
    {table:"receipts",scope:"tasks",columns:["id","body"]},
    {table:"schedules",scope:"schedules",columns:["id","body"]},
    {table:"due_acknowledgements",scope:"schedules",columns:["id","at"],filter:row=>row+".id GLOB 'schedule:*'"}
  ]},
  {file:"channels.sqlite",tables:[
    {table:"channel_inbox",scope:"channels",columns:["sequence","channel","conversation_id","message_id","kind","revision","body","received_at","handed_off_at","acknowledged"]},
    {table:"channel_receipt",scope:"channels",columns:["id","body"]},
    {table:"channel_assistance_setting",scope:"channels",columns:["singleton","channel_id"]},
    {table:"channel_intake_pause",scope:"connections",columns:["channel","paused_at"]}
  ]},
  {file:"console.sqlite",tables:[
    {table:"console_events",scope:"execution",columns:["id","event"],filter:row=>"json_extract("+row+".event,'$.role') IN ('router','work')"},
    {table:"lead_execution_turns",scope:"execution",columns:["id","task_id","milliseconds"]}
  ]}
];

function openRevisionReader(path: string, tables: RevisionTable[]) {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS console_change_revision (scope TEXT PRIMARY KEY, revision INTEGER NOT NULL)");
    for (const {table,scope,columns,filter} of tables) {
      const bump = "UPDATE console_change_revision SET revision=revision+1 WHERE scope='"+scope+"';";
      db.exec("INSERT OR IGNORE INTO console_change_revision VALUES ('"+scope+"',0)");
      for (const [operation,condition] of [
        ["INSERT",filter?.("NEW")],
        ["DELETE",filter?.("OLD")],
        ["UPDATE", "(" + columns.map(column=>"NEW."+column+" IS NOT OLD."+column).join(" OR ") + ")" +
          (filter ? " AND ("+filter("NEW")+" OR "+filter("OLD")+")" : "")]
      ] as const) {
        db.exec("CREATE TRIGGER IF NOT EXISTS console_change_"+table+"_"+operation.toLowerCase()+
          " AFTER "+operation+" ON "+table+(condition?" WHEN "+condition:"")+" BEGIN "+bump+" END");
      }
    }
  } finally {
    db.close();
  }
  const reader=new DatabaseSync(path,{readOnly:true});
  try {
    const statement = reader.prepare("SELECT scope,revision FROM console_change_revision ORDER BY scope");
    return {read:()=>statement.all() as Revision[],close:()=>reader.close()};
  } catch (error) {
    reader.close();
    throw error;
  }
}

export function openConsoleChanges(dataDir: string, runtime: () => Partial<Record<ChangeScope,string>>) {
  const listeners = new Set<ChangeListener>();
  const readers: ReturnType<typeof openRevisionReader>[] = [];
  try {
    for (const {file,tables} of databases) readers.push(openRevisionReader(join(dataDir,file),tables));
  } catch (error) {
    for (const reader of readers) reader.close();
    throw error;
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  let previous = new Map<string,{scope:ChangeScope;value:string|number}>();
  const snapshot = () => {
    const result = new Map<string,{scope:ChangeScope;value:string|number}>();
    readers.forEach((r,i)=>r.read().forEach(({scope,revision})=>result.set(i+":"+scope,{scope,value:revision})));
    for (const [scope,value] of Object.entries(runtime())) result.set("runtime:"+scope,{scope:scope as ChangeScope,value});
    return result;
  };
  const check = () => {
    try {
      const next = snapshot(), scopes = new Set<ChangeScope>();
      for (const [key,{scope,value}] of next) if (previous.get(key)?.value!==value) scopes.add(scope);
      previous = next;
      if (scopes.size) for (const listener of listeners) listener([...scopes]);
    } catch {
      // Keep the last committed revisions so the next successful read catches up.
      console.error("Console change notification check failed");
    }
  };
  return {
    subscribe(listener:ChangeListener) {
      if (!listeners.size) {
        previous=snapshot();
        timer=setInterval(check,1000);
        timer.unref();
      }
      listeners.add(listener);
      return ()=>{
        listeners.delete(listener);
        if (!listeners.size) { clearInterval(timer); timer=undefined; }
      };
    },
    close() {
      clearInterval(timer); listeners.clear();
      for (const reader of readers) reader.close();
    }
  };
}
